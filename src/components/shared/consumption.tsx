import { Link } from '@tanstack/react-router'
import { AlertTriangle } from 'lucide-react'
import { formatBdt, formatUsd } from '@/lib/money/money'
import { CONSUMPTION_STATUS_LABEL } from '@/lib/finance/consumption'
import { StatStrip } from '@/components/shared/stat-strip'
import { StatusBadge } from '@/components/shared/status-badge'
import { Card } from '@/components/ui/card'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import type { ConsumptionBucket, ConsumptionStatus } from '@/lib/finance/consumption'
import { cn } from '@/lib/utils'

/**
 * Consumption billing (owner, 2026-12-25; migration 000077), shown the same
 * way on the agency's client page, the client portal and an ad account's page:
 *
 *  - Ad Credit Summary — credit put on the accounts, what was spent of it, and
 *    what's left. Unused credit is NOT money owed or held.
 *  - Financial Summary — what's billed (the spend, ± billing adjustments),
 *    what was paid, and the difference as Outstanding Due or Advance, in USD
 *    with taka beside (USD × the account's rate).
 *
 * Every figure comes from the server (consumption_balances()); nothing is
 * worked out here.
 */

export function ConsumptionStatusBadge({ status }: { status: ConsumptionStatus }) {
  return <StatusBadge status={status} label={CONSUMPTION_STATUS_LABEL[status]} />
}

/** "$80.84" over "৳10,832.56" — the taka line only when there's a rate. */
function UsdWithBdt({ usd, bdt, className }: { usd: string; bdt: string | null; className?: string }) {
  return (
    <span className={cn('inline-flex flex-col leading-tight', className)}>
      <span className="num">{formatUsd(usd)}</span>
      {bdt != null && Number(usd) > 0 && (
        <span className="num text-xs font-normal text-muted-foreground">{formatBdt(bdt)}</span>
      )}
    </span>
  )
}

interface CreditFigures {
  assigned_usd: string
  consumed_usd: string
  remaining_usd: string
}

export function AdCreditSummary({
  figures,
  loading = false,
  reviewCount = 0,
}: {
  figures: CreditFigures | undefined
  loading?: boolean
  /** Accounts where spend ran past the credit (Meta overshot the cap). */
  reviewCount?: number
}) {
  const f = figures ?? { assigned_usd: '0', consumed_usd: '0', remaining_usd: '0' }
  return (
    <section aria-label="Ad credit summary" className="space-y-2">
      <h2 className="text-sm font-medium text-muted-foreground">Ad Credit Summary</h2>
      <StatStrip
        loading={loading}
        stats={[
          { label: 'Total Credit Assigned', value: formatUsd(f.assigned_usd) },
          { label: 'Total Credit Consumed', value: formatUsd(f.consumed_usd), hint: 'Spent on Meta' },
          {
            label: 'Remaining Credit',
            value: formatUsd(f.remaining_usd),
            hint: reviewCount > 0
              ? `${reviewCount} account${reviewCount === 1 ? '' : 's'} spent past the credit — review`
              : 'Unused ad credit — not money owed',
            tone: Number(f.remaining_usd) < 0 ? 'due' : undefined,
          },
        ]}
      />
    </section>
  )
}

interface MoneyFigures {
  billable_usd: string
  paid_usd: string
  due_usd: string
  advance_usd: string
  due_bdt: string | null
  advance_bdt: string | null
  /** Absent (agency totals) = no Payment Status tile. */
  status?: ConsumptionStatus
}

export function ConsumptionFinancialSummary({
  figures,
  loading = false,
  unallocatedUsd,
  dueHint,
}: {
  figures: MoneyFigures | undefined
  loading?: boolean
  /** Part of the advance not tied to an ad account yet (client level). */
  unallocatedUsd?: string
  dueHint?: string
}) {
  const f = figures ?? {
    billable_usd: '0', paid_usd: '0', due_usd: '0', advance_usd: '0',
    due_bdt: null, advance_bdt: null, status: 'NO_ACTIVITY' as const,
  }
  return (
    <section aria-label="Financial summary" className="space-y-2">
      <h2 className="text-sm font-medium text-muted-foreground">Financial Summary</h2>
      <StatStrip
        loading={loading}
        stats={[
          { label: 'Total Billable', value: formatUsd(f.billable_usd), hint: 'What was spent, ± adjustments' },
          { label: 'Total Payment Received', value: formatUsd(f.paid_usd) },
          {
            label: 'Outstanding Due',
            value: <UsdWithBdt usd={f.due_usd} bdt={f.due_bdt} />,
            hint: dueHint,
            tone: Number(f.due_usd) > 0 ? 'due' : 'clear',
          },
          {
            label: 'Advance Payment',
            value: <UsdWithBdt usd={f.advance_usd} bdt={f.advance_bdt} />,
            hint:
              unallocatedUsd && Number(unallocatedUsd) > 0
                ? `${formatUsd(unallocatedUsd)} not tied to an account yet`
                : 'Paid ahead of spend',
            tone: Number(f.advance_usd) > 0 ? 'clear' : undefined,
          },
          ...(f.status
            ? [{ label: 'Payment Status', value: <ConsumptionStatusBadge status={f.status} /> }]
            : []),
        ]}
      />
    </section>
  )
}

/**
 * One row per ad account the client holds or held (and, when it has money in
 * it, a row for payments not tied to an account). Wide: scrolls sideways on a
 * phone instead of squeezing.
 */
export function ConsumptionAccountsTable({
  buckets,
  linkTo,
  emptyText = 'No ad account activity yet.',
}: {
  buckets: Array<ConsumptionBucket>
  /** Where an account name links to; omitted = plain text. */
  linkTo?: 'agency' | 'client'
  emptyText?: string
}) {
  const rows = buckets.filter(
    (b) => b.ad_account_id != null || Number(b.paid_usd) !== 0 || Number(b.billable_usd) !== 0,
  )
  return (
    <Card className="p-0">
      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Ad account</TableHead>
              <TableHead className="text-right">Assigned</TableHead>
              <TableHead className="text-right">Consumed</TableHead>
              <TableHead className="text-right">Remaining</TableHead>
              <TableHead className="text-right">Billable</TableHead>
              <TableHead className="text-right">Paid</TableHead>
              <TableHead className="text-right">Due</TableHead>
              <TableHead className="text-right">Advance</TableHead>
              <TableHead>Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 && (
              <TableRow>
                <TableCell colSpan={9}>
                  <div className="py-8 text-center text-sm text-muted-foreground">{emptyText}</div>
                </TableCell>
              </TableRow>
            )}
            {rows.map((b) => (
              <TableRow key={b.ad_account_id ?? 'unallocated'}>
                <TableCell>
                  {b.ad_account_id == null ? (
                    <span className="text-muted-foreground">Not tied to an account</span>
                  ) : (
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono text-xs text-muted-foreground">{b.account_code}</span>
                      {linkTo === 'agency' ? (
                        <Link
                          to="/agency/ad-accounts/$accountId"
                          params={{ accountId: b.ad_account_id }}
                          className="font-medium text-primary underline-offset-4 hover:underline"
                        >
                          {b.account_name}
                        </Link>
                      ) : linkTo === 'client' && b.active ? (
                        <Link
                          to="/client/ad-accounts/$accountId"
                          params={{ accountId: b.ad_account_id }}
                          className="font-medium text-primary underline-offset-4 hover:underline"
                        >
                          {b.account_name}
                        </Link>
                      ) : (
                        <span className="font-medium">{b.account_name}</span>
                      )}
                      {!b.active && <span className="text-xs text-muted-foreground">(released)</span>}
                      {b.needs_review && (
                        <span title="Spend ran past the credit on this account — review it">
                          <AlertTriangle className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                        </span>
                      )}
                    </div>
                  )}
                </TableCell>
                <TableCell className="num text-right">{b.ad_account_id ? formatUsd(b.assigned_usd) : '—'}</TableCell>
                <TableCell className="num text-right">{b.ad_account_id ? formatUsd(b.consumed_usd) : '—'}</TableCell>
                <TableCell
                  className={cn('num text-right', Number(b.remaining_usd) < 0 && 'text-red-600 dark:text-red-400')}
                >
                  {b.ad_account_id ? formatUsd(b.remaining_usd) : '—'}
                </TableCell>
                <TableCell className="num text-right">{formatUsd(b.billable_usd)}</TableCell>
                <TableCell className="num text-right">{formatUsd(b.paid_usd)}</TableCell>
                <TableCell className="text-right">
                  <UsdWithBdt
                    usd={b.due_usd}
                    bdt={b.due_bdt}
                    className={cn('items-end', Number(b.due_usd) > 0 && 'text-red-600 dark:text-red-400')}
                  />
                </TableCell>
                <TableCell className="text-right">
                  <UsdWithBdt usd={b.advance_usd} bdt={b.advance_bdt} className="items-end" />
                </TableCell>
                <TableCell>
                  <ConsumptionStatusBadge status={b.status} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </Card>
  )
}
