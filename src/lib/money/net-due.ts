import { dec } from '@/lib/money/money'

/**
 * Net Receivable (agency/platform) / Amount Payable (client):
 *
 *   net = gross outstanding due + spent over limit − unused ad balance
 *
 * Measured against the limit the client was BILLED for (current_limit_usd),
 * not Meta's spend cap alone (owner decision, 2026-12-16 — a cap raised
 * directly in Meta was being counted as the client's money):
 *  - unused ad balance ("ad credit") = Σ max(0, min(limit, spend_cap) − spent)
 *    — what the client paid for and can still spend. Same ceiling as Move
 *    credit's "Can move now" (credit-transfer.service.ts).
 *  - spent over limit = Σ max(0, spent − limit) — spend past the billed limit
 *    (a cap raised in Meta, or no cap), which no top-up has charged yet.
 * Both over the client's ACTIVE USD ad accounts. Display only: the ledger's
 * due (client_financials) stays the only figure anything financial is based
 * on; nothing here is stored.
 */

export interface AccountNetInput {
  currency: string | null
  spend_cap: string | number | null
  amount_spent: string | number | null
  /** current_limit_usd — what the client has been billed for. */
  limit_usd: string | number
}

/** One account's unused, billed balance in USD, or null when it can't count:
 * not USD (no FX), no spend cap, or no Meta figures. Never negative. */
export function accountAdCreditUsd(a: AccountNetInput): string | null {
  if (a.currency !== 'USD' || a.spend_cap == null) return null
  const cap = dec(String(a.spend_cap))
  const limit = dec(String(a.limit_usd))
  const ceiling = cap.lt(limit) ? cap : limit
  const remaining = ceiling.minus(dec(String(a.amount_spent ?? 0)))
  return remaining.gt(0) ? remaining.toFixed(2) : '0.00'
}

/** One account's spend past its billed limit in USD (null under the same
 * conditions as accountAdCreditUsd). Never negative. */
export function accountOverLimitUsd(a: AccountNetInput): string | null {
  if (a.currency !== 'USD' || a.spend_cap == null) return null
  const over = dec(String(a.amount_spent ?? 0)).minus(dec(String(a.limit_usd)))
  return over.gt(0) ? over.toFixed(2) : '0.00'
}

export interface NetDueFigures {
  /** Ledger due (client_financials.current_due), BDT. */
  grossDueBdt: string
  /** grossDueBdt converted at each client's USD rate. */
  grossDueUsd: string
  /** Unused ad account balance, USD. */
  adCreditUsd: string
  /** adCreditUsd converted at each account's effective rate (adAccountUsdRate). */
  adCreditBdt: string
  /** Spend past the billed limit, USD — not billed yet. */
  overLimitUsd: string
  /** overLimitUsd at each account's effective rate. */
  overLimitBdt: string
  /** gross + over limit − credit; negative = the client holds more ad credit
   * than it owes. */
  netUsd: string
  netBdt: string
  /** Active linked accounts whose Meta figures couldn't be read — the credit
   * may be understated when > 0. */
  unreadAccounts: number
}

export function netDueFigures(input: {
  grossDueBdt: string
  grossDueUsd: string
  adCreditUsd: string
  adCreditBdt: string
  overLimitUsd?: string
  overLimitBdt?: string
  unreadAccounts?: number
}): NetDueFigures {
  const overUsd = dec(input.overLimitUsd ?? '0')
  const overBdt = dec(input.overLimitBdt ?? '0')
  return {
    grossDueBdt: dec(input.grossDueBdt).toFixed(2),
    grossDueUsd: dec(input.grossDueUsd).toFixed(2),
    adCreditUsd: dec(input.adCreditUsd).toFixed(2),
    adCreditBdt: dec(input.adCreditBdt).toFixed(2),
    overLimitUsd: overUsd.toFixed(2),
    overLimitBdt: overBdt.toFixed(2),
    netUsd: dec(input.grossDueUsd).plus(overUsd).minus(dec(input.adCreditUsd)).toFixed(2),
    netBdt: dec(input.grossDueBdt).plus(overBdt).minus(dec(input.adCreditBdt)).toFixed(2),
    unreadAccounts: input.unreadAccounts ?? 0,
  }
}

/** Sums several clients' figures (agency-wide totals). */
export function sumNetDueFigures(all: Array<NetDueFigures>): NetDueFigures {
  const total = (k: keyof Omit<NetDueFigures, 'unreadAccounts'>) =>
    all.reduce((s, f) => s.plus(dec(f[k])), dec(0)).toFixed(2)
  return netDueFigures({
    grossDueBdt: total('grossDueBdt'),
    grossDueUsd: total('grossDueUsd'),
    adCreditUsd: total('adCreditUsd'),
    adCreditBdt: total('adCreditBdt'),
    overLimitUsd: total('overLimitUsd'),
    overLimitBdt: total('overLimitBdt'),
    unreadAccounts: all.reduce((s, f) => s + f.unreadAccounts, 0),
  })
}

/**
 * Client portal framing (owner decision, 2026-10-05): "Amount Payable" never
 * goes below 0 — a surplus is shown separately as a credit balance.
 */
export function clientPayableView(net: string): { payable: string; creditBalance: string | null } {
  const n = dec(net)
  return n.lt(0)
    ? { payable: '0.00', creditBalance: n.neg().toFixed(2) }
    : { payable: n.toFixed(2), creditBalance: null }
}

/**
 * Agency/platform framing (owner decision, 2026-10-05): the real figure, but a
 * negative one is labelled "Net Credit" with a positive amount instead of a
 * minus sign under "Net Receivable".
 */
export function receivableView(net: string): { kind: 'receivable' | 'credit'; amount: string } {
  const n = dec(net)
  return n.lt(0)
    ? { kind: 'credit', amount: n.neg().toFixed(2) }
    : { kind: 'receivable', amount: n.toFixed(2) }
}
