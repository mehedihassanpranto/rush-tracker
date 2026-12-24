import { dec } from '@/lib/money/money'
import type { LedgerEntry, LedgerEntryWithBalance } from '@/types/domain'

/**
 * Attach the running DOLLAR balance to ledger entries (spec §35, §66; the
 * ledger is in dollars since 000072 / 000075). Input is newest-first (as
 * returned from the DB); the balance is computed chronologically
 * (oldest-first) with decimal.js, then mapped back onto the original order.
 *
 * The balance after the newest entry equals the client's dollar due — the
 * same figure client_financials_usd() derives in SQL. Each row's own taka
 * stays what was recorded at the time; it never feeds the balance. Pure and
 * DB-free so it is unit-tested directly (see running-balance.test.ts).
 */
export function withRunningBalance(
  entriesDesc: Array<LedgerEntry>,
): Array<LedgerEntryWithBalance> {
  const asc = [...entriesDesc].reverse()
  let balance = dec(0)
  const balances = new Map<string, string>()
  for (const e of asc) {
    balance = balance.plus(dec(String(e.debit_usd))).minus(dec(String(e.credit_usd)))
    balances.set(e.id, balance.toFixed(2))
  }
  return entriesDesc.map((e) => ({
    ...e,
    balance_after_usd: balances.get(e.id) ?? '0.00',
  }))
}
