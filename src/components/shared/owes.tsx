import { dec } from '@/lib/money/money'
import { formatBdtOf, formatUsd, rateNote } from '@/lib/money/currency'
import type { MoneyInput } from '@/lib/money/money'
import type { StripStat } from '@/components/shared/stat-strip'
import { cn } from '@/lib/utils'

/**
 * What a client owes, the one way it's shown everywhere (docs/USD_SWITCH.md
 * Phase 4): "Owes (USD)" — the ledger's dollars, authoritative — and
 * "Owes (BDT)" = those dollars × the client's rate, with the rate beside it.
 * Below zero means the client holds a credit.
 */

function tone(usd: MoneyInput): 'due' | 'clear' {
  return dec(usd).gt(0) ? 'due' : 'clear'
}

/** The two StatStrip figures. */
export function owesStats(usd: MoneyInput, rate: string | null | undefined): Array<StripStat> {
  return [
    { label: 'Owes (USD)', value: formatUsd(usd), tone: tone(usd) },
    { label: 'Owes (BDT)', value: formatBdtOf(usd, rate) ?? '—', hint: rateNote(rate) },
  ]
}

/** Taka for a dollar due, for a table cell: "—" without a usable rate, and
 * the rate on hover. */
export function OwesBdt({
  usd,
  rate,
  className,
}: {
  usd: MoneyInput
  rate: string | null | undefined
  className?: string
}) {
  return (
    <span className={cn('num', className)} title={rateNote(rate)}>
      {formatBdtOf(usd, rate) ?? '—'}
    </span>
  )
}

/** Dollars over taka in one cell, for tight lists: "$80.84" / "৳10,832.56". */
export function OwesStacked({
  usd,
  rate,
  className,
}: {
  usd: MoneyInput
  rate: string | null | undefined
  className?: string
}) {
  return (
    <span className={cn('inline-flex flex-col items-end leading-tight', className)}>
      <span className="num">{formatUsd(usd)}</span>
      <OwesBdt usd={usd} rate={rate} className="text-xs text-muted-foreground" />
    </span>
  )
}
