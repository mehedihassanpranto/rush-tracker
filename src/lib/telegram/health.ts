import type { TelegramBotKind } from './recipients'

/**
 * Is one Telegram bot able to deliver? Pure, so it's unit-testable; the
 * daily check (telegram-health.server.ts) feeds it getMe + getWebhookInfo.
 *
 * Unhealthy when: its token isn't set or Telegram rejects it; its webhook
 * isn't registered or points at another address; Telegram's last delivery
 * to the webhook failed within a day; or updates are piling up. A webhook at
 * the wrong address, or one Telegram is being refused at (401/403 — the
 * webhook secret changed), is fixed by registering it again.
 */

export interface BotHealthInput {
  kind: TelegramBotKind
  tokenConfigured: boolean
  me: { ok: boolean; description?: string }
  webhook: {
    ok: boolean
    url?: string
    pending_update_count?: number
    /** Unix seconds, as Telegram sends it. */
    last_error_date?: number
    last_error_message?: string
    description?: string
  }
  /** This deployment's webhook URL, or null when it can't be known (dev). */
  expectedUrl: string | null
  /** pending_update_count at the previous check, if any. */
  previousPending: number | null
  now: number
}

export interface BotHealth {
  healthy: boolean
  problems: Array<string>
  needsRegistration: boolean
}

const RECENT_ERROR_SECONDS = 86_400
/** A queue this small can be one update that just arrived. */
const PENDING_ALERT_MIN = 3

export function tokenEnvVar(kind: TelegramBotKind): string {
  return kind === 'platform' ? 'TELEGRAM_PLATFORM_BOT_TOKEN' : 'TELEGRAM_BOT_TOKEN'
}

export function evaluateBotHealth(input: BotHealthInput): BotHealth {
  const envVar = tokenEnvVar(input.kind)
  if (!input.tokenConfigured) {
    return { healthy: false, problems: [`${envVar} is not set`], needsRegistration: false }
  }
  if (!input.me.ok) {
    return {
      healthy: false,
      problems: [`Telegram rejected the ${envVar} token: ${input.me.description ?? 'no reason given'}`],
      needsRegistration: false,
    }
  }

  const problems: Array<string> = []
  let needsRegistration = false
  const w = input.webhook
  if (!w.ok) {
    problems.push(`Could not read the webhook settings: ${w.description ?? 'no reason given'}`)
    return { healthy: false, problems, needsRegistration }
  }

  if (input.expectedUrl && w.url !== input.expectedUrl) {
    needsRegistration = true
    problems.push(
      w.url
        ? `The webhook points to ${w.url}, not ${input.expectedUrl}`
        : 'No webhook is registered — Telegram has nowhere to deliver /start and chat events',
    )
  }

  if (w.last_error_date && input.now / 1000 - w.last_error_date < RECENT_ERROR_SECONDS) {
    const hours = Math.max(1, Math.round((input.now / 1000 - w.last_error_date) / 3600))
    const message = w.last_error_message ?? 'unknown error'
    problems.push(`Telegram's delivery to the webhook failed ${hours} h ago: ${message}`)
    // Telegram is being turned away — the secret it sends no longer matches.
    if (input.expectedUrl && /\b(401|403)\b|unauthorized|forbidden/i.test(message)) needsRegistration = true
  }

  const pending = w.pending_update_count ?? 0
  if (input.previousPending != null && pending > input.previousPending && pending >= PENDING_ALERT_MIN) {
    problems.push(`Updates are piling up at Telegram (${input.previousPending} → ${pending} waiting)`)
  }

  return { healthy: problems.length === 0, problems, needsRegistration }
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0'])

/** The webhook URL for one bot on this origin — null unless it's a public
 * https address: a dev or e2e server must never take over the production
 * bots' webhooks. */
export function expectedWebhookUrlFor(kind: TelegramBotKind, origin: string): string | null {
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || LOCAL_HOSTS.has(url.hostname)) return null
  const path = kind === 'platform' ? '/api/telegram/webhook/platform' : '/api/telegram/webhook'
  return `${url.origin}${path}`
}
