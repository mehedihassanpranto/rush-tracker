# Consumption-based accounting — Phase 1 audit (2026-12-25)

Read-only audit for the "consumption-based accounting" prompt. Nothing was
changed. Code references are to branch `consumption-accounting`, which is
`main` + PR #48 + dollar-ledger part 2 (both unmerged when this was written).
The migration dry-run (real client figures) went to the owner directly and is
deliberately not stored in the repo.

## 1. Schema today

| Table | What it holds | Ad account? |
|---|---|---|
| `ad_account_assignments` | account → client; `opening_limit_usd`, `closing_limit_usd`, assigned/released. Assigning writes **no** ledger row. | yes |
| `limit_requests` | every top-up: `approved_amount_usd`, segment snapshot, rates, `bdt_charge`, `amount_paid_bdt`, `due_balance_bdt` | yes |
| `ad_accounts` | `current_limit_usd` (our cap, pushed to Meta as `spend_cap`), `usd_rate`, Meta snapshot `meta_amount_spent` / `meta_spend_cap` / `meta_balance` / `meta_currency` | — |
| `credit_transfers` (000058) | moves `current_limit_usd` between one client's accounts; never touches the ledger | yes |
| `ledger_entries` | the client ledger, insert-only. Types `LIMIT_APPROVAL, PAYMENT, ADJUSTMENT_DEBIT, ADJUSTMENT_CREDIT, REVERSAL, PAYBACK`. `debit_usd`/`credit_usd` authoritative (NOT NULL from 000075), taka as recorded, `reference_type`/`reference_id`. No idempotency key. | **no** (a `LIMIT_APPROVAL` row reaches its account only through `limit_requests`) |
| `payments` | client payments `PENDING/APPROVED/REJECTED/CANCELLED`; `amount_bdt`, `amount_usd`, `usd_rate`, method, reference; proof in `attachments` (`PAYMENT_PROOF`, private `proofs` bucket) | **no** |
| `payment_requests` | the **agency** asking a client to pay (`PR-…`) | no |
| `adjustments` | client-level corrections, `amount_usd` + `usd_rate` | **no** |
| `meta_daily_spend` (000067) | Meta Insights spend per account per day (major units, account timezone). Display-only today. Rows from 2026-09-01. | yes |
| `meta_spend_cursors` / `meta_spend_events` / `meta_spend_exceptions` (000063) | **platform** books: pool-account spend as the change in `amount_spent` between readings; a drop is an exception, never booked negative | yes (out of scope) |

`ad_account_funding_transactions` and `client_funding_payments` (named in the
prompt) do not exist.

## 2. Every place that computes or shows due / outstanding / Net / unused / advance

### Database functions (latest definition)
- `client_financials()` (taka + total approved) — `20260723000046_…:29`
- `client_financials_usd()` (dollar due) — `20260723000072_usd_ledger_part1.sql:645`
- `client_dues_usd()` (per-client dollar dues for lists/reports) — `20260723000075_usd_ledger_part2.sql:185`
- `all_client_dues()` / `total_outstanding_due()` / `top_due_clients()` (taka, legacy) — `20260723000032_…:94 / :59 / :155`
- `submit_payment()` (overpayment cap = due × rate − pending) — `…000075…:98`
- `approve_payment()` (taka → dollars at approval) — `…000072…:232`
- `approve_limit_request()` (charges the top-up as a debit; per-request `due_balance_bdt`) — `…000072…:66`
- `release_ad_account_with_balance()` (settles the unused balance as a credit) — `…000072…:516`
- `close_client()` / pay-back (refund of a credit balance) — `…000074…:126`
- `create_adjustment()` — `…000072…:330`

### Server
- Net Receivable / Net Credit: `src/lib/money/net-due.ts` (`accountAdCreditUsd`, `accountOverLimitUsd`, `netDueFigures`, `sumNetDueFigures`), `src/server/finance/net-due.service.ts:48,131` (incl. private legacy taka÷rate at :17/:117), `src/server/finance/net-due.fns.ts:10–87`
- Dollar due: `src/server/clients/dollar-dues.service.ts:17,43,62`
- Client fns: `src/server/clients/client.fns.ts:25–62`; ledger running balance `src/lib/ledger/running-balance.ts:11`, `src/server/ledger/ledger.fns.ts:47,65,104`
- Dashboard stats: `src/server/dashboard/dashboard.fns.ts:80–265`
- Ad accounts (current client due beside an account): `src/server/ad-accounts/ad-account.fns.ts:54–71`, `assignment.fns.ts:87–227`
- Release preview (unused / over limit): `src/server/ad-accounts/release.service.ts:47–149`
- Close client / pay back: `src/server/clients/close-client.service.ts:23,78`, `client-close.fns.ts:141–145`, `src/lib/money/close-client.ts:32`
- Payments (due summary, max submit): `src/server/payments/payment.fns.ts:75–88`
- Reports: `src/server/reports/report.fns.ts:11,41`
- Platform support view: `src/server/organizations/organization.fns.ts:791–903`
- Types: `src/types/domain.ts:102–109,167,335–350,438–447`

### UI
- Shared: `components/shared/net-due-cards.tsx:31–101` (Net Receivable / Amount Payable / Net Credit / Credit balance), `financial-summary.tsx:18,42`, `owes.tsx:19–57`, `stat-card.tsx:34`
- Agency: `routes/agency/index.tsx:170`, `clients/index.tsx:198,201`, `clients/$clientId.tsx:211,460`, `ad-accounts/index.tsx:254`, `ad-accounts/$accountId.tsx:460–469`, `reports/index.tsx:381–469`, `components/reports/due-breakdown-donut.tsx:26`
- Dialogs: `admin/ad-account/assign-release-dialogs.tsx:151–366`, `admin/client/close-client-dialog.tsx:84–212`, `admin/client/payback-dialog.tsx:238`, `admin/adjustment/create-adjustment-dialog.tsx:90,186`, `admin/payment/request-payment-dialog.tsx:77`
- Client portal: `routes/client/index.tsx:44,80,161`, `client/due/index.tsx:93–261`, `client/payment-requests/index.tsx:114–146`
- Platform: `routes/platform/organizations/$organizationId.data.tsx:119,121`

### Notifications
- `src/server/clients/client-close.fns.ts:67` (close-client notice). No Telegram event carries a due figure.

## 3. How spend comes from Meta today

- **Snapshot** (`refreshMetaSnapshots`, cron `meta-sync`): `amount_spent`, `spend_cap`, `balance` are READ in minor units and normalised by `minorToMajor()` (`src/server/meta/meta.server.ts:46`, `ZERO_DECIMAL_CURRENCIES`); `spend_cap` is WRITTEN in major units.
- **Daily Insights** (`src/server/meta/meta-daily-spend.service.ts`, `refreshDailySpend`): `spend` per account per day in **major** units, account timezone. The nightly cron refreshes last month → today (`spendCacheRange`, `src/lib/dashboard/periods.ts:70`), so Meta's revisions of recent days are picked up. Stored rows begin 2026-09-01; Rush Tracker's first assignment is 2026-08-20.
- **Platform readings** (`record_meta_spend_readings`, `…000063…:756`): change in `amount_spent`; a drop raises a `NEGATIVE_CHANGE` exception and is never booked negative.
- **`amount_spent` is not a lifetime counter.** It goes back to 0 when a spend cap is reset. On several accounts Insights spend since 1 Sep is larger than the current `amount_spent`, and production has `NEGATIVE_CHANGE` exceptions from resets. A "post the difference in `amount_spent`, post a drop as `usage_reversal`" sync would book a cap reset as a refund.
- Refunds: nothing is booked negative today; Insights shows a correction as a lower figure for that day.
- Currencies: every ad account is USD (all are platform pool accounts lent to xRush).
- Hand-over rule already exists: an account counts for a client from the Dhaka day it was assigned up to, not including, the day it was released (`src/lib/dashboard/periods.ts:74`).

## 4. Links to ad accounts

- Assignments, top-ups (`limit_requests`) and credit transfers: per account.
- Ledger rows, payments, adjustments, pay-backs: **per client only**.

## 5. Proposed minimal schema (extend, don't duplicate)

- `ledger_entries` + `ad_account_id uuid null`, `idempotency_key text unique`, `reverses_entry_id uuid unique` (a reversal points at what it reverses; rows are never edited, so no `status` column to flip). New enum values, each in its own migration.
- `payments` + `ad_account_id uuid null` (null = unallocated). It already has received taka, rate and USD.
- New `advance_adjustment_requests` (pending requests reserve their amount; ledger rows only on approval).
- No new spend table: `meta_daily_spend` is the consumption source; the sync posts the change per account per day (key: account + day + figure), so a lower revised day posts a reversal of just that difference.
- One SQL function per level (account → client → agency) as the single source; a thin TS wrapper. Retire `client_financials_usd` due, `client_dues_usd`, `net-due.ts`/`net-due.service.ts`, and the taka functions above.

| Today | New meaning |
|---|---|
| `LIMIT_APPROVAL` | `credit_assignment` (no longer a debit in the due) |
| `PAYMENT` | `payment_received` |
| `ADJUSTMENT_DEBIT` / `ADJUSTMENT_CREDIT` | `billing_adjustment` (+ / −) |
| `PAYBACK` | `payment_refund` |
| `REVERSAL` | reversal of the row it names |
| credit transfer (no ledger row today) | `credit_transfer_out` / `credit_transfer_in` |
| release settlement credit | not needed: unused credit is never billed |

## 6. Where the code contradicts the prompt

1. **Consumption source.** `amount_spent` resets with the spend cap, so diffing it can't be the source and a drop isn't a refund. Daily Insights spend is.
2. **History gap.** Spend rows start 2026-09-01; assignments and top-ups start 2026-08-20. Accounts also held credit bought before Rush Tracker, which no table records.
3. **`status = posted | reversed`** would mean editing rows; the ledger is insert-only. A unique `reverses_entry_id` gives the same "valid" test.
4. **Every adjustment is client-level**, but the prompt allows a null account only for unallocated payments.
5. **Segments.** `prepaid` / `partial` / `postpaid` and the per-request `due_balance_bdt` assume a top-up creates a due. Under consumption it doesn't.
6. **Release with balance (000071) and pay back / close (000073–74)** settle or refund unused credit; under consumption unused credit was never billed, so release becomes an `assignment_reversal` and pay back a `payment_refund` capped at advance.
7. **Remaining credit.** The approved Net formula uses `min(limit, Meta cap) − spent`. The new model uses our assigned credit. They differ wherever our limit and Meta's cap disagree.
8. **Platform billing** of the agency stays on top-ups (000064, out of scope), while clients would be billed on consumption.
