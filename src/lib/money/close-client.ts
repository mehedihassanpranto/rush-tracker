import { dec } from '@/lib/money/money'

/**
 * Closing a client (owner, 2026-12-22; migration 000074), in dollars — the
 * client's ledger is in dollars since 000072:
 *
 *   balance after = dollar due now − unused balance credited back
 *                   + spend past the billed limit (when the admin charges it)
 *
 * Below zero, the agency owes the client that much (the payback); above zero,
 * the client still owes it. Same figures as Net Receivable (net-due.ts), but
 * here they're settled into the ledger instead of only displayed.
 */
export interface CloseAccountFigures {
  unusedUsd: string
  overUsd: string
}

export interface CloseClientSummary {
  dueUsd: string
  creditedUsd: string
  overUsd: string
  chargedUsd: string
  /** Dollar due once the close is posted, before any payback. */
  balanceUsd: string
  /** What the agency owes the client after the close (≥ 0). */
  paybackUsd: string
  /** What the client still owes after the close (≥ 0). */
  owedByClientUsd: string
}

export function closeClientSummary(input: {
  dueUsd: string
  accounts: Array<CloseAccountFigures>
  chargeOver: boolean
}): CloseClientSummary {
  const credited = input.accounts.reduce((s, a) => s.plus(dec(a.unusedUsd)), dec(0))
  const over = input.accounts.reduce((s, a) => s.plus(dec(a.overUsd)), dec(0))
  const charged = input.chargeOver ? over : dec(0)
  const balance = dec(input.dueUsd).minus(credited).plus(charged)
  return {
    dueUsd: dec(input.dueUsd).toFixed(2),
    creditedUsd: credited.toFixed(2),
    overUsd: over.toFixed(2),
    chargedUsd: charged.toFixed(2),
    balanceUsd: balance.toFixed(2),
    paybackUsd: balance.lt(0) ? balance.neg().toFixed(2) : '0.00',
    owedByClientUsd: balance.gt(0) ? balance.toFixed(2) : '0.00',
  }
}

/** Taka for a dollar amount at a rate, to the paisa (what a payback hands over). */
export function usdToBdt(usd: string, rate: string): string {
  return dec(usd).times(dec(rate)).toDecimalPlaces(2).toFixed(2)
}
