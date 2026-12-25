import { createFileRoute } from '@tanstack/react-router'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getServerEnv } from '@/lib/env/env.server'
import { getSupabaseAdminClient } from '@/lib/supabase/admin.server'
import { runMetaDueCheck } from '@/server/meta/meta-due-check.service'
import {
  finishCronRun,
  recordAppError,
  startCronRun,
} from '@/server/monitoring/monitoring.service'
import { alertCronFailure } from '@/server/monitoring/health-check.server'
import { retryFailedTelegramSends } from '@/server/telegram/telegram.service'

/**
 * The hourly Meta Due check (2026-11-29, migration 000070) — a hosting cron
 * `curl` with the same CRON_SECRET header as /api/cron/meta-sync
 * (docs/DEPLOYMENT-HOSTINGER.md §5). Re-reads every linked account's figures
 * from Meta; an account whose Meta Due reached a new $50 step is sent to
 * Telegram. Kept apart from the nightly sync on purpose: that one also posts
 * the platform's spend journal and refreshes the dashboards, which must stay
 * once a day.
 *
 * It also retries Telegram sends that failed for a passing reason (rate
 * limit, Telegram outage, network) — retryFailedTelegramSends(), 2026-12-26.
 */
export const Route = createFileRoute('/api/cron/meta-due')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const env = getServerEnv()
        if (!env.CRON_SECRET) {
          return Response.json({ error: 'CRON_SECRET not configured' }, { status: 503 })
        }
        if (request.headers.get('authorization') !== `Bearer ${env.CRON_SECRET}`) {
          return Response.json({ error: 'Unauthorized' }, { status: 401 })
        }

        const admin = getSupabaseAdminClient()
        const trigger = {
          host: request.headers.get('host'),
          user_agent: request.headers.get('user-agent'),
        }
        const runId = await startCronRun(admin, 'meta-due', { trigger })

        // First, and independent of Meta: a Meta outage must not hold back
        // the Telegram retries. Never throws.
        const telegramRetries = await retryFailedTelegramSends()

        try {
          const result = { ...(await runMetaDueCheck()), telegramRetries }
          // Every account failing means Meta (or the token) is down — the
          // nightly token check says which; one that just wasn't returned
          // (e.g. an agency without credentials) is normal.
          const status = result.checked > 0 && result.refreshed === 0 ? 'failed' : 'success'
          const error = status === 'failed' ? 'Meta returned none of the accounts' : null
          await finishCronRun(admin, runId, status, { trigger, ...result }, error)
          if (status === 'failed') await alertOnce(admin, runId, error!)
          return Response.json({ ok: status === 'success', status, ...result })
        } catch (err) {
          const message = (err as Error)?.message ?? String(err)
          console.error('[cron/meta-due] failed', err)
          await recordAppError(admin, { source: 'cron', error: err, fnName: 'meta-due' })
          await finishCronRun(admin, runId, 'failed', { trigger }, message)
          await alertOnce(admin, runId, message)
          return Response.json({ error: 'Meta Due check failed', message }, { status: 502 })
        }
      },
    },
  },
})

/**
 * Hourly means an outage would alert every hour; tell the platform on the
 * first failed run only (the run before this one succeeded, or there was none).
 */
async function alertOnce(
  admin: SupabaseClient,
  runId: string | null,
  detail: string,
) {
  try {
    let query = admin
      .from('cron_runs')
      .select('status')
      .eq('job', 'meta-due')
      .order('started_at', { ascending: false })
      .limit(1)
    if (runId) query = query.neq('id', runId)
    const { data } = await query.maybeSingle()
    if ((data as { status?: string } | null)?.status === 'failed') return
  } catch {
    // Can't tell — alert rather than stay silent.
  }
  await alertCronFailure('meta-due', 'failed', detail)
}
