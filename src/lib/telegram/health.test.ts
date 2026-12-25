import { describe, expect, it } from 'vitest'
import { evaluateBotHealth, expectedWebhookUrlFor } from './health'

const NOW = Date.UTC(2026, 11, 25, 12, 0, 0)
const base = {
  kind: 'shared' as const,
  tokenConfigured: true,
  me: { ok: true },
  webhook: { ok: true, url: 'https://panel.example.com/api/telegram/webhook', pending_update_count: 0 },
  expectedUrl: 'https://panel.example.com/api/telegram/webhook',
  previousPending: 0,
  now: NOW,
}

describe('evaluateBotHealth', () => {
  it('is healthy when the token works and the webhook is ours with nothing waiting', () => {
    expect(evaluateBotHealth(base)).toEqual({ healthy: true, problems: [], needsRegistration: false })
  })

  it('flags a missing token', () => {
    const h = evaluateBotHealth({ ...base, tokenConfigured: false })
    expect(h.healthy).toBe(false)
    expect(h.problems.join()).toMatch(/TELEGRAM_BOT_TOKEN is not set/)
  })

  it('flags a token Telegram rejects', () => {
    const h = evaluateBotHealth({ ...base, me: { ok: false, description: 'Unauthorized' } })
    expect(h.healthy).toBe(false)
    expect(h.problems.join()).toMatch(/rejected.*Unauthorized/)
  })

  it('flags a webhook pointing somewhere else and asks for re-registration', () => {
    const h = evaluateBotHealth({ ...base, webhook: { ok: true, url: 'https://old-host.example.com/api/telegram/webhook' } })
    expect(h.healthy).toBe(false)
    expect(h.needsRegistration).toBe(true)
    expect(h.problems.join()).toMatch(/old-host/)
  })

  it('flags an unset webhook', () => {
    const h = evaluateBotHealth({ ...base, webhook: { ok: true, url: '' } })
    expect(h.needsRegistration).toBe(true)
  })

  it('cannot judge the URL when it does not know the production address', () => {
    const h = evaluateBotHealth({ ...base, expectedUrl: null, webhook: { ok: true, url: 'https://anything/x' } })
    expect(h.healthy).toBe(true)
    expect(h.needsRegistration).toBe(false)
  })

  it('flags a recent delivery error, and re-registers when Telegram is being refused (secret changed)', () => {
    const h = evaluateBotHealth({
      ...base,
      webhook: { ...base.webhook, last_error_date: NOW / 1000 - 3600, last_error_message: 'Wrong response from the webhook: 401 Unauthorized' },
    })
    expect(h.healthy).toBe(false)
    expect(h.needsRegistration).toBe(true)
    expect(h.problems.join()).toMatch(/401/)
  })

  it('ignores a delivery error older than a day', () => {
    const h = evaluateBotHealth({
      ...base,
      webhook: { ...base.webhook, last_error_date: NOW / 1000 - 3 * 86400, last_error_message: 'Connection timed out' },
    })
    expect(h.healthy).toBe(true)
  })

  it('flags pending updates that keep growing', () => {
    const h = evaluateBotHealth({ ...base, previousPending: 2, webhook: { ...base.webhook, pending_update_count: 9 } })
    expect(h.healthy).toBe(false)
    expect(h.problems.join()).toMatch(/2 → 9/)
  })

  it('does not flag a steady or shrinking queue', () => {
    expect(evaluateBotHealth({ ...base, previousPending: 9, webhook: { ...base.webhook, pending_update_count: 3 } }).healthy).toBe(true)
  })
})

describe('expectedWebhookUrlFor', () => {
  it('builds each bot’s path on an https origin', () => {
    expect(expectedWebhookUrlFor('shared', 'https://panel.example.com')).toBe('https://panel.example.com/api/telegram/webhook')
    expect(expectedWebhookUrlFor('platform', 'https://panel.example.com/')).toBe('https://panel.example.com/api/telegram/webhook/platform')
  })

  it('refuses http and localhost — a dev server must never take over the production webhook', () => {
    expect(expectedWebhookUrlFor('shared', 'http://localhost:3100')).toBeNull()
    expect(expectedWebhookUrlFor('shared', 'https://localhost:3000')).toBeNull()
    expect(expectedWebhookUrlFor('shared', 'https://127.0.0.1')).toBeNull()
    expect(expectedWebhookUrlFor('shared', 'http://panel.example.com')).toBeNull()
  })
})
