import { dec, formatCurrencyAmount } from '@/lib/money/money'
import { META_DUE_ALERT_STEP } from '@/lib/meta/thresholds'

/**
 * Meta Due alerts (2026-11-29, migration 000070): Telegram is told each time
 * an account's Meta Due reaches a new $50 step — $50, $100, $150 … The step
 * last alerted is kept on the account (`meta_due_alerted_step`), so each step
 * alerts once; when Meta charges the bill and the due drops, the step drops
 * with it and the next climb alerts again.
 */

/**
 * Which step the due has reached: 0 under $50, 1 from $50, 2 from $100 …
 * USD only (no FX in this integration) — 0 for any other currency, a missing
 * figure, or a credit.
 */
export function metaDueStep(
  metaDue: string | number | null | undefined,
  currency: string | null | undefined,
): number {
  if (currency !== 'USD' || metaDue == null || metaDue === '') return 0
  let due
  try {
    due = dec(metaDue)
  } catch {
    return 0
  }
  if (!due.isFinite() || due.lt(META_DUE_ALERT_STEP)) return 0
  return due.div(META_DUE_ALERT_STEP).floor().toNumber()
}

/** What a step change means: alert on a climb, quietly re-arm on a drop. */
export function metaDueStepChange(previous: number, next: number): 'raised' | 'lowered' | null {
  if (next > previous) return 'raised'
  if (next < previous) return 'lowered'
  return null
}

/** The Telegram line. A jump over several steps names the highest one. */
export function metaDueAlertText(a: {
  accountCode: string
  name: string
  step: number
  metaDue: string
}): string {
  const reached = formatCurrencyAmount(String(a.step * META_DUE_ALERT_STEP), 'USD')
  const now = formatCurrencyAmount(a.metaDue, 'USD')
  return `🔴 Meta Due on ad account ${a.accountCode} "${a.name}" reached ${reached} — ${now} is now owed to Meta.`
}
