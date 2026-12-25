import Decimal from 'decimal.js'
import { dec, formatBdt, formatUsd } from '@/lib/money/money'
import type { MoneyInput } from '@/lib/money/money'

/**
 * The client ledger is in DOLLARS (owner, 2026-12-17 / 2026-12-24 —
 * docs/USD_SWITCH.md). Every client money figure is calculated in USD; taka
 * is only ever shown, as dollars × rate:
 *
 *   Due (BDT) = Due (USD) × rate        — usdToBdt(), the one taka formula
 *
 * Dollars are never derived from taka, except once, when a taka payment is
 * recorded (convertForeignPaymentToUsdAtEntry, and approve_payment in SQL) —
 * and that result is stored, never recomputed. currency-guard.test.ts keeps
 * rate division out of everything else.
 */

export { formatBdt, formatUsd }

/** The rate as a string when it can convert (a finite number > 0), else null
 * — a missing or zero rate never falls back to a default. */
export function usableRate(rate: MoneyInput | null | undefined): string | null {
  if (rate == null || rate === '') return null
  let r: Decimal
  try {
    r = dec(rate)
  } catch {
    return null
  }
  return r.isFinite() && r.gt(0) ? r.toString() : null
}

/**
 * Taka for a dollar amount: usd × rate, unrounded — round only when shown
 * (formatBdt). null when the rate can't convert. Taka for a total is the
 * total's dollars × rate, never a sum of per-row taka.
 */
export function usdToBdt(usd: MoneyInput, rate: MoneyInput | null | undefined): string | null {
  const r = usableRate(rate)
  if (r == null) return null
  return dec(usd).times(r).toString()
}

/**
 * ENTRY-TIME ONLY. Dollars credited for a taka payment at the rate it's
 * approved at — round(bdt ÷ rate, 2), the same as approve_payment in SQL.
 * Call this only where a taka payment is being recorded (the approval
 * preview); the database stores the result and nothing recomputes it from
 * the stored taka. null when the rate can't convert.
 */
export function convertForeignPaymentToUsdAtEntry(
  bdt: MoneyInput,
  rate: MoneyInput | null | undefined,
): string | null {
  const r = usableRate(rate)
  if (r == null) return null
  return dec(bdt).div(r).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2)
}

/** Σ dollar amounts, to the cent (each input is already cents). */
export function sumUsd(values: Iterable<MoneyInput>): string {
  let total = dec(0)
  for (const v of values) total = total.plus(dec(v))
  return total.toFixed(2)
}

/**
 * Taka for several clients' dollar dues, each at its own client rate (an
 * agency-wide total): Σ (dollars × rate), unrounded. Clients without a usable
 * rate are left out and counted in `missingRate`, so a total that skipped
 * someone can say so.
 */
export function bdtAtClientRates(rows: Iterable<{ usd: MoneyInput; rate: MoneyInput | null | undefined }>): {
  bdt: string
  missingRate: number
} {
  let bdt = dec(0)
  let missingRate = 0
  for (const row of rows) {
    const taka = usdToBdt(row.usd, row.rate)
    if (taka == null) {
      if (!dec(row.usd).isZero()) missingRate++
      continue
    }
    bdt = bdt.plus(taka)
  }
  return { bdt: bdt.toString(), missingRate }
}

/** A rate as taka per dollar, no trailing zeros: "৳134", "৳130.3412". */
export function formatRate(rate: MoneyInput): string {
  return `৳${dec(rate).toString()}`
}

/** "Rate: 1 USD = ৳134" — the basis shown next to taka figures. */
export function rateNote(rate: MoneyInput | null | undefined): string {
  const r = usableRate(rate)
  return r == null ? 'BDT rate unavailable' : `Rate: 1 USD = ${formatRate(r)}`
}

/** formatBdt(usd × rate), or null when the rate can't convert. */
export function formatBdtOf(usd: MoneyInput, rate: MoneyInput | null | undefined): string | null {
  const taka = usdToBdt(usd, rate)
  return taka == null ? null : formatBdt(taka)
}
