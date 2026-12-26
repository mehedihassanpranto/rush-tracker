import { dec, formatUsd } from '@/lib/money/money'

/**
 * Consumption-based accounting (owner, 2026-12-25): a client owes what their
 * ad accounts SPENT, not the credit put on them. The figures are computed once,
 * in SQL (`consumption_balances()`, migration 000077); this file holds only
 * the shapes the server returns and display helpers — never a second
 * calculation.
 */

export type ConsumptionStatus = 'NO_ACTIVITY' | 'ADVANCE' | 'PAID' | 'PARTIALLY_PAID' | 'UNPAID'

export const CONSUMPTION_STATUS_LABEL: Record<ConsumptionStatus, string> = {
  NO_ACTIVITY: 'No activity',
  ADVANCE: 'Advance',
  PAID: 'Paid',
  PARTIALLY_PAID: 'Partially paid',
  UNPAID: 'Unpaid',
}

/** One (client, ad account) bucket. `ad_account_id` null = the client's
 * unallocated money and client-level billing adjustments. Money as strings
 * with 2 decimals. */
export interface ConsumptionBucket {
  client_id: string
  ad_account_id: string | null
  account_code: string | null
  account_name: string | null
  /** The client holds the account right now. */
  active: boolean
  assigned_usd: string
  consumed_usd: string
  remaining_usd: string
  billable_usd: string
  paid_usd: string
  due_usd: string
  advance_usd: string
  status: ConsumptionStatus
  usd_rate: string | null
  due_bdt: string | null
  advance_bdt: string | null
  /** Billable × the account's rate (null when no rate is known). */
  billable_bdt: string | null
  /** Spend ran past the credit on the account (Meta overshot the cap). */
  needs_review: boolean
}

export interface ConsumptionClient {
  client_id: string
  assigned_usd: string
  consumed_usd: string
  remaining_usd: string
  billable_usd: string
  paid_usd: string
  due_usd: string
  advance_usd: string
  /** Part of the advance not tied to any ad account yet. */
  unallocated_usd: string
  due_bdt: string | null
  advance_bdt: string | null
  status: ConsumptionStatus
  review_accounts: number
  /** Client page only: Σ each account's billable × its own rate. */
  billable_bdt?: string | null
  /** Client page only: the taka actually received (payments less refunds,
   * at the rates they were paid at) — a record, not USD × today's rate. */
  received_bdt?: string
}

export interface ConsumptionTotals {
  assigned_usd: string
  consumed_usd: string
  remaining_usd: string
  billable_usd: string
  paid_usd: string
  due_usd: string
  advance_usd: string
  due_bdt: string
  advance_bdt: string
  clients_owing: number
  review_accounts: number
}

/** What a client with no ledger rows at all shows. */
export function emptyConsumptionClient(clientId: string): ConsumptionClient {
  return {
    client_id: clientId,
    assigned_usd: '0.00',
    consumed_usd: '0.00',
    remaining_usd: '0.00',
    billable_usd: '0.00',
    paid_usd: '0.00',
    due_usd: '0.00',
    advance_usd: '0.00',
    unallocated_usd: '0.00',
    due_bdt: '0.00',
    advance_bdt: '0.00',
    status: 'NO_ACTIVITY',
    review_accounts: 0,
  }
}

/**
 * Account Position — the one-line answer the client page leads with (owner's
 * addendum, 2026-12-26; replaces Net Credit). Read straight off the server's
 * due and advance (which come from billable and paid only, never assigned
 * credit):
 *
 *  - due > 0      → OWES that due (red). At client level a due on one account
 *                   and an advance on another are NOT netted — advance moves
 *                   between accounts only by an approved Advance adjustment —
 *                   so the advance rides along as `alsoAdvanceUsd`.
 *  - advance > 0  → PREPAID: the next $X of usage is already paid (green).
 *  - otherwise    → SETTLED.
 */
export type PositionKind = 'OWES' | 'PREPAID' | 'SETTLED'

export interface AccountPosition {
  kind: PositionKind
  /** The due (OWES) or the advance (PREPAID); '0.00' when SETTLED. */
  usd: string
  bdt: string | null
  /** OWES only: advance held on other accounts at the same time. */
  alsoAdvanceUsd: string | null
  alsoAdvanceBdt: string | null
}

export function accountPosition(
  f: Pick<ConsumptionBucket, 'due_usd' | 'advance_usd' | 'due_bdt' | 'advance_bdt'>,
): AccountPosition {
  const due = dec(f.due_usd ?? 0)
  const advance = dec(f.advance_usd ?? 0)
  if (due.gt(0)) {
    return {
      kind: 'OWES',
      usd: due.toFixed(2),
      bdt: f.due_bdt,
      alsoAdvanceUsd: advance.gt(0) ? advance.toFixed(2) : null,
      alsoAdvanceBdt: advance.gt(0) ? f.advance_bdt : null,
    }
  }
  if (advance.gt(0)) {
    return { kind: 'PREPAID', usd: advance.toFixed(2), bdt: f.advance_bdt, alsoAdvanceUsd: null, alsoAdvanceBdt: null }
  }
  return { kind: 'SETTLED', usd: '0.00', bdt: null, alsoAdvanceUsd: null, alsoAdvanceBdt: null }
}

/** Remaining credit as shown: a negative remaining is "Overspent $X" (spend
 * ran past the credit — billed as used, an alert only). */
export function remainingCreditDisplay(remainingUsd: string): { overspent: boolean; usd: string } {
  const r = dec(remainingUsd ?? 0)
  return r.lt(0) ? { overspent: true, usd: r.abs().toFixed(2) } : { overspent: false, usd: r.toFixed(2) }
}

/** Before/after of moving `amount` of advance from one account to another —
 * the confirmation preview only; the database re-checks every cap. */
export function advanceMovePreview(
  source: Pick<ConsumptionBucket, 'advance_usd' | 'due_usd'>,
  target: Pick<ConsumptionBucket, 'advance_usd' | 'due_usd'>,
  amount: string,
): {
  sourceAdvanceAfter: string
  targetDueAfter: string
  valid: boolean
} {
  const a = /^\d+(\.\d{1,2})?$/.test(amount.trim()) ? dec(amount.trim()) : dec(0)
  const srcAfter = dec(source.advance_usd).minus(a)
  const dstAfter = dec(target.due_usd).minus(a)
  return {
    sourceAdvanceAfter: srcAfter.toFixed(2),
    targetDueAfter: dstAfter.toFixed(2),
    valid: a.gt(0) && srcAfter.gte(0) && dstAfter.gte(0),
  }
}

/** Ledger entry types as people should read them. */
export const LEDGER_TYPE_LABEL: Record<string, string> = {
  LIMIT_APPROVAL: 'Credit assigned (top-up)',
  CREDIT_ASSIGNMENT: 'Credit assigned',
  ASSIGNMENT_REVERSAL: 'Credit returned',
  CREDIT_TRANSFER_OUT: 'Credit moved out',
  CREDIT_TRANSFER_IN: 'Credit moved in',
  CREDIT_ADJUSTMENT: 'Credit adjustment',
  CREDIT_CONSUMPTION: 'Spend',
  USAGE_REVERSAL: 'Spend corrected',
  PAYMENT: 'Payment received',
  PAYBACK: 'Refund',
  PAYMENT_ALLOCATION: 'Payment applied',
  ADVANCE_ADJUSTMENT_OUT: 'Advance moved out',
  ADVANCE_ADJUSTMENT_IN: 'Advance moved in',
  ADJUSTMENT_DEBIT: 'Billing adjustment (charge)',
  ADJUSTMENT_CREDIT: 'Billing adjustment (discount)',
  REVERSAL: 'Reversal',
}

/** Types that change credit only — shown in the credit column, never money. */
export const CREDIT_ONLY_TYPES = new Set([
  'LIMIT_APPROVAL',
  'CREDIT_ASSIGNMENT',
  'ASSIGNMENT_REVERSAL',
  'CREDIT_TRANSFER_OUT',
  'CREDIT_TRANSFER_IN',
  'CREDIT_ADJUSTMENT',
])

/** One ledger row in the transaction history (listTransactions()). */
export interface TransactionRow {
  id: string
  transaction_number: string
  created_at: string
  type: string
  client_id: string
  client_code: string | null
  client_name: string | null
  ad_account_id: string | null
  account_code: string | null
  /** Always positive; `type` says which way it goes. */
  amount_usd: string
  /** The document behind it (PAY-…, LR-…, ADV-…, a spend day, the reversed row). */
  reference: string | null
  description: string | null
  created_by_name: string | null
  /** A later row reverses this one. */
  reversed: boolean
}

// ---------------------------------------------------------------------------
// Credit Assigned, reconciled with the limits approved
// ---------------------------------------------------------------------------

/**
 * Where a client's Credit Assigned came from. Every ledger effect that moves
 * `assigned` (consumption_effects) lands in exactly one part, so the parts
 * always add up to Credit Assigned:
 *
 *  - limits_approved_usd     approved limit requests and assignments
 *                            (LIMIT_APPROVAL, CREDIT_ASSIGNMENT) — the old
 *                            "Total approved"
 *  - opening_usd             credit the switch-over found on an account with
 *                            no approval behind it (CREDIT_ASSIGNMENT, CUTOVER)
 *  - released_usd            unused credit returned when an account was
 *                            released (ASSIGNMENT_REVERSAL), ≤ 0
 *  - credit_adjustments_usd  the owner's credit adjustments
 *  - moved_usd               credit moved between the client's own accounts —
 *                            0 for the client as a whole
 *  - other_usd               anything else (should stay 0)
 *
 * A reversal belongs to the part of the entry it reverses.
 */
export interface AssignedBreakdown {
  assigned_usd: string
  limits_approved_usd: string
  opening_usd: string
  released_usd: string
  credit_adjustments_usd: string
  moved_usd: string
  other_usd: string
}

export type AssignedPart =
  | 'limits_approved_usd'
  | 'opening_usd'
  | 'released_usd'
  | 'credit_adjustments_usd'
  | 'moved_usd'
  | 'other_usd'

/** The part one ledger entry's assigned effect belongs to. */
export function assignedPartOf(entryType: string, referenceType: string | null): AssignedPart {
  switch (entryType) {
    case 'LIMIT_APPROVAL':
      return 'limits_approved_usd'
    case 'CREDIT_ASSIGNMENT':
      return referenceType === 'CUTOVER' ? 'opening_usd' : 'limits_approved_usd'
    case 'ASSIGNMENT_REVERSAL':
      return 'released_usd'
    case 'CREDIT_ADJUSTMENT':
      return 'credit_adjustments_usd'
    case 'CREDIT_TRANSFER_IN':
    case 'CREDIT_TRANSFER_OUT':
      return 'moved_usd'
    default:
      return 'other_usd'
  }
}

export function assignedBreakdown(
  effects: Array<{ part: AssignedPart; assigned: string | number }>,
): AssignedBreakdown {
  const sums: Record<AssignedPart, ReturnType<typeof dec>> = {
    limits_approved_usd: dec(0),
    opening_usd: dec(0),
    released_usd: dec(0),
    credit_adjustments_usd: dec(0),
    moved_usd: dec(0),
    other_usd: dec(0),
  }
  let total = dec(0)
  for (const e of effects) {
    const v = dec(String(e.assigned))
    sums[e.part] = sums[e.part].plus(v)
    total = total.plus(v)
  }
  return {
    assigned_usd: total.toFixed(2),
    limits_approved_usd: sums.limits_approved_usd.toFixed(2),
    opening_usd: sums.opening_usd.toFixed(2),
    released_usd: sums.released_usd.toFixed(2),
    credit_adjustments_usd: sums.credit_adjustments_usd.toFixed(2),
    moved_usd: sums.moved_usd.toFixed(2),
    other_usd: sums.other_usd.toFixed(2),
  }
}

/** The Credit Assigned hint: "Limits approved $X", then only the parts that
 * aren't zero, signed — e.g. "Limits approved $410.00 · −$20.76 returned on
 * release". */
export function assignedBreakdownText(b: AssignedBreakdown): string {
  const out = [`Limits approved ${formatUsd(b.limits_approved_usd)}`]
  const parts: Array<[string, string]> = [
    ['opening credit at the switch', b.opening_usd],
    ['returned on release', b.released_usd],
    ['credit adjustments', b.credit_adjustments_usd],
    ['moved', b.moved_usd],
    ['other', b.other_usd],
  ]
  for (const [label, v] of parts) {
    const d = dec(v)
    if (d.isZero()) continue
    out.push(`${d.isNegative() ? '−' : '+'}${formatUsd(d.abs().toFixed(2))} ${label}`)
  }
  return out.join(' · ')
}

/** USD × rate in taka, to the paisa (same rounding as the SQL's due_bdt);
 * null when there is no rate. */
export function bdtOf(usd: string, rate: string | number | null | undefined): string | null {
  if (rate == null) return null
  return dec(usd).times(dec(String(rate))).toFixed(2)
}

/** A client's billable in taka: each account's billable × its own rate,
 * summed — null if an account with billing has no rate. */
export function billableBdtOf(buckets: Array<Pick<ConsumptionBucket, 'billable_usd' | 'billable_bdt'>>): string | null {
  let total = dec(0)
  for (const b of buckets) {
    if (dec(b.billable_usd).isZero()) continue
    if (b.billable_bdt == null) return null
    total = total.plus(dec(b.billable_bdt))
  }
  return total.toFixed(2)
}

/** Taka received from ledger rows: payments in, refunds out, and reversals
 * of either (a reversal mirrors its original, so credit − debit nets it). */
export function receivedBdtOf(rows: Array<{ credit_bdt: string | number | null; debit_bdt: string | number | null }>): string {
  let total = dec(0)
  for (const r of rows) total = total.plus(dec(String(r.credit_bdt ?? 0))).minus(dec(String(r.debit_bdt ?? 0)))
  return total.toFixed(2)
}
