import { Link } from '@tanstack/react-router'
import { AlertTriangle } from 'lucide-react'
import { formatBdt, formatUsd } from '@/lib/money/money'
import {
  CONSUMPTION_STATUS_LABEL,
  accountPosition,
  assignedBreakdownText,
  remainingCreditDisplay,
} from '@/lib/finance/consumption'
import { StatStrip } from '@/components/shared/stat-strip'
import { StatusBadge } from '@/components/shared/status-badge'
import { Card } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import type {
  AssignedBreakdown,
  ConsumptionBucket,
  ConsumptionClient,
  ConsumptionStatus,
} from '@/lib/finance/consumption'
import { cn } from '@/lib/utils'

/**
 * Consumption billing (owner, 2026-12-25; migration 000077), shown the same
 * way on the agency's client page, the client portal and an ad account's page:
 *
 *  - Account Position — the headline: Owes / Prepaid / Settled (owner's
 *    addendum 2026-12-26; replaces Net Credit). From billable and paid only.
 *  - Ad Credit Summary — credit put on the accounts, what was spent of it, and
 *    what's left (negative = "Overspent"). Unused credit is NOT money owed or
 *    held.
 *  - Financial Summary — what was paid, what's billed (the spend, ± billing
 *    adjustments), and the difference as Outstanding Due or Advance, in USD
 *    with taka beside (USD × the account's rate).
 *  - Breakdown — the same rows, one column per ad account plus the client
 *    total.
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

/** "$446.14", or "Overspent $26.17" in red when spend ran past the credit. */
function RemainingCredit({ usd, className }: { usd: string; className?: string }) {
  const r = remainingCreditDisplay(usd)
  if (!r.overspent) return <span className={cn('num', className)}>{formatUsd(r.usd)}</span>
  return (
    <span className={cn('inline-flex flex-wrap items-baseline gap-x-1 text-red-600 dark:text-red-400', className)}>
      <span className="text-[0.8em] font-medium">Overspent</span>
      <span className="num">{formatUsd(r.usd)}</span>
    </span>
  )
}

export function AdCreditSummary({
  figures,
  loading = false,
  reviewCount = 0,
  assigned,
}: {
  figures: CreditFigures | undefined
  loading?: boolean
  /** Accounts where spend ran past the credit (Meta overshot the cap). */
  reviewCount?: number
  /** Agency only: Credit Assigned reconciled with the limits approved. */
  assigned?: AssignedBreakdown
}) {
  const f = figures ?? { assigned_usd: '0', consumed_usd: '0', remaining_usd: '0' }
  const overspent = remainingCreditDisplay(f.remaining_usd).overspent
  return (
    <section aria-label="Ad credit summary" className="space-y-2">
      <h2 className="text-sm font-medium text-muted-foreground">Ad Credit Summary</h2>
      <StatStrip
        loading={loading}
        stats={[
          {
            label: 'Credit Assigned',
            value: formatUsd(f.assigned_usd),
            hint: assigned ? assignedBreakdownText(assigned) : undefined,
          },
          { label: 'Credit Consumed', value: formatUsd(f.consumed_usd), hint: 'Spent on Meta' },
          {
            label: 'Remaining Credit',
            value: <RemainingCredit usd={f.remaining_usd} />,
            hint: reviewCount > 0
              ? `${reviewCount} account${reviewCount === 1 ? '' : 's'} spent past the credit — billed as used`
              : overspent
                ? 'Spend ran past the credit — billed as used'
                : 'Unused ad credit — not money owed',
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
  /** Billable × rate (each account's own); absent = USD only. */
  billable_bdt?: string | null
  /** Client level: the taka actually received, kept as a record. */
  received_bdt?: string
  /** Absent (agency totals) = no Payment Status tile. */
  status?: ConsumptionStatus
}

export function ConsumptionFinancialSummary({
  figures,
  loading = false,
  unallocatedUsd,
  dueHint,
  audience = 'agency',
}: {
  figures: MoneyFigures | undefined
  loading?: boolean
  /** Part of the advance not tied to an ad account yet (client level). */
  unallocatedUsd?: string
  dueHint?: string
  /** The client's own pages word the advance for the client. */
  audience?: 'agency' | 'client'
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
          {
            label: 'Payment Received',
            value: formatUsd(f.paid_usd),
            // The taka is what was actually paid, at the rates paid — a
            // record, not USD × today's rate.
            hint:
              f.received_bdt !== undefined
                ? `${formatBdt(f.received_bdt)} ${audience === 'client' ? 'paid' : 'received'}, less refunds`
                : 'Payments, less refunds',
          },
          {
            label: 'Billable Amount',
            value:
              f.billable_bdt !== undefined ? (
                <UsdWithBdt usd={f.billable_usd} bdt={f.billable_bdt} />
              ) : (
                formatUsd(f.billable_usd)
              ),
            hint: 'Credit consumed, ± adjustments',
          },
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
              audience === 'client'
                ? 'Applied automatically to future usage'
                : unallocatedUsd && Number(unallocatedUsd) > 0
                  ? `${formatUsd(unallocatedUsd)} not tied to an account yet`
                  : 'Paid ahead of usage',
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

type PositionFigures = Pick<ConsumptionBucket, 'due_usd' | 'advance_usd' | 'due_bdt' | 'advance_bdt'>

/** "Owes $52.69" / "Prepaid $301.42" / "Settled" — one line, for tables. */
export function PositionText({ figures, className }: { figures: PositionFigures; className?: string }) {
  const p = accountPosition(figures)
  if (p.kind === 'OWES') {
    return <span className={cn('font-medium text-red-600 dark:text-red-400', className)}>Owes <span className="num">{formatUsd(p.usd)}</span></span>
  }
  if (p.kind === 'PREPAID') {
    return <span className={cn('font-medium text-emerald-600 dark:text-emerald-400', className)}>Prepaid <span className="num">{formatUsd(p.usd)}</span></span>
  }
  return <span className={cn('text-muted-foreground', className)}>Settled</span>
}

/**
 * The headline card: where the client (or one ad account) stands, from
 * billable and paid only — never assigned credit (lib accountPosition()).
 */
export function AccountPositionCard({
  figures,
  loading = false,
  audience = 'agency',
  scope = 'client',
}: {
  figures: PositionFigures | undefined
  loading?: boolean
  audience?: 'agency' | 'client'
  /** 'account' = one ad account's position (its page). */
  scope?: 'client' | 'account'
}) {
  const p = figures ? accountPosition(figures) : null
  const where = scope === 'account' ? 'this ad account' : audience === 'client' ? 'your ad accounts' : "this client's ad accounts"
  return (
    <Card className="gap-1 px-5 py-4" role="region" aria-label="Account position">
      <span className="text-xs font-medium text-muted-foreground">Account Position</span>
      {loading || !p ? (
        <Skeleton className="mt-1 h-8 w-40" />
      ) : (
        <>
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
            <span
              className={cn(
                'text-2xl font-semibold tracking-tight',
                p.kind === 'OWES' && 'text-red-600 dark:text-red-400',
                p.kind === 'PREPAID' && 'text-emerald-600 dark:text-emerald-400',
              )}
            >
              {p.kind === 'OWES' ? 'Owes ' : p.kind === 'PREPAID' ? 'Prepaid ' : 'Settled'}
              {p.kind !== 'SETTLED' && <span className="num">{formatUsd(p.usd)}</span>}
            </span>
            {p.kind !== 'SETTLED' && p.bdt != null && (
              <span className="num text-sm text-muted-foreground">{formatBdt(p.bdt)}</span>
            )}
          </div>
          <p className="text-sm text-muted-foreground">
            {p.kind === 'PREPAID'
              ? `The next ${formatUsd(p.usd)} of usage is already paid.`
              : p.kind === 'OWES'
                ? `Outstanding due across ${where}.`
                : 'Nothing owed and nothing paid ahead.'}
          </p>
          {p.kind === 'OWES' && p.alsoAdvanceUsd && (
            <p className="text-sm text-muted-foreground">
              {audience === 'client' ? 'You also have ' : 'Also '}
              <span className="num font-medium text-emerald-600 dark:text-emerald-400">{formatUsd(p.alsoAdvanceUsd)}</span>
              {p.alsoAdvanceBdt != null && <span className="num"> ({formatBdt(p.alsoAdvanceBdt)})</span>}
              {audience === 'client'
                ? ' paid ahead on other ad accounts. It is not taken off this due automatically.'
                : ' paid ahead on other ad accounts — not netted; move it with an Advance adjustment.'}
            </p>
          )}
        </>
      )}
    </Card>
  )
}

type Column = {
  key: string
  figures: Omit<ConsumptionBucket, 'client_id' | 'ad_account_id' | 'account_code' | 'account_name' | 'active' | 'usd_rate' | 'needs_review' | 'billable_bdt'> & {
    billable_bdt?: string | null
  }
  /** null = the client total; undefined account = money not tied to an account. */
  bucket: ConsumptionBucket | null
}

/**
 * The breakdown (owner's addendum, 2026-12-26): the summary's rows down the
 * side, one column per ad account the client holds or held (plus, when it has
 * money in it, a column for payments not tied to an account) and the client
 * total first. Wide: scrolls sideways with the labels pinned.
 * A released account shows Remaining $0: release returns its unused credit
 * (ASSIGNMENT_REVERSAL); its due or advance stays with the client.
 */
export function ConsumptionBreakdownTable({
  buckets,
  total,
  linkTo,
  emptyText = 'No ad account activity yet.',
}: {
  buckets: Array<ConsumptionBucket>
  total: ConsumptionClient | undefined
  /** Where an account name links to; omitted = plain text. */
  linkTo?: 'agency' | 'client'
  emptyText?: string
}) {
  const accounts = buckets.filter(
    (b) => b.ad_account_id != null || Number(b.paid_usd) !== 0 || Number(b.billable_usd) !== 0,
  )
  if (accounts.length === 0 || !total) {
    return (
      <Card className="py-8 text-center text-sm text-muted-foreground">{emptyText}</Card>
    )
  }
  const columns: Array<Column> = [
    { key: 'total', figures: total, bucket: null },
    ...accounts.map((b) => ({ key: b.ad_account_id ?? 'unallocated', figures: b, bucket: b })),
  ]
  const credit = (c: Column) => c.bucket == null || c.bucket.ad_account_id != null
  const rows: Array<{ label: string; cell: (c: Column) => React.ReactNode }> = [
    { label: 'Credit Assigned', cell: (c) => (credit(c) ? <span className="num">{formatUsd(c.figures.assigned_usd)}</span> : '—') },
    { label: 'Credit Consumed', cell: (c) => (credit(c) ? <span className="num">{formatUsd(c.figures.consumed_usd)}</span> : '—') },
    { label: 'Remaining Credit', cell: (c) => (credit(c) ? <RemainingCredit usd={c.figures.remaining_usd} /> : '—') },
    { label: 'Payment Received', cell: (c) => <span className="num">{formatUsd(c.figures.paid_usd)}</span> },
    {
      label: 'Billable Amount',
      cell: (c) => <UsdWithBdt usd={c.figures.billable_usd} bdt={c.figures.billable_bdt ?? null} className="items-end" />,
    },
    {
      label: 'Outstanding Due',
      cell: (c) => (
        <UsdWithBdt
          usd={c.figures.due_usd}
          bdt={c.figures.due_bdt}
          className={cn('items-end', Number(c.figures.due_usd) > 0 && 'text-red-600 dark:text-red-400')}
        />
      ),
    },
    {
      label: 'Advance Payment',
      cell: (c) => <UsdWithBdt usd={c.figures.advance_usd} bdt={c.figures.advance_bdt} className="items-end" />,
    },
    { label: 'Payment Status', cell: (c) => <ConsumptionStatusBadge status={c.figures.status} /> },
    { label: 'Account Position', cell: (c) => <PositionText figures={c.figures} className="whitespace-nowrap" /> },
  ]
  const pin = 'sticky left-0 z-10 bg-card'
  return (
    <Card className="p-0">
      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className={cn(pin, 'min-w-36')}>
                <span className="sr-only">Figure</span>
              </TableHead>
              {columns.map((c) => (
                <TableHead key={c.key} className="min-w-32 py-2 text-right align-bottom">
                  <AccountHeader bucket={c.bucket} linkTo={linkTo} />
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.label}>
                <TableCell className={cn(pin, 'whitespace-nowrap text-muted-foreground')}>{r.label}</TableCell>
                {columns.map((c) => (
                  <TableCell key={c.key} className={cn('text-right', c.bucket == null && 'bg-muted/40 font-medium')}>
                    {r.cell(c)}
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
    </Card>
  )
}

function AccountHeader({ bucket: b, linkTo }: { bucket: ConsumptionBucket | null; linkTo?: 'agency' | 'client' }) {
  if (b == null) return <span className="font-semibold text-foreground">Client total</span>
  if (b.ad_account_id == null) return <span className="font-normal text-muted-foreground">Not tied to an account</span>
  const name =
    linkTo === 'agency' ? (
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
      <span className="font-medium text-foreground">{b.account_name}</span>
    )
  return (
    <span className="inline-flex flex-col items-end gap-0.5 whitespace-normal leading-tight">
      <span className="inline-flex items-center gap-1">
        {b.needs_review && (
          <span title="Spend ran past the credit on this account — billed as used">
            <AlertTriangle className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
          </span>
        )}
        <span className="font-mono text-xs font-normal text-muted-foreground">{b.account_code}</span>
      </span>
      {name}
      {!b.active && <span className="text-xs font-normal text-muted-foreground">Released</span>}
    </span>
  )
}
