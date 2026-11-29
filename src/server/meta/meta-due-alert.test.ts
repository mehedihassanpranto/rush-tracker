import { createClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { loadLiveTestEnv } from '@/test/live-env'
import { checkMetaDueAlert, claimMetaDueStep } from './meta-due-alert.service'
import type { MetaDueAccount } from './meta-due-alert.service'

// Nothing reaches a real Telegram chat; the calls are recorded instead.
const sent = vi.hoisted(() => [] as Array<{ eventType: string; recipient: unknown; text: string }>)
vi.mock('@/server/telegram/telegram.service', () => ({
  notifyTelegram: async (input: { eventType: string; recipient: unknown; text: string }) => {
    sent.push(input)
  },
}))

/**
 * Meta Due alerts (000070) against the real schema: each $50 step alerts
 * once even when two refreshes race, a drop re-arms it, and the alert goes to
 * whoever pays Meta — the platform for a pool account, the agency otherwise.
 */
const creds = loadLiveTestEnv()
const SUFFIX = `due-${Date.now()}`

describe.skipIf(!creds)('meta due alerts', () => {
  let admin: SupabaseClient
  let orgId = ''
  const ids: Array<string> = []

  beforeAll(async () => {
    admin = createClient(creds!.url, creds!.key, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
    const { data: org, error } = await admin
      .from('organizations')
      .insert({ name: `ZZ Meta Due ${SUFFIX}`, subscription_status: 'active' })
      .select('id')
      .single()
    if (error) throw new Error(error.message)
    orgId = org.id as string
    const { data: accts, error: aErr } = await admin
      .from('ad_accounts')
      .insert([
        { name: `ZZ Own ${SUFFIX}`, platform: 'META', is_platform: false, organization_id: orgId, usd_rate: 0 },
        { name: `ZZ Pool ${SUFFIX}`, platform: 'META', is_platform: true, organization_id: null, usd_rate: 0 },
      ])
      .select('id')
    if (aErr) throw new Error(aErr.message)
    ids.push(...(accts ?? []).map((a) => a.id as string))
  }, 30_000)

  afterAll(async () => {
    if (!admin) return
    if (ids.length) await admin.from('ad_accounts').delete().in('id', ids)
    if (orgId) await admin.from('organizations').delete().eq('id', orgId)
  }, 30_000)

  beforeEach(() => {
    sent.length = 0
  })

  async function load(id: string): Promise<MetaDueAccount> {
    const { data, error } = await admin
      .from('ad_accounts')
      .select('id, account_code, name, is_platform, organization_id, meta_due_alerted_step')
      .eq('id', id)
      .single()
    if (error) throw new Error(error.message)
    return data as MetaDueAccount
  }

  it('starts every account at step 0', async () => {
    expect((await load(ids[0])).meta_due_alerted_step).toBe(0)
  })

  it('lets only one of two racing refreshes claim a step', async () => {
    const results = await Promise.all([
      claimMetaDueStep(admin, ids[0], 0, 1),
      claimMetaDueStep(admin, ids[0], 0, 1),
    ])
    expect(results.filter(Boolean)).toHaveLength(1)
    expect((await load(ids[0])).meta_due_alerted_step).toBe(1)
    await claimMetaDueStep(admin, ids[0], 1, 0)
  })

  it('alerts the agency once per step, re-arms on a drop', async () => {
    const own = () => load(ids[0])
    expect(await checkMetaDueAlert(admin, await own(), '49.99', 'USD')).toBe(false)
    expect(await checkMetaDueAlert(admin, await own(), '62.10', 'USD')).toBe(true)
    // Same step again (the next refresh) — quiet.
    expect(await checkMetaDueAlert(admin, await own(), '88', 'USD')).toBe(false)
    // A jump over two steps sends one alert naming the higher one.
    expect(await checkMetaDueAlert(admin, await own(), '151', 'USD')).toBe(true)
    expect(sent).toHaveLength(2)
    expect(sent[0]).toMatchObject({ eventType: 'meta.due_high', recipient: { type: 'agency', organizationId: orgId } })
    expect(sent[1].text).toContain('reached $150.00')

    // Meta charged the bill: back to 0, quietly — and the next $50 alerts again.
    expect(await checkMetaDueAlert(admin, await own(), '3.20', 'USD')).toBe(false)
    expect((await own()).meta_due_alerted_step).toBe(0)
    expect(await checkMetaDueAlert(admin, await own(), '50', 'USD')).toBe(true)
    expect(sent).toHaveLength(3)
  })

  it('sends a pool account to the platform, and never alerts outside USD', async () => {
    const pool = () => load(ids[1])
    expect(await checkMetaDueAlert(admin, await pool(), '9000', 'BDT')).toBe(false)
    expect(await checkMetaDueAlert(admin, await pool(), '120', 'USD')).toBe(true)
    expect(sent).toEqual([expect.objectContaining({ recipient: { type: 'platform_admin' } })])
  })

  it('refuses a negative step', async () => {
    const { error } = await admin.from('ad_accounts').update({ meta_due_alerted_step: -1 }).eq('id', ids[0])
    expect(error?.code).toBe('23514')
  })
})
