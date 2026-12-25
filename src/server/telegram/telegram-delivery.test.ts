import { createClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadLiveTestEnv } from '@/test/live-env'
import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Telegram delivery against staging rows, with the Bot API stubbed (no real
 * message is ever sent): recipient scoping, structured results, 403 / 400
 * deactivation, and the retry of a failed send.
 */
vi.mock('@/lib/supabase/admin.server', async () => {
  const { loadLiveTestEnv: load } = await import('@/test/live-env')
  const c = load()
  const client = c ? createClient(c.url, c.serviceKey, { auth: { persistSession: false, autoRefreshToken: false } }) : null
  return {
    getSupabaseAdminClient: () => {
      if (!client) throw new Error('no staging credentials')
      return client
    },
  }
})
vi.mock('@/lib/env/env.server', () => ({
  getServerEnv: () => ({ TELEGRAM_BOT_TOKEN: 'test-shared', TELEGRAM_PLATFORM_BOT_TOKEN: 'test-platform' }),
}))

const { notifyTelegram, retryFailedTelegramSends } = await import('./telegram.service')

const creds = loadLiveTestEnv()
const noSession = { auth: { persistSession: false, autoRefreshToken: false } }
const RUN = `tg${Date.now().toString(36)}`

type Reply = { ok: boolean; error_code?: number; description?: string }
let replies: Record<string, Reply> = {}
const sentTo: Array<string> = []

describe.skipIf(!creds)('notifyTelegram delivery', () => {
  let admin: SupabaseClient
  let orgA = ''
  let orgB = ''
  let clientA = ''
  const chat = (tag: string) => `-100${RUN.replace(/\D/g, '').slice(0, 6) || '1'}${tag}`

  async function subscribe(row: Record<string, unknown>) {
    const { data, error } = await admin
      .from('telegram_subscriptions')
      .insert({ is_active: true, linked_at: new Date().toISOString(), ...row })
      .select('id')
      .single()
    if (error) throw new Error(error.message)
    return (data as { id: string }).id
  }

  beforeAll(async () => {
    admin = createClient(creds!.url, creds!.serviceKey, noSession)
    const { data: orgs, error } = await admin
      .from('organizations')
      .insert([
        { name: `ZZ TG A ${RUN}`, subscription_status: 'active' },
        { name: `ZZ TG B ${RUN}`, subscription_status: 'active' },
      ])
      .select('id, name')
    if (error) throw new Error(error.message)
    orgA = orgs!.find((o) => o.name.includes(' A '))!.id
    orgB = orgs!.find((o) => o.name.includes(' B '))!.id
    const { data: c } = await admin
      .from('clients')
      .insert({ name: `ZZ TG Client A ${RUN}`, organization_id: orgA, segment: 'postpaid' })
      .select('id')
      .single()
    clientA = (c as { id: string }).id
    await subscribe({ recipient_type: 'agency', recipient_id: orgA, organization_id: orgA, telegram_chat_id: chat('1') })
    await subscribe({ recipient_type: 'agency', recipient_id: orgB, organization_id: orgB, telegram_chat_id: chat('2') })
    await subscribe({ recipient_type: 'client', recipient_id: clientA, organization_id: orgA, client_id: clientA, telegram_chat_id: chat('3') })
  }, 60_000)

  afterAll(async () => {
    if (!admin) return
    await admin.from('notification_events').delete().in('organization_id', [orgA, orgB])
    await admin.from('telegram_subscriptions').delete().in('organization_id', [orgA, orgB])
    await admin.from('clients').delete().eq('id', clientA)
    await admin.from('organizations').delete().in('id', [orgA, orgB])
  }, 60_000)

  // Only the Bot API is faked — supabase-js uses the same global fetch.
  const realFetch = globalThis.fetch
  beforeEach(() => {
    replies = {}
    sentTo.length = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (!String(url).startsWith('https://api.telegram.org/')) return realFetch(url, init)
        const body = JSON.parse(String(init?.body ?? '{}')) as { chat_id: string }
        sentTo.push(body.chat_id)
        const r = replies[body.chat_id] ?? { ok: true }
        return new Response(JSON.stringify(r.ok ? { ok: true, result: {} } : r))
      }),
    )
  })

  it('an agency A event reaches agency A’s chat only — never agency B’s, never a client’s', async () => {
    const res = await notifyTelegram({
      eventType: 'limit_request.created',
      recipient: { type: 'agency', organizationId: orgA },
      text: 'A only',
    })
    expect(sentTo).toEqual([chat('1')])
    expect(res.results.map((r) => [r.recipientId, r.status])).toEqual([[orgA, 'sent']])
  })

  it('a client event reaches that client’s chat only', async () => {
    const res = await notifyTelegram({
      eventType: 'payment.approved',
      recipient: { type: 'client', clientId: clientA },
      text: 'client only',
    })
    expect(sentTo).toEqual([chat('3')])
    expect(res.results[0]).toMatchObject({ recipientId: clientA, organizationId: orgA, status: 'sent' })
  })

  it('returns a structured failure with Telegram’s code and keeps the text for a retry', async () => {
    replies[chat('1')] = { ok: false, error_code: 500, description: 'Internal Server Error' }
    const res = await notifyTelegram({
      eventType: 'payment.submitted',
      recipient: { type: 'agency', organizationId: orgA },
      text: `retry me ${RUN}`,
    })
    expect(res.results[0]).toMatchObject({ status: 'failed', errorCode: 500, description: 'Internal Server Error' })
    const { data } = await admin
      .from('notification_events')
      .select('status, message_text, retry_count')
      .eq('organization_id', orgA)
      .eq('event_type', 'payment.submitted')
      .single()
    expect(data).toMatchObject({ status: 'failed', message_text: `retry me ${RUN}`, retry_count: 0 })

    // Telegram recovers — the retry sends the same text and marks it sent.
    replies = {}
    sentTo.length = 0
    const retried = await retryFailedTelegramSends()
    expect(retried.sent).toBeGreaterThanOrEqual(1)
    expect(sentTo).toContain(chat('1'))
    const { data: after } = await admin
      .from('notification_events')
      .select('status, retry_count')
      .eq('organization_id', orgA)
      .eq('event_type', 'payment.submitted')
      .single()
    expect(after).toMatchObject({ status: 'sent', retry_count: 1 })
  })

  it('a 400 “chat not found” deactivates the subscription instead of failing forever', async () => {
    replies[chat('2')] = { ok: false, error_code: 400, description: 'Bad Request: chat not found' }
    const res = await notifyTelegram({
      eventType: 'limit_request.created',
      recipient: { type: 'agency', organizationId: orgB },
      text: 'gone',
    })
    expect(res.results[0]).toMatchObject({ status: 'failed', errorCode: 400, deactivated: true })
    const { data } = await admin
      .from('telegram_subscriptions')
      .select('is_active')
      .eq('recipient_id', orgB)
      .single()
    expect((data as { is_active: boolean }).is_active).toBe(false)
  })

  it('a 403 (bot blocked) deactivates the subscription', async () => {
    replies[chat('3')] = { ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }
    const res = await notifyTelegram({
      eventType: 'payment.approved',
      recipient: { type: 'client', clientId: clientA },
      text: 'blocked',
    })
    expect(res.results[0]).toMatchObject({ status: 'failed', errorCode: 403, deactivated: true })
    const { data } = await admin
      .from('telegram_subscriptions')
      .select('is_active')
      .eq('recipient_id', clientA)
      .single()
    expect((data as { is_active: boolean }).is_active).toBe(false)
  })
})
