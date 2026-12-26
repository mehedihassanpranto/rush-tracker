import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useServerFn } from '@tanstack/react-start'
import { Loader2, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'

import {
  agencyClientPeriodTotalsFn,
  agencyPeriodTotalsFn,
  clientPeriodTotalsFn,
  refreshAgencyClientSpendFn,
  refreshAgencySpendFn,
  refreshClientSpendFn,
} from '@/server/dashboard/dashboard-period.fns'
import { DASHBOARD_PERIODS, PERIOD_LABELS } from '@/lib/dashboard/periods'
import { formatBdt, formatUsd } from '@/lib/money/money'
import { relativeTime } from '@/components/dashboard/section'
import type { DashboardPeriod } from '@/lib/dashboard/periods'
import { StatCard } from '@/components/shared/stat-card'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { cn } from '@/lib/utils'

const fmtDay = (d: string) =>
  new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })

/**
 * Dashboards (owner request, 2026-10-23): USD spent on Meta ("Credit consumed"
 * once the agency bills on consumption), limits approved and payments (USD,
 * taka beside — owner's addendum 2026-12-26) for today / yesterday (added 2026-10-26) / this week (from
 * Sunday) / this month / last month — totals, then day by day (for periods
 * longer than a day). Spend is Meta's own daily figure, cached; Refresh
 * fetches it again (at most once a minute). `agency` covers the
 * agency's accounts and all its clients' payments; `client` only the client
 * being viewed (its accounts while assigned to it, its own payments). With a
 * `clientId`, the agency sees that one client's figures — the same ones the
 * client sees (its client page, 2026-10-26).
 */
export function PeriodSection({
  audience,
  clientId,
  consumptionLive = false,
}: {
  audience: 'agency' | 'client'
  clientId?: string
  /** Consumption billing (000077): an approved limit adds ad credit — it
   * isn't billed; spend is. */
  consumptionLive?: boolean
}) {
  const queryClient = useQueryClient()
  const getAgency = useServerFn(agencyPeriodTotalsFn)
  const getAgencyClient = useServerFn(agencyClientPeriodTotalsFn)
  const getClient = useServerFn(clientPeriodTotalsFn)
  const refreshAgency = useServerFn(refreshAgencySpendFn)
  const refreshAgencyClient = useServerFn(refreshAgencyClientSpendFn)
  const refreshClient = useServerFn(refreshClientSpendFn)
  const [period, setPeriod] = useState<DashboardPeriod>('today')
  const oneClient = audience === 'agency' && clientId ? clientId : null
  const keyBase = oneClient ? ['agency-client-period', oneClient] : [`${audience}-dashboard-period`]
  const paidLabel = audience === 'client' ? 'You paid' : oneClient ? 'Paid by client' : 'Paid by clients'
  // Switched over, the spend IS the credit consumed (what's billed).
  const spendLabel = consumptionLive ? 'Credit consumed' : 'USD spent'

  const q = useQuery({
    queryKey: [...keyBase, period],
    queryFn: () =>
      oneClient
        ? getAgencyClient({ data: { client_id: oneClient, period } })
        : audience === 'agency'
          ? getAgency({ data: { period } })
          : getClient({ data: { period } }),
  })
  const r = q.data
  // A client Member without billing.view gets no BDT figures (the server
  // zeroes them); hide them rather than show ৳0.
  const billing = r?.billing ?? true
  const refreshMut = useMutation({
    mutationFn: () =>
      oneClient
        ? refreshAgencyClient({ data: { client_id: oneClient } })
        : audience === 'agency'
          ? refreshAgency()
          : refreshClient(),
    onSuccess: (res) => {
      toast.success(
        res.refreshed > 0
          ? `Spend updated from Meta for ${res.refreshed} account${res.refreshed === 1 ? '' : 's'}${res.failed ? ` (${res.failed} couldn't be read)` : ''}`
          : res.failed > 0
            ? 'Meta could not be reached — showing the last saved figures'
            : 'No ad accounts linked to Meta yet',
      )
      void queryClient.invalidateQueries({ queryKey: keyBase })
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : 'Failed'),
  })

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        {/* Five periods don't fit one row on a phone: an even 3 + 2 grid there,
            one row from sm up. */}
        <div className="grid w-full grid-cols-3 rounded-lg bg-muted p-1 sm:inline-flex sm:w-auto" role="group" aria-label="Period">
          {DASHBOARD_PERIODS.map((p) => (
            <button
              key={p}
              type="button"
              aria-pressed={period === p}
              onClick={() => setPeriod(p)}
              className={cn(
                'whitespace-nowrap rounded-md px-3 py-1.5 text-center text-sm font-medium transition-colors',
                period === p ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              {PERIOD_LABELS[p]}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          {r?.spend.as_of ? `Meta spend as of ${relativeTime(r.spend.as_of)}` : 'Meta spend not fetched yet'}
          <Button size="sm" variant="outline" disabled={refreshMut.isPending} onClick={() => refreshMut.mutate()}>
            {refreshMut.isPending ? <Loader2 className="size-4 animate-spin" /> : <RefreshCw className="size-4" />}
            Refresh
          </Button>
        </div>
      </div>

      {/* Phones: USD spent full width, the other two side by side. */}
      <div className={`grid grid-cols-2 gap-3 sm:gap-4 ${billing ? 'sm:grid-cols-3' : ''}`}>
        <StatCard
          className={billing ? 'col-span-2 sm:col-span-1' : undefined}
          label={spendLabel}
          hint={r ? `On Meta, ${r.from === r.to ? fmtDay(r.from) : `${fmtDay(r.from)} – ${fmtDay(r.to)}`}` : 'On Meta'}
          value={r ? formatUsd(r.totals.spend_usd) : undefined}
          loading={q.isLoading}
          highlight
        />
        <StatCard
          label="Limit approved"
          hint={
            consumptionLive
              ? 'Ad credit added — not billed'
              : r && billing
                ? `Billed ${formatBdt(r.totals.approved_billing_bdt)}`
                : 'USD'
          }
          value={r ? formatUsd(r.totals.approved_limit_usd) : undefined}
          loading={q.isLoading}
        />
        {billing && (
          <StatCard
            label={paidLabel}
            hint={
              r
                ? `${formatBdt(r.totals.collection_bdt)} ${audience === 'agency' ? 'received' : 'accepted'}`
                : audience === 'agency'
                  ? 'Payments received'
                  : 'Payments accepted'
            }
            value={r ? formatUsd(r.totals.collection_usd) : undefined}
            loading={q.isLoading}
          />
        )}
      </div>
      {r && r.spend.non_usd_accounts > 0 && (
        <p className="text-xs text-muted-foreground">
          {r.spend.non_usd_accounts} account{r.spend.non_usd_accounts === 1 ? '' : 's'} spend in another currency and
          {r.spend.non_usd_accounts === 1 ? ' is' : ' are'} not in the USD total.
        </p>
      )}

      {r && r.from !== r.to && (
        <Card className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Day</TableHead>
                <TableHead className="text-right">{spendLabel}</TableHead>
                <TableHead className="text-right">Limit approved</TableHead>
                {billing && <TableHead className="text-right">{paidLabel}</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {r.days.map((d) => (
                <TableRow key={d.date}>
                  <TableCell className="whitespace-nowrap">{fmtDay(d.date)}</TableCell>
                  <TableCell className="num text-right">{d.spend_usd === '0.00' ? '—' : formatUsd(d.spend_usd)}</TableCell>
                  <TableCell className="num text-right">{d.approved_limit_usd === '0.00' ? '—' : formatUsd(d.approved_limit_usd)}</TableCell>
                  {billing && (
                    <TableCell className="text-right">
                      {d.collection_usd === '0.00' && d.collection_bdt === '0.00' ? (
                        '—'
                      ) : (
                        <span className="inline-flex flex-col items-end leading-tight">
                          <span className="num">{formatUsd(d.collection_usd)}</span>
                          <span className="num text-xs text-muted-foreground">{formatBdt(d.collection_bdt)}</span>
                        </span>
                      )}
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
    </section>
  )
}
