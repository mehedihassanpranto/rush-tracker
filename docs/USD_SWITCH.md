# Dollar ledger, part 2 — the USD switch (2026-12-24)

Part 1 (migration 000072, cutover applied on production 2026-12-22) gave every
ledger row its dollar value. Part 2 makes the screens, reports, exports and
messages read those dollars. This file records the rules, the owner's decisions
and the audit the switch was planned from. It is not a changelog — see
`CHANGELOG.md` for what shipped.

## Rules (owner, 2026-12-24)

1. Every client money calculation is done in USD.
2. BDT is never the base of a calculation.
3. Never derive dollars as `taka ÷ rate`.
4. `Due (BDT) = Due (USD) × rate` is the only taka formula.
5. The stored USD amount is the truth; taka is display only.

The one permitted taka → dollar conversion is when a taka payment is
**recorded** (`approve_payment`, the prepayment inside `approve_limit_request`):
it converts once, stores taka + rate + dollars, and the dollars are never
recomputed. In TypeScript the only helper allowed to divide by a rate is
`convertForeignPaymentToUsdAtEntry()` (`src/lib/money/currency.ts`), used for the
"dollars credited" preview while an admin approves a payment.
`currency-guard.test.ts` fails the build on any other rate division under
`src/` outside the Net Credit and Platform finance code listed below.

## Decisions (owner, 2026-12-24)

- **A. Rate.** Taka shown for a client = that client's dollars × the client's
  own rate (`clients.usd_rate`). There is no agency-level rate. An agency-wide
  taka total = Σ over clients of (dollars × that client's rate), rounded once
  at display. A client with no usable rate (missing, zero) shows dollars only
  and "BDT rate unavailable" — never a default.
- **B. Taka payments** convert once, when approved, at the admin's rate
  (pre-filled with the client's rate). Until then a pending payment has no
  dollar value.
- **C. Non-USD ad accounts.** None exist; Meta figures never feed the ledger.
- **D. History.** Already converted (FIFO at each top-up's billed rate,
  2026-12-22). No new backfill. Migration 000075 makes the dollar columns NOT
  NULL and drops the `usd_cutover_*` functions so they can't run again.
- **E.** Reads stay in guarded server functions scoped by `organization_id`
  (CLAUDE.md architecture); the browser Supabase client stays auth-only.
- **F. Pending taka payments** are shown separately ("awaiting approval"),
  never subtracted from the dollar due.
- **G. Adjustments and payment requests** are entered in dollars, with the
  taka shown as dollars × rate.
- **H.** The taka figure for a client moves on switch day by design: it's now
  dollars × today's rate, not the sum of taka billed at past rates.

## Audit (main @ e8e9873, before the switch)

| Where | What it did | Rule | Change |
|---|---|---|---|
| `src/server/exchange-rates/rate.service.ts` `bdtToUsd()` | taka ÷ rate, "authoritative due is BDT" | 3, 5 | Removed; Net Credit keeps a renamed copy (deferred) |
| SQL `client_financials` / `all_client_dues` / `total_outstanding_due` / `top_due_clients` | Σ `debit_bdt − credit_bdt` | 2 | Kept for old code during deploy; app reads `client_financials_usd` / `client_dues_usd` (000075) |
| `src/server/ledger/ledger.fns.ts` `fetchClientFinancials` | taka due ÷ rate | 1, 3, 5 | Dollar due + client rate |
| `src/server/clients/client.fns.ts` client list | taka due ÷ rate | 3, 5 | Dollar due + client rate |
| `src/server/dashboard/dashboard.fns.ts` agency + client stats, top due | taka sums, ÷ rate | 2, 3, 4 | Dollar dues; taka = Σ per client |
| `src/server/payments/payment.fns.ts` `getMyDueFn` | taka due − pending taka | 2 | Dollar due; pending shown apart |
| `src/server/reports/report.fns.ts` Client Due report + CSV | taka billed/paid/due | 2 | Dollar columns + taka at the client's rate |
| `src/server/organizations/organization.fns.ts` platform support view | taka due | 2 | Dollar due |
| `src/server/ad-accounts/{ad-account,assignment}.fns.ts` holder's due | taka due | 2 | Dollar due |
| `src/lib/ledger/running-balance.ts`, `ledger-table.tsx` | taka running balance | 2 | Dollar running balance; row taka kept as recorded |
| `financial-summary.tsx`, client/agency dashboards, client list/detail, ad-account pages | "Current due (BDT)" + "(USD, approx.)" | 3, 5 | **Owes (USD)** + **Owes (BDT)** + "Rate: 1 USD = ৳X" |
| `src/server/adjustments/adjustment.fns.ts` → `create_adjustment` | admin types taka; dollars = taka ÷ rate | 2, 3 | Admin types dollars (`p_amount_usd`) |
| `request-payment-dialog.tsx`, `payment_requests` | request in taka | 2 | Request in dollars (`requested_amount_usd`, 000075) |
| SQL `submit_payment` overpayment guard *(found after the first audit)* | capped a payment at the taka due − pending taka | 2 | Cap = round(dollar due × client rate, 2) − pending taka (000075) |
| `pay-dialog.tsx`, client Due page | "Outstanding" = taka due | 2 | Owes (USD) / Owes (BDT); "You can still pay" = the same cap as `submit_payment` |
| `src/routes/agency/payments/$paymentId.tsx` approval | amount editable for prepaid only | — | Amount and rate editable for every segment; rate pre-filled from the client's own rate (owner, 2026-12-24) |

Not violations: limit-request costs (USD × rate), the release preview
(USD × rate), per-day "approved / collected" (recorded taka facts — the agency's
`agency_daily_totals` and the client's period figures in
`src/server/dashboard/client-period.service.ts`), and each ledger row's own taka
(what was billed or received at the time), which the ledger tables show as
"Taka recorded".

Kept for backward compatibility, to drop later: `create_adjustment`'s taka-only
path (`p_amount` without `p_amount_usd`, dollars = taka ÷ rate). No code calls
it after this switch; it stays so the old build keeps working during a deploy.

## Deferred to the Net Credit task (out of scope here)

Net Credit / Net Receivable / Amount Payable logic is unchanged by this switch:

- `src/server/finance/net-due.service.ts:17,117` — gross due in dollars is
  `legacyBdtToUsdForNetCredit(taka due, client rate)`; `:131-137`
  `organizationClientDues()` reads the taka dues (`all_client_dues`).
- `src/server/finance/net-due.fns.ts:25-32` — feeds it the taka due
  (`client_financials.current_due`).
- `src/lib/money/net-due.ts:89` `netDueFigures()` — `netBdt` adds taka from rows
  at mixed rates.
- `src/components/shared/net-due-cards.tsx:71,104-128` — "USD (approx.)" and
  "≈ ৳" hints.
- The Net columns that sit next to Owes (USD/BDT): client list
  (`src/routes/agency/clients/index.tsx`), Client Due report
  (`src/routes/agency/reports/index.tsx:371-480`), platform support view
  (`src/routes/platform/organizations/$organizationId.data.tsx:124-130`).

Until then the Net Credit cards' "Outstanding" can differ from Owes (USD) on
the same page by a few dollars for a client whose history was billed at more
than one rate: one is taka ÷ today's rate, the other the ledger's dollars.

## Out of scope

Platform Finance & Accounts (`usd_purchases`, `usd_sales`, `usd_outflows`, stock,
journal, Meta prepaid lots) records real taka paid and dollars received; no
client due reads it (verified: none of the due or ledger-writing functions touch
those tables). Agency ↔ platform billing (`agency_charges`, `/agency/finance`)
and subscription fees are also unchanged.
