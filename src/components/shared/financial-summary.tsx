import { formatUsd } from '@/lib/money/money'
import { owesStats } from '@/components/shared/owes'
import { StatStrip } from '@/components/shared/stat-strip'
import { NetDueCards } from '@/components/shared/net-due-cards'
import type { NetDueFigures } from '@/lib/money/net-due'
import type { ClientFinancials } from '@/types/domain'

/** Client financial summary cards (spec §34, §66, §69). Ledger-derived, in
 * dollars; taka only as Owes (BDT) = dollars × the client's rate. */
export function FinancialSummary({
  financials,
  totalRemainingUsd,
  totalMetaDueUsd,
  net,
}: {
  financials: ClientFinancials
  /**
   * Net Receivable / Amount Payable row (net-due.fns.ts). When given, it
   * replaces the "Total Remaining" card, shown there as Available Ad Credit /
   * Unused Ad Balance next to the net.
   */
  net?: { audience: 'client' | 'agency'; figures: NetDueFigures | undefined; loading: boolean }
  /**
   * Sum of Meta spend headroom (spend_cap - amount_spent) across the
   * client's own USD-currency linked ad accounts — not ledger-derived, so
   * it's a separate prop rather than a `ClientFinancials` field. `null`/
   * omitted hides the card entirely (no Meta access, or data not loaded
   * yet) rather than showing a permanent "—".
   */
  totalRemainingUsd?: string | null
  /**
   * Sum of Meta Due (balance owed to Meta) across the same set of accounts
   * as totalRemainingUsd — same not-ledger-derived, hide-until-loaded
   * treatment.
   */
  totalMetaDueUsd?: string | null
}) {
  const stats = [
    { label: 'Total approved (USD)', value: formatUsd(financials.total_approved_usd) },
    { label: 'Total billed (USD)', value: formatUsd(financials.total_billed_usd) },
    { label: 'Total paid (USD)', value: formatUsd(financials.total_paid_usd) },
    ...owesStats(financials.current_due_usd, financials.usd_rate),
    ...(totalRemainingUsd != null && !net
      ? [
          {
            label: 'Total remaining',
            value: formatUsd(totalRemainingUsd),
            hint: 'Meta spend headroom, linked USD accounts',
          },
        ]
      : []),
    ...(totalMetaDueUsd != null
      ? [
          {
            label: 'Meta Due',
            value: formatUsd(totalMetaDueUsd),
            hint: 'Owed to Meta, linked USD accounts',
          },
        ]
      : []),
  ]
  const grid = <StatStrip stats={stats} />
  if (!net) return grid
  return (
    <div className="space-y-4">
      <NetDueCards audience={net.audience} figures={net.figures} loading={net.loading} />
      {grid}
    </div>
  )
}
