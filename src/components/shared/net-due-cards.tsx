import { formatBdt, formatUsd } from '@/lib/money/money'
import { clientPayableView, receivableView } from '@/lib/money/net-due'
import type { NetDueFigures } from '@/lib/money/net-due'
import { StatCard } from '@/components/shared/stat-card'

const DUE = 'text-red-600 dark:text-red-400'
const CLEAR = 'text-emerald-600 dark:text-emerald-400'

function unreadNote(f: NetDueFigures | undefined): string {
  if (!f || f.unreadAccounts === 0) return ''
  return ` · Meta figures missing for ${f.unreadAccounts} account${f.unreadAccounts === 1 ? '' : 's'}`
}

function hasOverLimit(f: NetDueFigures | undefined): boolean {
  return Boolean(f && Number(f.overLimitUsd) > 0)
}

/** Three cards normally; a fourth (spend over the billed limit) only when
 * there is some, so the usual row stays as it was. */
function gridClass(four: boolean): string {
  return four
    ? 'grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4'
    : 'grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4'
}

/**
 * On a phone the net figure is full width and the others sit side by side.
 *
 * Gross due, spend over the billed limit, unused ad credit and the net of
 * them (src/lib/money/net-due.ts), worded for who's reading:
 *  - client: Amount Payable (never below $0; a surplus shows as a credit
 *    balance), Outstanding, Spent over limit (only when > 0), Available Ad
 *    Credit;
 *  - agency/platform: Net Receivable (or Net Credit when negative), Gross
 *    Receivable, Spent Over Limit (only when > 0), Unused Ad Balance — with
 *    the BDT equivalents as hints.
 */
export function NetDueCards({
  audience,
  figures,
  loading = false,
}: {
  audience: 'client' | 'agency'
  figures: NetDueFigures | undefined
  loading?: boolean
}) {
  const busy = loading || !figures
  const over = hasOverLimit(figures)
  const headline = over ? 'col-span-2 lg:col-span-1' : 'col-span-2 sm:col-span-1'
  if (audience === 'client') {
    const view = figures ? clientPayableView(figures.netUsd) : null
    return (
      <div className={gridClass(over)}>
        <StatCard
          highlight
          className={headline}
          label="Amount Payable"
          hint={
            view?.creditBalance
              ? `Credit balance ${formatUsd(view.creditBalance)} — your ad credit is more than you owe`
              : over
                ? `Outstanding plus spend over your limits, minus your available ad credit${unreadNote(figures)}`
                : `Outstanding minus your available ad credit${unreadNote(figures)}`
          }
          value={view ? formatUsd(view.payable) : '—'}
          valueClassName={view ? (Number(view.payable) > 0 ? DUE : CLEAR) : ''}
          loading={busy}
        />
        <StatCard
          label="Outstanding"
          hint="Billed minus paid, in USD (approx.)"
          value={figures ? formatUsd(figures.grossDueUsd) : '—'}
          loading={busy}
        />
        {over && (
          <StatCard
            label="Spent over limit"
            hint="Spent beyond your approved limits — not billed yet"
            value={formatUsd(figures!.overLimitUsd)}
            valueClassName={DUE}
            loading={busy}
          />
        )}
        <StatCard
          label="Available Ad Credit"
          hint="Unused balance within your approved limits"
          value={figures ? formatUsd(figures.adCreditUsd) : '—'}
          loading={busy}
        />
      </div>
    )
  }

  const view = figures ? receivableView(figures.netUsd) : null
  const netBdt = figures ? receivableView(figures.netBdt) : null
  return (
    <div className={gridClass(over)}>
      <StatCard
        highlight
        className={headline}
        label={view?.kind === 'credit' ? 'Net Credit (USD)' : 'Net Receivable (USD)'}
        hint={
          view?.kind === 'credit'
            ? `Unused ad balance exceeds the due · ≈ ${formatBdt(netBdt!.amount)}${unreadNote(figures)}`
            : `Gross${over ? ' plus spent over limit,' : ''} minus unused ad balance · ≈ ${netBdt ? formatBdt(netBdt.amount) : '—'}${unreadNote(figures)}`
        }
        value={view ? formatUsd(view.amount) : '—'}
        valueClassName={view ? (view.kind === 'receivable' && Number(view.amount) > 0 ? DUE : CLEAR) : ''}
        loading={busy}
      />
      <StatCard
        label="Gross Receivable (USD)"
        hint={`Billed minus paid · ${figures ? formatBdt(figures.grossDueBdt) : '—'}`}
        value={figures ? formatUsd(figures.grossDueUsd) : '—'}
        loading={busy}
      />
      {over && (
        <StatCard
          label="Spent Over Limit (USD)"
          hint={`Spent past the billed limit, not billed yet · ≈ ${formatBdt(figures!.overLimitBdt)}`}
          value={formatUsd(figures!.overLimitUsd)}
          valueClassName={DUE}
          loading={busy}
        />
      )}
      <StatCard
        label="Client Credit / Unused Ad Balance (USD)"
        hint={`Billed limit (or Meta cap if lower) minus spent, active accounts · ≈ ${figures ? formatBdt(figures.adCreditBdt) : '—'}`}
        value={figures ? formatUsd(figures.adCreditUsd) : '—'}
        loading={busy}
      />
    </div>
  )
}
