import { dec } from '@/lib/money/money'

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
