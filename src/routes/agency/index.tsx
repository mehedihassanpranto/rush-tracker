import { Link, createFileRoute } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useServerFn } from '@tanstack/react-start'

import {
  adminDashboardSectionsFn,
  adminDashboardStatsFn,
} from '@/server/dashboard/dashboard.fns'
import type { AdminDashboardStats } from '@/server/dashboard/dashboard.fns'
import { formatBdt, formatUsd } from '@/lib/money/money'
import { hasPermission } from '@/lib/auth/types'
import { agencyPagePermission } from '@/lib/permissions/agency-roles'
import { StatStrip } from '@/components/shared/stat-strip'
import { OwesStacked } from '@/components/shared/owes'
import { NetDueCards } from '@/components/shared/net-due-cards'
import { agencyNetReceivableFn } from '@/server/finance/net-due.fns'
import { agencyConsumptionFn } from '@/server/finance/consumption.fns'
import { AdCreditSummary, ConsumptionFinancialSummary } from '@/components/shared/consumption'
import { PeriodSection } from '@/components/dashboard/period-section'
import {
  EmptyState,
  SectionCard,
  actionLabel,
  relativeTime,
} from '@/components/dashboard/section'

export const Route = createFileRoute('/agency/')({
  component: AdminDashboard,
})

type StatKey = keyof AdminDashboardStats

/** The counts strip; a pending queue with work in it is marked. */
const SUMMARY: Array<{ label: string; stat: StatKey; to: string; queue?: boolean }> = [
  { label: 'Total clients', stat: 'totalClients', to: '/agency/clients' },
  { label: 'Active ad accounts', stat: 'activeAccounts', to: '/agency/ad-accounts' },
  { label: 'Available ad accounts', stat: 'availableAccounts', to: '/agency/ad-accounts' },
  { label: 'Pending limit requests', stat: 'pendingLimitRequests', to: '/agency/limit-requests', queue: true },
  { label: 'Payments to verify', stat: 'pendingPaymentVerifications', to: '/agency/payments', queue: true },
]

function AdminDashboard() {
  const { user } = Route.useRouteContext()
  // A figure links to its page only when this login's role opens it.
  const canOpen = (path: string) => {
    const permission = agencyPagePermission(path)
    return permission === null || hasPermission(user, permission)
  }
  const getStats = useServerFn(adminDashboardStatsFn)
  const getSections = useServerFn(adminDashboardSectionsFn)

  const { data: stats, isLoading } = useQuery({
    queryKey: ['admin-dashboard-stats'],
    queryFn: () => getStats(),
  })
  const { data: sections } = useQuery({
    queryKey: ['admin-dashboard-sections'],
    queryFn: () => getSections(),
  })
  // Gross Receivable (the former "Total Outstanding Due"), the unused balance
  // on every client's active ad accounts, and the net still to collect —
  // computed on the server from the ledger and live Meta figures.
  // Old model only — consumption billing (000077) replaces it after the
  // switch-over with credit and billing totals.
  const getConsumption = useServerFn(agencyConsumptionFn)
  const { data: consumption, isLoading: consumptionLoading } = useQuery({
    queryKey: ['consumption', 'agency', 'dashboard'],
    queryFn: () => getConsumption({ data: { view: 'dashboard' } }),
  })
  const live = consumption?.live === true
  const getNetReceivable = useServerFn(agencyNetReceivableFn)
  const { data: net, isLoading: netLoading } = useQuery({
    queryKey: ['agency-net-receivable', 'dashboard'],
    queryFn: () => getNetReceivable({ data: { view: 'dashboard' } }),
    retry: false,
    enabled: consumption !== undefined && !live,
  })

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Dashboard</h1>
        <p className="text-sm text-muted-foreground">
          Agency-wide overview. Figures are derived from the ledger.
        </p>
      </div>

      {live ? (
        <div className="space-y-4">
          <AdCreditSummary
            figures={consumption.totals}
            reviewCount={consumption.totals.review_accounts}
          />
          <ConsumptionFinancialSummary
            figures={consumption.totals}
            dueHint={`${consumption.totals.clients_owing} client${
              consumption.totals.clients_owing === 1 ? '' : 's'
            } owing`}
          />
        </div>
      ) : (
        <NetDueCards
          audience="agency"
          figures={net?.totals}
          loading={netLoading || consumptionLoading}
        />
      )}

      {/* Spent / approved / paid for a chosen period (replaces the three fixed
          "Today's …" tiles). */}
      <PeriodSection audience="agency" consumptionLive={live} />

      <StatStrip
        loading={isLoading}
        stats={SUMMARY.map((item) => {
          const count = Number(stats?.[item.stat] ?? 0)
          return {
            label: item.label,
            value: count.toLocaleString(),
            to: canOpen(item.to) ? item.to : undefined,
            tone: item.queue && count > 0 ? ('attention' as const) : undefined,
          }
        })}
      />

      <div className="grid gap-4 lg:grid-cols-2">
        <SectionCard
          title="Pending Limit Requests"
          viewAll={{ to: '/agency/limit-requests' }}
        >
          {(sections?.pendingLimitRequests.length ?? 0) === 0 ? (
            <EmptyState text="No pending requests." />
          ) : (
            <ul className="divide-y text-sm">
              {sections?.pendingLimitRequests.map((r) => (
                <li key={r.id} className="flex items-center justify-between py-2">
                  <Link
                    to="/agency/limit-requests/$requestId"
                    params={{ requestId: r.id }}
                    className="text-primary underline-offset-4 hover:underline"
                  >
                    {r.request_number}
                  </Link>
                  <span className="text-muted-foreground">
                    {r.client?.name ?? '—'}
                  </span>
                  <span className="num font-medium">
                    {formatUsd(r.requested_amount_usd)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>

        <SectionCard
          title="Pending Payment Verification"
          viewAll={{ to: '/agency/payments' }}
        >
          {(sections?.pendingPayments.length ?? 0) === 0 ? (
            <EmptyState text="No pending payments." />
          ) : (
            <ul className="divide-y text-sm">
              {sections?.pendingPayments.map((p) => (
                <li key={p.id} className="flex items-center justify-between py-2">
                  <Link
                    to="/agency/payments/$paymentId"
                    params={{ paymentId: p.id }}
                    className="text-primary underline-offset-4 hover:underline"
                  >
                    {p.payment_number}
                  </Link>
                  <span className="text-muted-foreground">
                    {p.client?.name ?? '—'}
                  </span>
                  <span className="num font-medium">{formatBdt(p.amount_bdt)}</span>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>

        <SectionCard title="Clients With Highest Due" viewAll={{ to: '/agency/clients' }}>
          {(sections?.topDueClients.length ?? 0) === 0 ? (
            <EmptyState text="No outstanding due." />
          ) : (
            <ul className="divide-y text-sm">
              {sections?.topDueClients.map((c) => (
                <li
                  key={c.client_id}
                  className="flex items-center justify-between py-2"
                >
                  <Link
                    to="/agency/clients/$clientId"
                    params={{ clientId: c.client_id }}
                    className="text-primary underline-offset-4 hover:underline"
                  >
                    {c.name}
                  </Link>
                  <OwesStacked usd={c.current_due_usd} rate={c.usd_rate} className="font-medium" />
                </li>
              ))}
            </ul>
          )}
        </SectionCard>

        <SectionCard title="Recent Limit Approvals" viewAll={{ to: '/agency/limit-requests' }}>
          {(sections?.recentApprovals.length ?? 0) === 0 ? (
            <EmptyState text="No approvals yet." />
          ) : (
            <ul className="divide-y text-sm">
              {sections?.recentApprovals.map((r) => (
                <li key={r.id} className="flex items-center justify-between py-2">
                  <span className="text-muted-foreground">
                    {r.client?.name ?? '—'}
                  </span>
                  <span className="inline-flex flex-col items-end leading-tight">
                    <span className="num font-medium">
                      {formatUsd(r.approved_amount_usd ?? r.requested_amount_usd)}
                    </span>
                    {r.bdt_charge != null && (
                      <span className="num text-xs text-muted-foreground">
                        {formatBdt(r.bdt_charge)}
                      </span>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>

        <SectionCard title="Recent Payments" viewAll={{ to: '/agency/payments' }}>
          {(sections?.recentPayments.length ?? 0) === 0 ? (
            <EmptyState text="No payments yet." />
          ) : (
            <ul className="divide-y text-sm">
              {sections?.recentPayments.map((p) => (
                <li key={p.id} className="flex items-center justify-between py-2">
                  <span className="text-muted-foreground">
                    {p.client?.name ?? '—'}
                  </span>
                  <span className="inline-flex flex-col items-end leading-tight">
                    <span className="num font-medium">{formatBdt(p.amount_bdt)}</span>
                    {p.amount_usd != null && (
                      <span className="num text-xs text-muted-foreground">
                        {formatUsd(p.amount_usd)}
                      </span>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>

        <SectionCard title="Recent Activity">
          {(sections?.recentActivity.length ?? 0) === 0 ? (
            <EmptyState text="No activity yet." />
          ) : (
            <ul className="divide-y text-sm">
              {sections?.recentActivity.map((a) => (
                <li key={a.id} className="flex items-center justify-between py-2">
                  <span>{actionLabel(a.action)}</span>
                  <span className="text-xs text-muted-foreground">
                    {a.actor_name ? `${a.actor_name} · ` : ''}
                    {relativeTime(a.created_at)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
      </div>
    </div>
  )
}
