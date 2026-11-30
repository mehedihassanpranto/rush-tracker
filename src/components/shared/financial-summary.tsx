import { formatBdt, formatUsd } from '@/lib/money/money'
import { StatStrip } from '@/components/shared/stat-strip'
import { NetDueCards } from '@/components/shared/net-due-cards'
import type { NetDueFigures } from '@/lib/money/net-due'
import type { ClientFinancials } from '@/types/domain'

/** Client financial summary cards (spec §34, §66, §69). Ledger-derived. */
export function FinancialSummary({
  financials,
  totalRemainingUsd,
  totalMetaDueUsd,
  net,
}: {
  financials: ClientFinancials
  /**
   * Net Receivable / Amount Payable row (net-due.fns.ts). When given, it
   * replaces the "Current Due (USD, approx.)" and "Total Remaining" cards —
   * the same two figures, shown as Outstanding / Gross Receivable and
   * Available Ad Credit / Unused Ad Balance next to their net.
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
  const due = Number(financials.current_due)
  const stats = [
    { label: 'Total approved (USD)', value: formatUsd(financials.total_approved_usd) },
    { label: 'Total billed (BDT)', value: formatBdt(financials.total_debit) },
    { label: 'Total paid (BDT)', value: formatBdt(financials.total_credit) },
    {
      label: 'Current due (BDT)',
      value: formatBdt(financials.current_due),
      tone: due > 0 ? ('due' as const) : ('clear' as const),
    },
    ...(net
      ? []
      : [
          {
            label: 'Current due (USD, approx.)',
            value: formatUsd(financials.current_due_usd),
            hint: "At this client's USD rate",
          },
        ]),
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
