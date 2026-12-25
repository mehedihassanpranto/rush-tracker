import { getServerEnv } from '@/lib/env/env.server'
import { getSupabaseAdminClient } from '@/lib/supabase/admin.server'
import { evaluateBotHealth, expectedWebhookUrlFor, tokenEnvVar } from '@/lib/telegram/health'
import type { BotHealthInput } from '@/lib/telegram/health'
import type { TelegramBotKind } from '@/lib/telegram/recipients'
import { notifyPlatformAdmins } from '@/server/notifications/notification.service'
import { writeAudit } from '@/server/audit/audit.service'
import { botToken, telegramApi } from './telegram.service'

/**
 * The daily Telegram health check (2026-12-26), run by the nightly
 * /api/cron/meta-sync. For each bot: is the token accepted, is the webhook
 * registered at THIS deployment's address, has Telegram failed to reach it in
 * the last day, are updates piling up?
 *
 * It heals what it safely can — a webhook that is missing, points at another
 * address, or that Telegram is being refused at (the secret changed) is
 * registered again — but only from a public https origin, never from a dev
 * or e2e server, which would steal production's webhook.
 *
 * It alerts the platform owner IN-APP, never through Telegram (Telegram is
 * what's broken), once per change of state: integration_health.alerted_state,
 * like the Meta token check.
 */

export interface TelegramHealthResult {
  kind: TelegramBotKind
  healthy: boolean
  problems: Array<string>
  reregistered: boolean
}

interface WebhookInfo {
  url?: string
  pending_update_count?: number
  last_error_date?: number
  last_error_message?: string
}

const KINDS: ReadonlyArray<TelegramBotKind> = ['shared', 'platform']
const LABEL: Record<TelegramBotKind, string> = { shared: 'agency & client bot', platform: 'platform bot' }

async function readWebhook(kind: TelegramBotKind): Promise<BotHealthInput['webhook']> {
  const res = await telegramApi('getWebhookInfo', {}, kind)
  if (!res.ok) return { ok: false, description: res.description }
  return { ok: true, ...((res.result ?? {}) as WebhookInfo) }
}

export async function runTelegramHealthChecks(opts: { origin: string }): Promise<Array<TelegramHealthResult>> {
  const admin = getSupabaseAdminClient()
  const env = getServerEnv()
  const results: Array<TelegramHealthResult> = []

  for (const kind of KINDS) {
    const scopeKey = `telegram:${kind}`
    const tokenConfigured = Boolean(botToken(kind))
    const expectedUrl = expectedWebhookUrlFor(kind, opts.origin)

    const { data: prevRow } = await admin
      .from('integration_health')
      .select('alerted_state, details')
      .eq('scope_key', scopeKey)
      .maybeSingle()
    const prev = prevRow as { alerted_state: string | null; details: { pending_update_count?: number } | null } | null

    const me = tokenConfigured ? await telegramApi('getMe', {}, kind) : { ok: false }
    let webhook: BotHealthInput['webhook'] = tokenConfigured && me.ok ? await readWebhook(kind) : { ok: false }
    const input = (w: BotHealthInput['webhook']): BotHealthInput => ({
      kind,
      tokenConfigured,
      me: { ok: me.ok, description: me.description },
      webhook: w,
      expectedUrl,
      previousPending: prev?.details?.pending_update_count ?? null,
      now: Date.now(),
    })
    let health = evaluateBotHealth(input(webhook))

    // Heal: register the webhook again at this deployment's address.
    let reregistered = false
    if (health.needsRegistration && expectedUrl && env.TELEGRAM_WEBHOOK_SECRET) {
      const registeredAt = Date.now() / 1000
      const set = await telegramApi(
        'setWebhook',
        { url: expectedUrl, secret_token: env.TELEGRAM_WEBHOOK_SECRET, allowed_updates: ['message', 'my_chat_member'] },
        kind,
      )
      if (set.ok) {
        reregistered = true
        await writeAudit({
          actorUserId: null,
          organizationId: null,
          action: 'TELEGRAM_WEBHOOK_REGISTERED',
          entityType: 'PLATFORM_SETTINGS',
          newValues: { url: expectedUrl, kind },
          metadata: { source: 'TELEGRAM_HEALTH_CHECK', problems: health.problems },
        })
        webhook = await readWebhook(kind)
        // An error from before the re-registration is what was just fixed.
        if (webhook.ok && (webhook.last_error_date ?? 0) < registeredAt) {
          webhook = { ...webhook, last_error_date: undefined, last_error_message: undefined }
        }
        health = evaluateBotHealth(input(webhook))
      } else {
        health = {
          ...health,
          problems: [...health.problems, `Re-registering the webhook failed: ${set.description ?? 'no reason given'}`],
        }
      }
    }

    const state = health.healthy ? 'healthy' : 'unhealthy'
    const prevState = prev?.alerted_state ?? null
    const { error: upsertError } = await admin.from('integration_health').upsert({
      scope_key: scopeKey,
      provider: 'telegram',
      checked_at: new Date().toISOString(),
      configured: tokenConfigured,
      valid: health.healthy,
      error: health.problems.length ? health.problems.join('\n') : null,
      alerted_state: state,
      details: {
        token_env_var: tokenEnvVar(kind),
        expected_url: expectedUrl,
        webhook_url: webhook.ok ? (webhook.url ?? '') : null,
        pending_update_count: webhook.ok ? (webhook.pending_update_count ?? 0) : null,
        last_error_date: webhook.ok ? (webhook.last_error_date ?? null) : null,
        last_error_message: webhook.ok ? (webhook.last_error_message ?? null) : null,
        reregistered,
      },
    })
    if (upsertError) console.error('[telegram-health] could not save', scopeKey, upsertError.message)

    if (!health.healthy && prevState !== 'unhealthy') {
      await notifyPlatformAdmins({
        type: 'TELEGRAM_UNHEALTHY',
        title: `Telegram ${LABEL[kind]} is not delivering`,
        message: `${health.problems.join('\n')}\nDetails: Platform → System health.`,
      })
    } else if (health.healthy && prevState === 'unhealthy') {
      await notifyPlatformAdmins({
        type: 'TELEGRAM_RECOVERED',
        title: `Telegram ${LABEL[kind]} is working again`,
        message: reregistered ? 'Its webhook was registered again automatically.' : null,
      })
    }

    results.push({ kind, healthy: health.healthy, problems: health.problems, reregistered })
  }
  return results
}
