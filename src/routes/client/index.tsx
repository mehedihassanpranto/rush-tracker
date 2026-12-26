import { Link, createFileRoute } from '@tanstack/react-router'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useServerFn } from '@tanstack/react-start'
import { toast } from 'sonner'

import { activeMemberships, currentMembership } from '@/lib/auth/types'
import { CLIENT_PERMISSIONS, clientCan } from '@/lib/permissions/client-permissions'
import {
  clientDashboardSectionsFn,
  clientDashboardStatsFn,
} from '@/server/dashboard/dashboard.fns'
import type { ClientDashboardStats } from '@/server/dashboard/dashboard.fns'
import { myNetPayableFn } from '@/server/finance/net-due.fns'
import { myConsumptionFn } from '@/server/finance/consumption.fns'
import {
  AccountPositionCard,
  AdCreditSummary,
  ConsumptionFinancialSummary,
} from '@/components/shared/consumption'
import { setActiveClientFn } from '@/server/auth/portal-session.fns'
import { formatBdt, formatUsd } from '@/lib/money/money'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { StatStrip } from '@/components/shared/stat-strip'
import { owesStats } from '@/components/shared/owes'
import { NetDueCards } from '@/components/shared/net-due-cards'
import { PeriodSection } from '@/components/dashboard/period-section'
import { StatusBadge } from '@/components/shared/status-badge'
import { EmptyState, SectionCard } from '@/components/dashboard/section'

export const Route = createFileRoute('/client/')({
  component: ClientDashboard,
})

type StatKey = keyof ClientDashboardStats

const SUMMARY: Array<{
  label: string
  stat: StatKey
  usd?: boolean
  /** Needs billing.view (the server sends null without it). */
  billing?: boolean
  to?: string
}> = [
  { label: 'Active ad accounts', stat: 'activeAccounts', to: '/client/ad-accounts' },
  { label: 'Pending limit requests', stat: 'pendingLimitRequests', to: '/client/limit-requests' },
  { label: 'Total approved limit', stat: 'totalApprovedUsd', usd: true },
  { label: 'Total billed (USD)', stat: 'totalBilledUsd', usd: true, billing: true },
  { label: 'Total paid (USD)', stat: 'totalPaidUsd', usd: true, billing: true, to: '/client/due' },
  // Then Owes (USD) / Owes (BDT) — owesStats().
]

function ClientDashboard() {
  const { user } = Route.useRouteContext()
  const memberships = activeMemberships(user)
  // A Member without billing.view gets no money on this page (the server
  // already leaves it out — see clientDashboardStatsFn).
  const seesBilling = clientCan(currentMembership(user), CLIENT_PERMISSIONS.BILLING_VIEW)
  const getStats = useServerFn(clientDashboardStatsFn)
  const getSections = useServerFn(clientDashboardSectionsFn)
  const getNetPayable = useServerFn(myNetPayableFn)
  const getConsumption = useServerFn(myConsumptionFn)
  const switchClient = useServerFn(setActiveClientFn)

  // A hard navigation, not router.invalidate() — every query on every
  // portal page keys off the server-side active-client cookie, not a
  // clientId in the query key, so a full reload is what guarantees nothing
  // stale from the previous client survives in the TanStack Query cache.
  const switchMutation = useMutation({
    mutationFn: (clientId: string) =>
      switchClient({ data: { client_id: clientId } }),
    onSuccess: () => {
      window.location.assign('/client')
    },
    onError: (err) =>
      toast.error(err instanceof Error ? err.message : 'Failed to switch client'),
  })

  const { data: stats, isLoading } = useQuery({
    queryKey: ['client-dashboard-stats'],
    queryFn: () => getStats(),
  })
  const { data: sections } = useQuery({
    queryKey: ['client-dashboard-sections'],
    queryFn: () => getSections(),
  })
  // Consumption billing (000077): once the agency switches over, the client
  // is billed on what each ad account spends and these summaries replace
  // Amount Payable and the Owes figures.
  const { data: consumption, isLoading: consumptionLoading } = useQuery({
    queryKey: ['consumption', 'mine'],
    queryFn: () => getConsumption(),
    enabled: seesBilling,
  })
  const live = consumption?.live === true
  // Amount Payable = Outstanding − Available Ad Credit, computed on the
  // server (net-due.fns.ts) from the ledger due and live Meta figures.
  // Old model only.
  const { data: netPayable, isLoading: netLoading } = useQuery({
    queryKey: ['my-net-payable'],
    queryFn: () => getNetPayable(),
    retry: false,
    enabled: seesBilling && consumption !== undefined && !live,
  })

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Dashboard</h1>
        {memberships.length > 1 ? (
          <>
            <p className="mt-1 text-xs text-muted-foreground">
              You have access to {memberships.length} clients — click one to
              switch.
            </p>
            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-sm">
              {memberships.map((m) => {
                const isActive = m.clientId === user.activeClientId
                return (
                  <button
                    key={m.clientId}
                    type="button"
                    disabled={isActive || switchMutation.isPending}
                    onClick={() => switchMutation.mutate(m.clientId)}
                    className={cn(
                      'flex items-center gap-2 rounded-full border px-2.5 py-1 transition-colors',
                      isActive
                        ? 'border-primary bg-primary/10 font-medium text-foreground'
                        : 'border-transparent text-muted-foreground hover:border-border hover:bg-accent disabled:opacity-50',
                    )}
                  >
                    {m.clientName}
                    <Badge variant="secondary">{m.clientCode}</Badge>
                  </button>
                )
              })}
            </div>
          </>
        ) : (
          <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            {memberships.map((m) => (
              <span key={m.clientId} className="flex items-center gap-2">
                {m.clientName}
                <Badge variant="secondary">{m.clientCode}</Badge>
              </span>
            ))}
          </div>
        )}
      </div>

      {seesBilling &&
        (live ? (
          <div className="space-y-4">
            <AccountPositionCard figures={consumption.client} audience="client" />
            <AdCreditSummary
              figures={consumption.client}
              reviewCount={consumption.client.review_accounts}
            />
            <ConsumptionFinancialSummary figures={consumption.client} audience="client" />
          </div>
        ) : (
          <NetDueCards
            audience="client"
            figures={netPayable}
            loading={netLoading || consumptionLoading}
          />
        ))}

      {/* Spent / approved / paid for a chosen period. */}
      <PeriodSection audience="client" consumptionLive={live} />

      {/* Counts and ledger totals in one strip — the cards above are the
          headline figures. */}
      <StatStrip
        loading={isLoading}
        stats={[
          // Switched over: the summaries above carry every money figure.
          ...SUMMARY.filter((item) =>
            live ? !item.billing && !item.usd : seesBilling || !item.billing,
          ).map((item) => {
            const raw = stats?.[item.stat] ?? undefined
            return {
              label: item.label,
              value:
                raw === undefined || raw === null
                  ? '—'
                  : item.usd
                    ? formatUsd(raw)
                    : Number(raw).toLocaleString(),
              to: item.to,
            }
          }),
          ...(seesBilling && !live
            ? stats?.currentDueUsd != null
              ? owesStats(stats.currentDueUsd, stats.usdRate).map((s) => ({ ...s, to: '/client/due' }))
              : [
                  { label: 'Owes (USD)', value: '—' },
                  { label: 'Owes (BDT)', value: '—' },
                ]
            : []),
        ]}
      />

      <div className="grid gap-4 lg:grid-cols-2">
        <SectionCard title="My Ad Accounts" viewAll={{ to: '/client/ad-accounts' }}>
          {(sections?.accounts.length ?? 0) === 0 ? (
            <EmptyState text="No ad accounts assigned." />
          ) : (
            <ul className="divide-y text-sm">
              {sections?.accounts.map((a) => (
                <li key={a.id} className="flex items-center justify-between py-2">
                  <Link
                    to="/client/ad-accounts/$accountId"
                    params={{ accountId: a.id }}
                    className="font-medium text-primary underline-offset-4 hover:underline"
                  >
                    {a.name}
                  </Link>
                  <span className="flex items-center gap-2">
                    {formatUsd(a.current_limit_usd)}
                    <StatusBadge status={a.status} />
                  </span>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>

        <SectionCard
          title="Pending Limit Requests"
          viewAll={{ to: '/client/limit-requests' }}
        >
          {(sections?.pendingLimitRequests.length ?? 0) === 0 ? (
            <EmptyState text="No pending requests." />
          ) : (
            <ul className="divide-y text-sm">
              {sections?.pendingLimitRequests.map((r) => (
                <li key={r.id} className="flex items-center justify-between py-2">
                  <span className="font-mono text-xs">{r.request_number}</span>
                  <span className="text-muted-foreground">
                    {r.ad_account?.name ?? '—'}
                  </span>
                  <span className="font-medium">
                    {formatUsd(r.requested_amount_usd)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>

        {seesBilling && (
        <SectionCard
          title="Payment Requests"
          viewAll={{ to: '/client/payment-requests' }}
        >
          {(sections?.paymentRequests.length ?? 0) === 0 ? (
            <EmptyState text="No open payment requests." />
          ) : (
            <ul className="divide-y text-sm">
              {sections?.paymentRequests.map((r) => (
                <li key={r.id} className="flex items-center justify-between py-2">
                  <span className="font-mono text-xs">{r.request_number}</span>
                  <span className="num font-medium">
                    {r.requested_amount_usd != null
                      ? formatUsd(r.requested_amount_usd)
                      : formatBdt(r.requested_amount_bdt)}
                  </span>
                  <StatusBadge status={r.status} />
                </li>
              ))}
            </ul>
          )}
        </SectionCard>

        )}

        {seesBilling && (
        <SectionCard title="Recent Payments" viewAll={{ to: '/client/due' }}>
          {(sections?.recentPayments.length ?? 0) === 0 ? (
            <EmptyState text="No payments yet." />
          ) : (
            <ul className="divide-y text-sm">
              {sections?.recentPayments.map((p) => (
                <li key={p.id} className="flex items-center justify-between py-2">
                  <span className="font-mono text-xs">{p.payment_number}</span>
                  <span className="font-medium">{formatBdt(p.amount_bdt)}</span>
                  <StatusBadge status={p.status} />
                </li>
              ))}
            </ul>
          )}
        </SectionCard>

        )}

        {seesBilling && (
        <SectionCard title="Recent Transactions" viewAll={{ to: '/client/statement' }}>
          {(sections?.recentTransactions.length ?? 0) === 0 ? (
            <EmptyState text="No transactions yet." />
          ) : (
            <ul className="divide-y text-sm">
              {sections?.recentTransactions.map((e) => (
                <li key={e.id} className="flex items-center justify-between py-2">
                  <StatusBadge status={e.type} />
                  <span className="text-muted-foreground">
                    {e.description ?? '—'}
                  </span>
                  <span className="num font-medium">
                    {Number(e.debit_usd) > 0
                      ? `+${formatUsd(e.debit_usd)}`
                      : `−${formatUsd(e.credit_usd)}`}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
        )}
      </div>
    </div>
  )
}
