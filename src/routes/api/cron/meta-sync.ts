import { createFileRoute } from '@tanstack/react-router'
import { getServerEnv } from '@/lib/env/env.server'
import { syncMetaAdAccounts } from '@/server/meta/meta-sync.server'
import { retryPendingMetaSpendCapSyncs } from '@/server/meta/spend-cap-sync.server'
import { readPoolSpend } from '@/server/platform/meta-spend.service'
import { allSpendAccounts, refreshDailySpend } from '@/server/meta/meta-daily-spend.service'
import { spendCacheRange } from '@/lib/dashboard/periods'
import { syncConsumption } from '@/server/finance/consumption.service'
import { getSupabaseAdminClient } from '@/lib/supabase/admin.server'
import { getRequestUrl } from '@tanstack/react-start/server'
import { runTelegramHealthChecks } from '@/server/telegram/telegram-health.server'
import {
  finishCronRun,
  pruneMonitoringTables,
  recordAppError,
  startCronRun,
} from '@/server/monitoring/monitoring.service'
import {
  alertCronFailure,
  runMetaTokenChecks,
  sendErrorDigest,
} from '@/server/monitoring/health-check.server'

/**
 * Server route (TanStack Start's `server.handlers`, not a page — no
 * `component`) invoked on a schedule — on Hostinger by a cron-panel `curl`
 * (docs/DEPLOYMENT-HOSTINGER.md §5), formerly Vercel Cron (vercel.json); always
 * a GET. There is no signed-in admin for a
 * cron-triggered request, so this can't go through requireAdmin() like the
 * rest of the app's server fns. Authorization here is a shared secret
 * instead: Vercel automatically sends `Authorization: Bearer <CRON_SECRET>`
 * when that env var is set on the project.
 */
export const Route = createFileRoute('/api/cron/meta-sync')({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const env = getServerEnv()
        if (!env.CRON_SECRET) {
          return Response.json(
            { error: 'CRON_SECRET not configured' },
            { status: 503 },
          )
        }
        const auth = request.headers.get('authorization')
        if (auth !== `Bearer ${env.CRON_SECRET}`) {
          return Response.json({ error: 'Unauthorized' }, { status: 401 })
        }

        // Every run is recorded (cron_runs) so a job that silently stops —
        // e.g. the scheduler wasn't recreated after a hosting move — shows up
        // as "stale" on Platform → System health. `trigger` records who called
        // (host + user agent), which also reveals two schedulers firing.
        const admin = getSupabaseAdminClient()
        const trigger = {
          host: request.headers.get('host'),
          user_agent: request.headers.get('user-agent'),
        }
        const runId = await startCronRun(admin, 'meta-sync', { trigger })

        // The jobs run independently — a failure in one (e.g. Meta
        // unreachable) must not block the others.
        // Same origin derivation as the Platform → Telegram "Register webhook"
        // button that set the webhooks up; http or localhost gives null and
        // the check then never re-registers (expectedWebhookUrlFor).
        const origin = getRequestUrl().origin
        const [syncResult, retryResult, tokenResult, spendResult, dailySpendResult, telegramResult] = await Promise.allSettled([
          syncMetaAdAccounts(),
          retryPendingMetaSpendCapSyncs(),
          runMetaTokenChecks(),
          // The day's Meta spend for the platform's pool (Finance v2, 000063).
          readPoolSpend(null),
          // Meta's daily spend for every account (000067), then the change in
          // it posted to each switched agency's books as consumption (000077).
          allSpendAccounts().then(async (rows) => {
            const { from, to } = spendCacheRange(new Date())
            const spend = await refreshDailySpend(rows, from, to)
            const consumption = await syncConsumption(admin, null)
            return { ...spend, consumption }
          }),
          // Both Telegram bots: token, webhook address (re-registered if it
          // drifted), delivery errors — alerts the platform in-app on change.
          runTelegramHealthChecks({ origin }),
        ])

        const failures: Array<string> = []
        const labelled = [
          ['sync', syncResult],
          ['spend cap retry', retryResult],
          ['token check', tokenResult],
          ['pool spend', spendResult],
          ['daily spend + consumption', dailySpendResult],
          ['telegram health', telegramResult],
        ] as const
        for (const [label, r] of labelled) {
          if (r.status === 'rejected') {
            console.error(`[cron/meta-sync] ${label} failed`, r.reason)
            failures.push(`${label}: ${(r.reason as Error)?.message ?? String(r.reason)}`)
            await recordAppError(admin, {
              source: 'cron',
              error: r.reason,
              fnName: `meta-sync/${label}`,
            })
          }
        }

        // syncMetaAdAccounts() deliberately keeps going when one portfolio
        // fails (one agency's expired token mustn't stop the rest) and reports
        // it in `skipped` instead of throwing — count those as failures too, or
        // a broken portfolio would be logged as a successful run.
        const rejectedJobs = failures.length
        if (syncResult.status === 'fulfilled') {
          for (const s of syncResult.value.skipped) {
            if (s.reason !== 'failed') continue
            failures.push(`sync ${s.organization_name}: ${s.error ?? 'failed'}`)
            await recordAppError(admin, {
              source: 'cron',
              error: new Error(s.error ?? 'Meta sync failed'),
              fnName: `meta-sync/${s.organization_name}`,
              organizationId: s.organization_id,
            })
          }
        }

        // After the jobs, so errors from this very run are included.
        const digest = await sendErrorDigest().catch(() => ({ count: -1 }))
        await pruneMonitoringTables(admin)

        const status =
          failures.length === 0
            ? 'success'
            : rejectedJobs === labelled.length
              ? 'failed'
              : 'partial'
        const summary = {
          trigger,
          sync: syncResult.status === 'fulfilled' ? syncResult.value : { error: 'failed' },
          spend_cap_retry:
            retryResult.status === 'fulfilled' ? retryResult.value : { error: 'failed' },
          tokens: tokenResult.status === 'fulfilled' ? tokenResult.value : { error: 'failed' },
          pool_spend: spendResult.status === 'fulfilled' ? spendResult.value : { error: 'failed' },
          daily_spend: dailySpendResult.status === 'fulfilled' ? dailySpendResult.value : { error: 'failed' },
          telegram: telegramResult.status === 'fulfilled' ? telegramResult.value : { error: 'failed' },
          errors_last_24h: digest.count,
        }
        await finishCronRun(
          admin,
          runId,
          status,
          summary,
          failures.length ? failures.join('\n') : null,
        )
        if (status !== 'success') {
          await alertCronFailure('meta-sync', status, failures.join('\n'))
        }

        if (status === 'failed') {
          return Response.json({ error: 'Meta sync failed', failures }, { status: 502 })
        }
        return Response.json({ ok: true, status, ...summary })
      },
    },
  },
})
