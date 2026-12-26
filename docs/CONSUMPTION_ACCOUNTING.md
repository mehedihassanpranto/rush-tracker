# Consumption accounting

Owner decision, 2026-12-25 ("Method A", drop the `partial` segment). A client
owes what its ad accounts **spent on Meta**, not the credit put on them.
Migrations 000076 (new ledger types) and 000077 (everything else). The
read-only audit that led here is `docs/CONSUMPTION_ACCOUNTING_AUDIT.md`.

## The calculation (one implementation)

Per (client, ad account) bucket, in dollars:

| Figure | Formula |
|---|---|
| assigned | credit assignment + top-ups (LIMIT_APPROVAL) + credit moved in + credit adjustments − assignment reversals − credit moved out |
| consumed | Meta spend (CREDIT_CONSUMPTION) − usage reversals |
| remaining | assigned − consumed (unused ad credit — **never money owed**) |
| billable | consumed + billing adjustments (charge − discount) |
| paid | payments + allocations + advance moved in − advance moved out − refunds |
| due | max(0, billable − paid) |
| advance | max(0, paid − billable) |

Status: NO_ACTIVITY (nothing billed or paid), ADVANCE, PAID, PARTIALLY_PAID,
UNPAID. A client's due and advance are the sums of its buckets — **no netting
between accounts**; moving advance across accounts is an explicit, approved
Advance adjustment. BDT is shown next to due and advance as dollars × the
account's rate (else the client's).

`consumption_effects()` maps every ledger row to its effect on these figures;
`consumption_balances()` → `consumption_client_balances()` /
`consumption_org_totals()` aggregate it. Everything (server, UI, reports)
reads those — nothing recomputes them. Server: `src/server/finance/consumption.service.ts`
(pages past the 1,000-row cap). Shared types: `src/lib/finance/consumption.ts`.

The bucket with `ad_account_id` NULL holds payments not tied to an account
(applied oldest due first by `auto_allocate_client()`; a reversed lump sum is
clawed back from its newest allocations) and client-level billing adjustments.

## The switch

Everything is gated on `organizations.consumption_since`:

- NULL = the old model, exactly as before. The column has **no default** on
  purpose — old code and main's CI create unswitched agencies.
- New agencies are switched on by `createOrganizationFn`.
- An existing agency is switched by `consumption_cutover_apply(org, actor,
  p_dry_run)`: dry-run first (returns the per-account opening figures,
  nothing written), then apply. Opening position = Method A: each account's
  Net figure at the switch. History rows stay; it refuses to run twice
  (`ALREADY_SWITCHED`). Run it only after the code is deployed.

Old row types keep a meaning after the switch: LIMIT_APPROVAL = credit
assigned, PAYMENT = paid, PAYBACK = refund, ADJUSTMENT_DEBIT/CREDIT = billing ±,
REVERSAL negates the row it names (`reverses_entry_id`, unique).

## Where spend comes from

Meta Insights per day (`meta_daily_spend`, refreshed nightly by
`/api/cron/meta-sync` and on demand from the dashboards). `sync_consumption()`
turns each (account, day) into CREDIT_CONSUMPTION rows for whoever held the
account that Dhaka day: a positive change goes to the current holder; a
downward revision is taken back (USAGE_REVERSAL) from the current holder
first, then earlier holders, never below zero. Idempotent (keyed per account,
day and posted amount), row-locked per account.

## Handover (release, transfer, close client)

Before an account changes hands the server reads yesterday's and today's
spend for it and syncs (`syncAccountBeforeHandover` /
`syncAccountsBeforeHandover`), so the old holder is billed up to the moment
it leaves. Then:

- **Release**: the remaining credit is taken back (ASSIGNMENT_REVERSAL). No
  refund choice — unused credit was never billed. Due and advance stay with
  the client.
- **Transfer**: the new holder gets exactly the credit the old one gave back
  in the same transaction (not a fresh Meta snapshot).
- **Fresh assign**: credit = Meta headroom (`meta_spend_cap −
  meta_amount_spent` snapshot). Can be slightly stale; the owner corrects it
  with a credit adjustment.
- **Close client**: nothing settled per account (`close_client` refuses
  unused/over figures for a switched agency); the payback is the advance.

Known limitation: at daily granularity, if Meta can't be read at handover the
day's spend lands later with whoever holds the account then.

## Who can do what

| Action | Who |
|---|---|
| Payment (client submits, agency approves) | as before; optional ad account, chosen by the client and changeable at approval. Beyond that account's due stays as its advance. Payments beyond the total due are accepted as advance. |
| Advance adjustment | agency (Approve payments) posts it directly; a client login with Make payments requests it, the agency approves or rejects (reason required). Same client only, ≤ the source's free advance (pending requests reserve it), idempotency key. |
| Apply unallocated payment | agency (Approve payments), ≤ unallocated. |
| Credit adjustment (assigned only) / Billing adjustment (billable only) and their reversals | **owner (SUPER_ADMIN) only**. A credit removal can't take assigned below consumed (`BELOW_CONSUMED`). |
| Refund (Pay back) | ≤ advance. |
| System rows (assignment credit, spend, transfers) | never reversed by hand (`SYSTEM_ENTRY`). |

## UI

Each page branches on `live` (the agency's switch): before it, the old
figures; after it, on the agency client page, client dashboard, Due page and
both ad account pages (owner's addendum, 2026-12-26):

- **Account Position** headline (replaces Net Credit; `accountPosition()` in
  `src/lib/finance/consumption.ts`): due > 0 → "Owes $X" (red, + taka);
  else advance > 0 → "Prepaid $X — the next $X of usage is already paid"
  (green); else "Settled". From due/advance only, i.e. billable and paid. A
  client total with a due on one account and advance on another shows
  "Owes" with the advance alongside — never netted.
- **Ad Credit Summary**: Credit Assigned · Credit Consumed · Remaining Credit
  (negative = "Overspent $X" in red; overspend is billed, an alert only).
  The agency also sees Credit Assigned reconciled under the figure:
  "Limits approved $X" (LIMIT_APPROVAL + CREDIT_ASSIGNMENT — the old Total
  approved), then any non-zero opening credit at the switch (CUTOVER
  assignments), credit returned on release (ASSIGNMENT_REVERSAL), credit
  adjustments and moves. `assignedBreakdownFor()` splits the same
  `consumption_effects()` rows that feed Credit Assigned (a reversal joins
  its original's part), so the parts always add up; clients don't see it.
- **Financial Summary**, in the owner's row order: Payment Received ·
  Billable Amount · Outstanding Due · Advance Payment (both with taka) ·
  Payment Status. The client's pages word the advance "Applied automatically
  to future usage". Billable Amount's taka = Σ each account's billable × its
  own rate (`billable_bdt`). Payment Received's taka is the record of what
  was actually paid (`receivedBdtFor()`: PAYMENT − PAYBACK and their
  reversals, `credit_bdt − debit_bdt`) — at the rates paid, so it is NOT
  comparable with Billable's taka; compare in USD.
- **Payable to Meta** (agency client page only): the Meta Due total of the
  client's accounts, apart from the client's figures.
- **Breakdown** (`ConsumptionBreakdownTable`): the same rows down the side,
  the client total, then one column per ad account (and "Not tied to an
  account" when it holds money). A released account shows Remaining $0 —
  release returns its unused credit (ASSIGNMENT_REVERSAL) — tagged Released.
- Period cards: "Credit consumed" (Meta spend), "Limit approved" (credit
  added, not billed), "Paid by client" in USD with the taka beside.
- Meta's own figures on the agency client page are "Payable to Meta" (Meta
  Due; agency only, never part of the client's due) and "Spendable on Meta"
  (cap − spent), named apart from Remaining Credit.

Also: per-account due on the accounts list; due/advance/status on the
clients list, dashboard (+ highest due), Client Due Report and the platform
support view; **Transaction history** (type, client, ad account, date filters;
reversal by permission) on the client page's Ledger tab, the agency Ledger
page and the client's Due page. The old code paths go in a follow-up once
production is switched.

## Tests

`src/server/finance/consumption.test.ts` (live, staging): the owner's table,
sequences, idempotency, concurrency, cents, reversals, lump sums, advance
adjustments, owner-only adjustments, credit moves, release/transfer, two-agency
isolation, anon denied, cutover dry-run and apply. e2e:
`e2e/consumption-billing.spec.ts` (its own switched agency).
