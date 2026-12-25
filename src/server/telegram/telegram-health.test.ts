import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The daily Telegram health check with the Bot API and the database faked:
 * it re-registers a webhook that points elsewhere, and it alerts the platform
 * owner IN-APP (never through Telegram — Telegram is what failed), once per
 * change of state.
 */
const health = new Map<string, Record<string, unknown>>()
const fakeAdmin = {
  from: (table: string) => {
    if (table !== 'integration_health') throw new Error(`unexpected table ${table}`)
    return {
      select: () => ({
        eq: (_c: string, key: string) => ({
          maybeSingle: async () => ({ data: health.get(key) ?? null, error: null }),
        }),
      }),
      upsert: async (row: Record<string, unknown>) => {
        health.set(row.scope_key as string, row)
        return { error: null }
      },
    }
  },
}
vi.mock('@/lib/supabase/admin.server', () => ({ getSupabaseAdminClient: () => fakeAdmin }))
vi.mock('@/lib/env/env.server', () => ({
  getServerEnv: () => ({
    TELEGRAM_BOT_TOKEN: 'test-shared',
    TELEGRAM_PLATFORM_BOT_TOKEN: 'test-platform',
    TELEGRAM_WEBHOOK_SECRET: 'abc123',
  }),
}))
const notifyPlatformAdmins = vi.fn(async () => {})
vi.mock('@/server/notifications/notification.service', () => ({ notifyPlatformAdmins }))
const notifyTelegram = vi.fn()
const telegramApi = vi.fn()
vi.mock('./telegram.service', () => ({
  telegramApi,
  notifyTelegram,
  botToken: (kind: string) => (kind === 'platform' ? 'test-platform' : 'test-shared'),
}))

const { runTelegramHealthChecks } = await import('./telegram-health.server')

const ORIGIN = 'https://panel.example.com'
let webhookUrl: Record<string, string> = {}
let tokenOk = true

beforeEach(() => {
  health.clear()
  notifyPlatformAdmins.mockClear()
  notifyTelegram.mockClear()
  tokenOk = true
  webhookUrl = {
    shared: `${ORIGIN}/api/telegram/webhook`,
    platform: `${ORIGIN}/api/telegram/webhook/platform`,
  }
  telegramApi.mockReset()
  telegramApi.mockImplementation(async (method: string, body: { url?: string }, kind: string) => {
    if (method === 'getMe') return tokenOk ? { ok: true, result: { username: `${kind}_bot` } } : { ok: false, error_code: 401, description: 'Unauthorized' }
    if (method === 'getWebhookInfo') return { ok: true, result: { url: webhookUrl[kind], pending_update_count: 0 } }
    if (method === 'setWebhook') {
      webhookUrl[kind] = body.url!
      return { ok: true, result: true }
    }
    return { ok: false, description: 'unexpected' }
  })
})

describe('runTelegramHealthChecks', () => {
  it('reports both bots healthy and sends nothing when all is well', async () => {
    const res = await runTelegramHealthChecks({ origin: ORIGIN })
    expect(res.map((r) => [r.kind, r.healthy])).toEqual([['shared', true], ['platform', true]])
    expect(notifyPlatformAdmins).not.toHaveBeenCalled()
    expect(health.get('telegram:shared')).toMatchObject({ provider: 'telegram', valid: true })
  })

  it('re-registers a webhook left pointing at an old address, then reports it healed', async () => {
    webhookUrl.shared = 'https://old-host.example.com/api/telegram/webhook'
    const res = await runTelegramHealthChecks({ origin: ORIGIN })
    expect(telegramApi).toHaveBeenCalledWith(
      'setWebhook',
      expect.objectContaining({ url: `${ORIGIN}/api/telegram/webhook`, secret_token: 'abc123' }),
      'shared',
    )
    const shared = res.find((r) => r.kind === 'shared')!
    expect(shared).toMatchObject({ healthy: true, reregistered: true })
  })

  it('never re-registers from a non-production origin', async () => {
    webhookUrl.shared = 'https://old-host.example.com/api/telegram/webhook'
    await runTelegramHealthChecks({ origin: 'http://localhost:3100' })
    expect(telegramApi).not.toHaveBeenCalledWith('setWebhook', expect.anything(), expect.anything())
  })

  it('alerts the platform owner in-app (not via Telegram) when a token is invalid — once', async () => {
    tokenOk = false
    const first = await runTelegramHealthChecks({ origin: ORIGIN })
    expect(first.every((r) => !r.healthy)).toBe(true)
    expect(notifyPlatformAdmins).toHaveBeenCalledTimes(2)
    expect(notifyPlatformAdmins).toHaveBeenCalledWith(expect.objectContaining({ type: 'TELEGRAM_UNHEALTHY' }))
    expect(notifyTelegram).not.toHaveBeenCalled()

    notifyPlatformAdmins.mockClear()
    await runTelegramHealthChecks({ origin: ORIGIN })
    expect(notifyPlatformAdmins, 'a bot that stays broken pages once, not daily').not.toHaveBeenCalled()

    tokenOk = true
    await runTelegramHealthChecks({ origin: ORIGIN })
    expect(notifyPlatformAdmins).toHaveBeenCalledWith(expect.objectContaining({ type: 'TELEGRAM_RECOVERED' }))
  })
})
