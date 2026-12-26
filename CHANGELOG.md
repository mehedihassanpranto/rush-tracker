# Changelog

Daily log of what changed in Rush Tracker. One dated section per day of
work; newest at the top. Written by whoever (or whichever agent) makes the
changes — see the "Changelog convention" note in `CLAUDE.md`.

---

## 2026-12-27

**Dev server: "431 Request Header Fields Too Large"** (found and verified
2026-12-16, shipped today). Every page on `npm run dev` failed with Vite's
431 warning. Browsers share one cookie jar for `localhost` across ports, and
Chrome held ~18.8 KB of it — mostly Supabase sessions and PKCE verifiers from
other local projects — over Node's 16 KB header limit. `npm run dev` now
starts Vite with `--max-http-header-size=65536` (cross-platform: `node …
vite.js`, not `NODE_OPTIONS`). Verified: an 18.5 KB cookie gets 431 without
the flag and 200 with it. Dev only — production is untouched; e2e and CI
start Vite directly in a clean browser, so they never hit this.

## 2026-12-26

**Consumption billing switched on in production** for xRush Agency and
Arrow Solutions (owner's OK on the dry-run figures), after PR #51 went live.
- `/api/cron/meta-sync` was run once first so Meta's running totals and
  today's daily spend were read seconds apart — the opening figure subtracts
  today's spend and the first sync posts it, so a stale daily-spend fetch
  would bill part of today twice. A fresh dry run matched the approved one
  to the cent except one client's $0.35 (that very effect).
- `consumption_cutover_apply(org, null, false)` per agency:
  `consumption_since` = 2026-12-26. Every existing ledger row, payment,
  client, account and assignment checked unchanged (row fingerprint); only
  opening entries and payment allocations were added. xRush Digital (no
  clients) stays unswitched. The function refuses to run twice.

**Edit any payment — pending, approved, rejected, cancelled** (owner's
request; migration 000080 `edit_payment`). An Edit button on every row of
every Payments tab and on the payment page.
- Pending: amount, Send to, reference, note — anyone who can approve
  payments; the USD rate is still chosen at approval.
- Approved / rejected / cancelled: the agency's **Super Admin only**, with a
  reason (owner's choice). An approved payment's amount or rate change
  **corrects the ledger** (owner's choice): its credit is reversed
  (`reverse_financial_transaction`, so it shows in Adjustments) and the
  corrected credit posted; nothing on the ledger is rewritten. A second
  correction reverses the corrected entry. The dialog previews the new
  dollars and the difference; the client is notified (`PAYMENT_CORRECTED`).
  On consumption billing the difference lands like any payment (extra money
  pays the oldest due).
- Every edit writes `PAYMENT_EDITED` with before, after and reason.
- The Payments list shows a labelled **Edit** button (was a bare pencil
  icon, easy to miss — owner's request), matching the payment page.
- Tests: unit (`planPaymentEdit`, `canEditPayment`); live on staging
  (pending/approved/rejected/cancelled rules, reversal chain, dollar due,
  consumption paid/due/advance, isolation, browser roles refused); e2e
  `payments-edit.spec.ts`.

**Client page figures (consumption billing, owner's addendum)** — shows once
an agency is switched over; nothing changes for an unswitched agency.
- **Account Position** headline replaces Net Credit on the agency client
  page, the client dashboard and Due page, and both ad account pages: "Owes
  $X" / "Prepaid $X — the next $X of usage is already paid" / "Settled", in
  USD with taka. A client owing on one account while holding advance on
  another shows "Owes" with the advance beside it, never netted.
- Ad Credit Summary: Credit Assigned · Credit Consumed · Remaining Credit; a
  negative remaining reads **"Overspent $X"** in red.
- Agency only: under Credit Assigned, **"Limits approved $X"** (the old Total
  approved) plus any opening credit at the switch, credit returned on
  release, credit adjustments or moves — split from the same ledger effects,
  so the parts always add up to Credit Assigned (`assignedBreakdownFor`).
- Financial Summary in the owner's order: Payment Received · Billable Amount
  · Outstanding Due · Advance Payment · Payment Status. Client pages:
  "Applied automatically to future usage". Billable Amount carries its taka
  (each account's billable × its own rate); Payment Received carries the
  taka actually received (payments less refunds, at the rates paid — a
  record, not USD × today's rate, so the two taka figures don't compare).
- Agency client page: a **"Payable to Meta"** total under the summaries (what
  the agency owes Meta on the client's accounts — never the client's due).
- The per-account table is now a **breakdown**: the same rows down the side,
  the client total, then a column per ad account (released ones tagged).
- Period cards: "Credit consumed" once switched; **"Paid by client" in USD**
  with taka beside (agency dashboard too; new `collection_usd`, from the
  ledger's `credit_usd`, no migration).
- Agency client page: Meta Due column renamed **"Payable to Meta"**, Meta's
  "Remaining" → "Spendable on Meta" once switched (apart from Remaining
  Credit). Adjustments with no dollar figure say "USD missing".
- Tests: `accountPosition` unit tests; live `client-page.test.ts` (the
  addendum's identities on every bucket, BDT = USD × rate to the cent, client
  total = sum of accounts, and every data source the page reads returns
  nothing to another agency); period dollars by Dhaka day; e2e updated.
- CL-0002's rate set to ৳130 on production (owner's instruction; audit row
  CLIENT_UPDATED).

**Tenant isolation — a row can no longer be saved under the wrong agency**
(owner's report: an xRush Digital client's limit request showed in xRush
Agency's portal; `docs/TENANT_ISOLATION_AUDIT.md`). No incident rows exist on
production; the real leak was platform actions filed under org zero.
- **Client-portal writes** (limit requests, payments, team, Telegram link,
  dashboard refresh) take the **client's** agency (`membership.organizationId`),
  not the login's profile org. The session drops a membership outside the
  login's agency. `provisionClientLogin` checks the client is the agency's,
  checks the profile move it used to ignore, and undoes the new login on
  failure.
- **Migration 000078:** triggers refuse a client-scoped row tagged with
  another agency than its client's (13 tables; fill it in when omitted), a
  membership into another agency's client, and a profile moved away from its
  clients' agency; org-zero defaults dropped from 16 business tables;
  `audit_logs` / `notifications.organization_id` nullable;
  `user_permissions` RLS scoped to the agency; Telegram retry columns.
- **Platform rows leave org zero:** platform audit rows go to the agency
  concerned (grant → the grantee, revoke → the agency that lost it, org admin
  changes → that org, a pool account → its holder) or to **no agency**
  (settings, plans, pool import, webhook, the platform account's own 2FA /
  email / Telegram link). `notifyPlatformAdmins` files rows under the
  event's agency or none. An ungranted pool account's spend-cap failure and
  the pool Meta digest go to the platform; each holding agency gets a digest
  of its own accounts only.
- **Migration 000079 (repair, dry run only):** `tenant_repair_audit_candidates()`,
  `tenant_repair_apply(p_dry_run default true, p_actor)`, `tenant_repair_log`.
  Production dry run: 46 rows (Arrow 12 audit + 9 notifications, xRush
  Digital 2, no agency 23).
- **Production (owner's go, 2026-12-26):** 000078 + 000079 applied; before/
  after snapshot identical (501 ledger rows, ৳52,091.22 / $392.56, all 9
  clients' dues, every count); 0 client-row or membership agency mismatches
  beforehand. Repair applied: the same 46 rows, all in `tenant_repair_log`;
  0 candidates left; totals and dues unchanged. Left as is: 3 rows from
  2026-09-14 written by xRush's own Super Admin acting as the vendor (before
  the platform account existed) — outside the repair's rules.

**Telegram — the "outage" was quiet, not broken; made sturdier anyway.**
Both bots and webhooks were healthy; there were simply no business events
since 12-18 and only two chats were ever linked.
- `notifyTelegram` returns structured per-chat results; a 400 "chat not
  found" / kicked / deactivated now switches the link off like a 403 did.
- Failed sends for a passing reason (429, 5xx, network) keep their text and
  are retried by the hourly `meta-due` cron (≤ 3 tries in 24 h, still-linked
  chats only).
- **Daily health check** (nightly `meta-sync`, and "Check now" on Platform →
  System health): token, webhook address, delivery errors, pending queue;
  re-registers a drifted webhook from the production origin only; alerts the
  platform owner in-app once per change of state. New "Telegram bots" card.

**Tests:** tenant-integrity, tenant-repair, platform-notify,
telegram-delivery (live, staging); rls-isolation now also proves no
signed-in user can write any agency table; telegram health + delivery
classification, actor-org, memberships, tenant-input (unit); System health
e2e. On the old code/schema they fail (except two guards that already
held: tenant-input, and the RLS read checks); on the fix all pass.

---

## 2026-12-25

**Consumption billing — a client owes what its ad accounts spent**
(`docs/CONSUMPTION_ACCOUNTING.md`; owner, Method A, `partial` dropped).
Built and verified on staging; production switched on 2026-12-26 (above).
- **Migrations 000076–000077:** new ledger types (credit assignment/reversal,
  credit moves, credit and billing adjustments, spend, usage reversal,
  payment allocation, advance moves), `ledger_entries.ad_account_id` /
  `reverses_entry_id` / idempotency key, `payments.ad_account_id`,
  `advance_adjustment_requests`, and ONE calculation
  (`consumption_effects()` → balances → client roll-ups → agency totals).
  Everything is gated on `organizations.consumption_since` (no column
  default); until an agency is switched, nothing changes for it.
- **Spend:** `sync_consumption()` posts each day's Meta spend to whoever held
  the account that day (after the nightly refresh and on demand); downward
  revisions are reversed, never below zero. Release, transfer and Close client
  read and sync the account's spend first.
- **Payments** can name an ad account (client's Pay dialog, changeable at
  approval); unallocated money is applied oldest due first, the rest stays
  as advance. Payments beyond the due are accepted as advance.
- **Advance adjustments** move advance between the same client's accounts —
  posted by the agency, or requested by the client and approved. Refund
  (Pay back) ≤ advance. **Credit and billing adjustments are owner-only.**
- **UI (once switched):** Ad Credit Summary + Financial Summary on the client
  page, client dashboard, Due page and ad account pages; per-account table;
  due/advance/status on the clients and accounts lists, dashboard, Client Due
  Report and platform support view; filterable transaction history (type,
  client, account, dates) with reversal; Release takes back the remaining
  credit instead of offering a refund; Close client settles nothing per
  account.
- **Segments:** `partial` removed from the client form (prepaid/postpaid).
- Consumption reads page past Supabase's 1,000-row cap.
- Tests: `consumption.test.ts` (41 live tests: the owner's table,
  idempotency, concurrency, reversals, lump sums, advance rules, owner-only
  adjustments, handover splits, two-agency isolation, cutover dry-run/apply),
  e2e `consumption-billing.spec.ts` on its own switched agency.

**Dependencies:** `npm audit fix` (lockfile only) — vite 8.3.5 → 8.4.6
(GHSA-p4f5-76q4-ffq7, dev-server RCE), ws 8.23.4, semver 6.3.2.
`npm audit --omit=dev` is back to 0. Five dev-only advisories in the vitest
chain remain; fixing them needs a breaking vitest major bump.

**Dollar ledger, part 2 — every client due in dollars** (`docs/USD_SWITCH.md`;
owner decisions A–H, 2026-12-24). Client money is calculated in USD only;
taka is shown as dollars × the client's own rate, never the other way round.
- **Owes (USD) / Owes (BDT)** everywhere a client's outstanding is shown —
  client list, client page, ad account list/detail, agency dashboard (highest
  due), Client Due report (+ CSV, with the rate), platform support view,
  client dashboard and Due page — with "Rate: 1 USD = ৳X" beside the taka. A
  client without a usable rate shows dollars and "BDT rate unavailable".
- **Ledger tables** show Debit / Credit / Balance in USD, plus the taka
  recorded on each row (what was billed or received at the time).
- **Adjustments and payment requests are entered in dollars**, with the taka
  previewed; adjustments show the due before and after. Neither works for a
  client without a rate.
- **Paying:** the Due page and Pay dialog cap the taka at dollars owed × rate,
  less payments awaiting review — the same cap `submit_payment` now applies
  (it used the taka due before). Pending taka is shown apart, never
  subtracted.
- **Approving a payment:** the amount and the rate are editable for every
  segment; the rate is pre-filled with the client's own rate (owner).
- **Migration 000075:** dollars required on every ledger row (NOT NULL, ≥ 0),
  `client_dues_usd()` (one agency's dollar dues, service_role only),
  `payment_requests.requested_amount_usd` / `usd_rate`, the `submit_payment`
  guard, and the `usd_cutover_*` functions dropped so the history conversion
  can never run again. No backfill (every production row already has dollars).
- **Guard:** `currency-guard.test.ts` fails on any rate division in `src/`
  outside the entry-time payment conversion and an explained allow-list.
- **Not changed (deferred to the Net Credit task):** Net Receivable / Amount
  Payable still start from the taka due ÷ rate, so their "Outstanding" can
  differ from Owes (USD) by a few dollars for a client billed at more than
  one rate.
- Tests: `currency-guard.test.ts`, `running-balance.test.ts` (dollars),
  `client-usd-ledger.test.ts` part 2 (live: NOT NULL, rate changes don't move
  a payment's dollars, `client_dues_usd` scoping, the pay cap), e2e
  `usd-switch.spec.ts`.

PR #48's e2e: the close/payback dialogs say "= ৳…" since the currency module,
so `client-close.spec.ts` was updated (its failure had also left an extra
client behind, which failed `subscription.spec.ts`).

## 2026-12-24

**Pay back and Close client live.** Migrations 000073–000074 were applied to
production first (counts and per-client dues identical before/after), then
PR #47 merged; the new bundle went live within two minutes.

**Payments show the USD rate and dollars** (owner request — to track how many
dollars each payment paid). After the amount, the Payments list, a payment's
page and the Payment Collection report (+ CSV) show the rate the payment was
converted at and the dollars credited. Both are set when a payment is
approved (000072; history from the 2026-12-22 conversion); a pending payment
shows a dash until then.

**Currency module** (`src/lib/money/currency.ts`), the first piece of the
dollar switch (`docs/USD_SWITCH.md`): `usdToBdt()` — dollars × rate — is the
one taka formula; a missing or zero rate gives dollars only, never a
default. `formatUsd`/`formatBdt` now round in decimal (a float rounded
৳1.005 down).

Tests: `currency.test.ts`; e2e `payments-usd.spec.ts` (list, detail, report,
both themes, phone width).

## 2026-12-22

**Dollar ledger live on production.** PR #46 (000072) was applied to
production first (counts and dues identical before/after), then merged. With
the owner's sign-off on each client's figure, `usd_cutover_apply()` filled
dollars into all 501 past ledger rows: DF IT $144.72, IK Parves $80.84, Firoz
Friend $37.00, Arrow Internal $130.00 — $392.56 in all, the same ৳52,091.22
as before. Taka columns unchanged; one audit row per client. Screens still
show taka until part 2.

**Pay back and Close client (migrations 000073–000074).** A client that stops
is owed the unused balance on its ad accounts, in taka at a rate:
- **Pay back** (client page, while the client holds a credit; Approve
  payments): records money handed back — dollars, the rate, the taka paid,
  method and reference. Can't exceed the credit. A new `PAYBACK` ledger entry
  (a debit), reversible like any other; the client is notified.
- **Close client** (client page; Manage clients + Assign ad accounts + Create
  adjustments): reads every active account live from Meta, then in ONE
  transaction releases them all, credits each unused balance back, charges
  spend past the billed limit (on by default; the account's limit is raised
  to what was spent so the next holder doesn't inherit it), records the
  payback (optional; Approve payments) and marks the client inactive. Refused
  while a limit request or payment is pending or an account can't be read
  from Meta; the server re-reads Meta before writing and refuses if spend
  moved on. Meta spend caps are pushed afterwards (a failure is flagged and
  retried, never rolls money back).
- The dialogs work in dollars with "≈ ৳". The page's taka figures stay as
  they are until part 2, so after a close the taka due can be a few paisa off
  zero (history was converted at each top-up's own rate).
- Tests: `client-close.test.ts` (live: limits, all-or-nothing, scoping,
  reversal), `close-client.test.ts` (unit), `e2e/client-close.spec.ts`
  (both themes, phone width — the accounts table used to widen the dialog
  past a phone's screen).

## 2026-12-17

**PR #45 shipped.** Migration 000071 applied to production first (counts and
dues identical before/after; the new function is service-role only), then
merged; the live bundle carried the new Release dialog about a minute later.

**Dollar ledger, part 1 — dollars beside taka (migration 000072).** The owner
decided the client ledger moves from taka to dollars: rate changes (130 → 134
…) made every BDT↔USD conversion a hassle. Decisions:
- the client owes **dollars**; a taka payment converts once, when approved, at
  the client's rate (the admin may change it), and keeps taka + rate + dollars;
- history gets dollar values too, rebuilt **oldest-first**: each taka payment
  pays the oldest unpaid top-ups at their own billed rates (old taka
  adjustment debits at the rate of the top-up before them);
- clients will see dollars with "≈ ৳" at their rate (part 2).

Part 1 changes nothing anyone sees:
- `debit_usd`/`credit_usd` on `ledger_entries`, `usd_rate`/`amount_usd` on
  `payments` and `adjustments` (nullable until history is converted);
- every money function also writes dollars: `approve_limit_request` (top-up =
  the approved dollars; prepayment at the approved rate), `approve_payment`
  (+ optional `p_usd_rate`, default the client's rate), `create_adjustment`
  (+ optional `p_amount_usd`/`p_usd_rate` — give either currency),
  `reverse_financial_transaction` (mirrors dollars; refuses unconverted
  history), and the release refund now credits the exact unused dollars;
- `client_financials_usd()` — the dollar due;
- `usd_cutover_preview()` / `usd_cutover_apply(expected)` fill dollars into
  history. Apply runs only with the per-client dues the owner signed off and
  refuses if anything moved (`CUTOVER_CHANGED`); taka columns never change.
  A reversal in history isn't supported (none in production).
- Production figures on 2026-12-17 (Python rebuild, to be re-checked against
  the SQL preview before sign-off): DF IT $144.72, Arrow Internal $130.00,
  IK Parves $80.84, Firoz Friend $37.00 — ৳52,091.22 → $392.56 in all.
- Tests: `client-usd-ledger.test.ts` (live: each writer's dollars, a worked
  cutover with an advance payment, refusal on changed figures, no double
  apply), release refund in exact dollars, new functions denied to the public.

## 2026-12-16

**Net Credit counted Meta's cap, not what the client paid for.** DF IT
Solutions (CL-0003) showed a Net Credit of $185.93 the owner knew was wrong:
the unused balance was Meta `spend_cap − spent`, so it counted headroom above
the billed limit (Meta caps raised by hand) and ignored spend past it. Now
(`net-due.ts`, `net-due.service.ts`), over active USD accounts:
- unused ad balance = Σ max(0, min(limit, Meta cap) − spent) — the same
  measure Move credit already used;
- spent over limit = Σ max(0, spent − limit), added to the net (it's owed but
  not billed yet);
- net = ledger due + spent over limit − unused. Display only, as before.
- The agency and client net cards show a "Spent over limit" card only when
  there is some; the Client Due Report gets a "Spent Over Limit" column.

**Releasing an account settles its unused balance (migration 000071).**
Releasing used to close the assignment and nothing else: what the client had
paid for and not spent stayed on the account, and the next holder could spend
it unbilled. The Release dialog now reads the account live from Meta, shows
billed limit / Meta cap / spent / unused (≈ BDT) and any spend past the limit,
and when something is unused asks — no default:
- **Credit it back**: `release_ad_account_with_balance` posts a REDUCE_DUE
  adjustment (unused × the account's USD rate, via `create_adjustment`),
  lowers the limit by the same amount and releases, in one locked step; the
  server then pushes the lower cap to Meta (a failure flags
  `meta_sync_pending`, never undoes the credit). Needs the Create adjustments
  permission; refused while the account's cap is out of sync, a limit request
  or a platform-pending credit move is open, or the client has no rate. The
  server re-reads Meta first and refuses if spend moved on.
- **Move it** to another of the client's accounts: opens Move credit; release
  afterwards (a pool account's move waits for the platform, as before).
- **Leave it on the account**: recorded in the release audit row.
- Nothing unused, or Meta unreadable: a plain release, as before.
The old `release_ad_account()` stays for backward compatibility.
- Known gap: on a pool account, crediting the client back doesn't change what
  the platform billed the agency for that limit.
- The account page's icon-only actions button is now labelled "Account
  actions" (screen readers had no name for it).
- Tests: `net-due.test.ts` (the reported case's figures), `release-balance.test.ts` (live:
  refund/keep, org isolation, guards), the new RPC in the client-exposure
  denial list, `e2e/release-balance.spec.ts` (plain release when Meta is
  unreadable; a choice required; Move opens Move credit; credit-back refused
  when the server can't re-read Meta; Leave it recorded; both themes, phone).
  Meta is inert in e2e, so the spec rewrites only the preview response in the
  browser — the release itself hits the real server.

**Staging was paused.** Supabase paused the free staging project after a
quiet week, which failed every live-DB test (`fetch failed`, e.g. PR #44's
CI). Restored through the Management API.

## 2026-12-01

**Ad account requests box, collapsible.** On the agency's Ad Accounts page the
"Ad account requests" box listed every open request plus the last 5 finished
ones, three lines each — it pushed the accounts table off the screen. Now
(`account-requests-card.tsx`):
- one line per request on a laptop (code, status, date, note cut short with
  the full text on hover, then the assigned account / decline reason /
  Withdraw); it still wraps on a phone;
- a Show/Hide header that starts open only while a request is pending, always
  shows the pending count in amber, and otherwise names the latest request;
- the browser remembers the last Show/Hide choice (`localStorage`, best
  effort).
- e2e: `account-requests-card.spec.ts` (open while pending, one line each,
  Hide remembered across a reload, closed with nothing pending).

**Dashboard period tests on the 1st of a month.** CI failed today because
two e2e tests expected "This month" to have a day-by-day table — on the 1st
it covers one day, and the dashboard (correctly) shows cards only. They now
use "This week" on the 1st (and skip the table check on a Sunday the 1st).
No app change.

## 2026-11-30

**UI refresh (no migration).** The owner asked to make the UI better; after
an audit of all three areas (light, dark, phone) they chose all four fixes:
- **Tables fit the screen.** At a 1366px laptop width the Clients and Ad
  Accounts tables hid their Status/Threshold columns behind a sideways
  scroll. Column headings may now wrap to two lines (`table.tsx`), client
  and account names wrap, and the Ad Accounts "Platform" column (META for
  every account) shows only on very wide screens. Every main list in all
  three areas now fits at 1366px.
- **Clearer dashboards.** The headline cards (Net Receivable, Amount
  Payable, USD spent) no longer wear a blue ring — blue is for things you
  can click — they get a larger figure instead. Secondary counts and
  totals moved into one `StatStrip` card (agency: 5 counts that link to
  their pages, pending queues in amber; client: 6 figures; the client page's
  financial summary). Empty panels shrank to a one-line note. On a phone the
  headline figure is full width with the other two side by side, so the
  client dashboard went from ~2,800px to ~1,800px tall.
- **Cleaner numbers.** `.num` uses IBM Plex Sans with tabular digits
  instead of IBM Plex Mono (owner's call — reverses the earlier "financial
  ledger" choice), and the ৳ sign comes from a one-character Noto Sans
  Bengali subset so it matches on every OS. Reference codes (client,
  account, request and transfer numbers) stay in the mono face.
- **Brand & sign-in.** A logo mark (`src/components/brand/logo.tsx`, also
  the browser-tab icon) in the top bar and mobile menu. Every page outside
  the app areas (sign in, forgot/reset password, two-factor, email
  confirmation) uses one `AuthShell`: a dark brand panel beside the form
  from lg up, the logo above the card on a phone. Forms are unchanged
  (`method="post"` kept).

## 2026-11-29

**Meta Due alerts (migration 000070).** The owner asked for Meta Due to turn
red from $50 and for a Telegram message each time it reaches $50, $100,
$150 …
- Red mark: `META_DUE_THRESHOLD` 100 → 50 (lists, client page, the double
  bell and the red rail in the agency list).
- Alerts: `meta_due_alerted_step` on `ad_accounts` remembers the last $50 step
  sent. `refreshMetaSnapshots()` — the only writer of `meta_balance` — checks
  each account after saving its figures (`meta-due-alert.service.ts`): a climb
  to a new step sends `meta.due_high` once (a jump over several steps names
  the highest); a drop (Meta charged the bill) lowers the step quietly, so the
  next climb alerts again. A compare-and-set on the old step means two
  refreshes at once send one message. USD only, like every Meta threshold.
- Who hears it: whoever pays Meta — the platform's chat for a pool account
  (whichever agency holds it), the owning agency's chat for its own. It can
  be muted per chat like any other event.
- New hourly job `/api/cron/meta-due` (same CRON_SECRET) re-reads every linked
  account so alerts arrive within the hour, not at the nightly sync. Display
  figures only; the spend journal keeps its own cursor and stays nightly.
  Needs its own hPanel cron entry (DEPLOYMENT-HOSTINGER.md §5). System health
  shows it as a second card (stale after 3 h); a failed run alerts once.
- The column starts at 0, so the first check after release reports accounts
  already over $50 once, at their current step.
- Tests: step rules (unit), compare-and-set race, routing and re-arming
  (live, staging), red mark + cron guard + health card (e2e).

## 2026-11-28

**Client team permissions (migration 000069).** The client-portal half of
"roles and permissions". Until now every login of a client could do
everything, including adding logins and turning off other teammates, the
client's owner among them.
- A login is an **Owner** (everything, and the only one who touches Owners)
  or a **Member** with four switches (`client-permissions.ts`):
  - Request limits (`requests.create`): raise and cancel limit requests.
  - Make payments (`payments.create`): submit and cancel payments. Implies
    See billing.
  - See billing (`billing.view`): Due & Payments, Payment Requests,
    Statement, and the money on the dashboard.
  - Manage team (`team.manage`): add Members, set their access, turn their
    logins on and off.
  Every login sees the ad accounts, limit requests, team and its own profile.
- Every existing login became an Owner, so nobody lost access. The column
  defaults to Owner too, so old code still running creates logins with
  today's full access.
- Server: `requireClientPermission()` gates each request, payment and billing
  fn. For a Member without billing, the dashboard fns return the money as null
  and the period totals zero it (`withoutBilling()`), so it never leaves the
  server.
- Team rules (`teamAddRefusal`/`teamAccessRefusal`/`teamStatusRefusal`,
  unit-tested): only an Owner adds or changes Owners; a Member with Manage
  team gives only permissions it holds; nobody edits themself; a team keeps at
  least one active Owner. The agency isn't bound by these rules. It edits any
  login's access from the client's Logins tab ("Edit portal access…"), and a
  client's first login starts as Owner.
- UI: the client menu hides the billing pages for a Member without billing,
  and those pages show "You don't have access". Request, Cancel, Pay and team
  buttons follow the switches. The Team page shows each login's access.
Tests: `client-permissions.test.ts`, e2e `client-team-permissions.spec.ts`
(Owner adds a Member; the Member sees no billing in the menu, dashboard or
server, and has no team controls; given billing and team it still can't
touch the Owner; the agency sees and edits the same access).

**Agency roles (migration 000068).** Owner: "start roles and permissions
now in agency and client portal" — agency part first; the client portal
follows. Until now an agency had Super Admin (everything) and Admin (a fixed
17-permission default that could only be added to, never trimmed), and every
admin saw every menu item.
- Each agency now builds its own roles on **Users → Roles** (Super Admin
  only): a name, a description and permissions grouped by area. Ticking an
  action ticks the view it needs; unticking a view drops the actions that
  need it (`normalizeRolePermissions()`, `src/lib/permissions/agency-roles.ts`).
  `exchange_rate.manage` and `finance.*` aren't offered: nothing on the agency
  side checks them, and agency Finance stays Super Admin only. A unit test
  scans `src/server` so every permission a server fn checks stays grantable.
- Every staff login has one role, picked when it's created and changeable
  from the Staff tab. Only a Super Admin makes or changes a Super Admin (role,
  status or 2FA reset); anyone else with `users.manage` can only give out
  roles within their own permissions (`canAssignRole()`). The per-user
  "extra permissions" dialog is gone.
- Schema: `agency_roles`, `agency_role_permissions` and
  `user_profiles.agency_role_id`. Composite FKs stop a login, or a
  permission row, from pointing at another agency's role. RLS is on with zero
  policies; the session reads them with the service role. Roles cascade with
  their agency. A trigger gives every new agency an "Admin" role (the old
  ADMIN defaults). The backfill gave every agency that role and moved every
  ADMIN onto it, so nobody's access changed. A login with no role (or one with
  per-user grants, none in production) keeps the old defaults path.
- The menu shows only the pages a role opens. Any other page shows "You don't
  have access" (`agencyPagePermission()`), and a role without the dashboard
  lands on its first page. Buttons a role can't use are hidden on the client,
  ad account, limit request, payment and clients pages, and so are tabs whose
  data it can't read. The server still refuses on its own.
  `listActiveClientsFn` (the client picker) now opens to any of the roles
  that need it (`requireAdminWithAny()`).
- The header calls an admin by their role's name.
Tests: `agency-roles.test.ts` (unit + live: trigger, name uniqueness,
cross-agency FKs, closed to browsers, cascade), e2e `agency-roles.spec.ts` (a
Super Admin builds a role and a login; the login sees only its pages, the
server refuses `payments.view`, and a role change applies on the next load).

---

## 2026-11-23

**Client rate → their ad accounts.** Owner: "till yesterday 130 taka per
dollar, from today 134." DF IT Solutions was edited to ৳134, but new limit
requests on its 13 accounts would still have billed at ৳130/131: an
account's own `usd_rate` wins over the client's (`adAccountUsdRate()`), and
assign/transfer copy the client's rate onto the account (000057), so a client
rate edit never reached existing accounts. The Edit client dialog now offers
"Also use ৳X on N ad accounts (now ৳…)", ticked by default, whenever the
client's active accounts have their own, different rate.
`updateClientFn({ apply_rate_to_accounts })` sets it on them
(`src/server/clients/client-rate.service.ts`; owned-or-granted scope; needs
`AD_ACCOUNTS_MANAGE` too, checked before anything is written) and writes an
`AD_ACCOUNT_UPDATED` audit row per account (`source: CLIENT_RATE_APPLIED`).
Unset (0) accounts already follow the client and are left alone
(`accountsOffRate()`, `src/lib/money/usd-rate.ts`). Approved requests keep
their `approved_usd_rate`. Pending ones are approved at the new rate (the
review page pre-fills the account's current rate). The dialog also scrolls
now; on a 720px-tall screen its Save button was off-screen.
The owner first asked for LR-000260 onward at ৳134. Those requests are
approved, so the only correction would be adjustments (Ahad Bhai +৳400, DF IT
+৳1,960). The owner then decided to leave them as billed. Applied in
production the same evening: DF IT Solutions (12 accounts) and Ahad Bhai (1
account) at ৳134, one audit row per account. Tests: `usd-rate.test.ts`, e2e
`client-rate-to-accounts.spec.ts`.

---

## 2026-10-27

**Security: dependency upgrades (no migration, no code change).** Owner:
"find if there any upgrade needs." `npm audit` found 13 advisories, 7
critical; the ones that reach production were:
- **TanStack Start ≤ 1.168.59 — unauthenticated reflected XSS in
  server-function responses** (GHSA-qx66-fv34-fjm8, published 2026-10-15). A
  crafted link to panel.xrush.online could run an attacker's script with the
  visitor's session. Production ran 1.168.32. Now `@tanstack/react-start`
  1.169.4 (`start-server-core` 1.169.45; patched ≥ 1.169.39), with the rest of
  the TanStack family moved in step.
- **seroval ≤ 1.6.2** (the server-function payload decoder): thenable
  callable invocation (critical) and memory exhaustion from one tiny payload
  (GHSA-p6vx-979v-rg4c, GHSA-jp82-f5mq-hwhp) → 1.7.2 via TanStack.
- **zod < 4.6.6**: memory exhaustion validating oversized arrays
  (GHSA-mrhx-c7xc-m3w5) → 4.6.7. **vite** 8.1.5 → 8.3.5; `npm audit fix` for
  js-yaml, nanoid, source-map-js, postcss, launch-editor, shell-quote.

`npm audit --omit=dev` is now 0. `package.json` no longer says `"latest"` for
the TanStack packages — they're `^` ranges, so an install can't jump a major
untested. Left on purpose (dev/test only, never shipped): vitest 3 → 5
(tinypool/mocker advisories, a major upgrade) and `@tailwindcss/typography`
(npm's "fix" is a downgrade). Verified: typecheck, build, 320 unit + live
tests, the full e2e suite (49) from a cold Vite cache.

**Test fix: agency billing summary after 19:50 Dhaka.** CI failed on
`usd-ledger.test.ts` › "the billing summary agrees with the journal"
(`current_rate` null). The suite's clock runs 4 h ahead, so its ৳130 rate
starts on the Dhaka day of now + 4 h — after ~19:50 Dhaka that's tomorrow and
the view rightly has no rate yet. The test now expects the rate in effect
today. A test bug, not the upgrade.

**Client panel: an ad account page (no migration).** Owner: "make details
in also client panel, and add overview and limit requests history there."
New `/client/ad-accounts/$accountId`, opened from the account name on My Ad
Accounts and the dashboard's My Ad Accounts card. **Overview**: Current
limit, Remaining (Meta, best-effort, red when low), Approved for you (this
client's approvals on the account, all time), and the account details —
code, status, assigned since, limit when assigned, the rate a new request
bills at ("Not set" for 0), payment terms. **Limit Requests (n)**: this
client's own requests on the account, with Proof and Cancel. Request limit
sits in the header. `getMyAdAccountFn` only answers for an account currently
assigned to the active client (a released account's limit belongs to its
new holder) and refuses with a `UserError` otherwise;
`listMyLimitRequestsFn` takes an optional `ad_account_id`. The client's
request table moved into `src/components/client/my-limit-requests-table.tsx`,
shared with the Limit Requests page. e2e: the client's page (light/dark/
phone) and a client opening another agency's account.

**Ad account page: full limit-request history (no migration).** Owner:
"need limit request history in account details page." The approved-only
"Usage" tab on `/agency/ad-accounts/$accountId` and
`/platform/ad-accounts/$accountId` is now **Limit Requests (n)**: every
request on the account in any status (pending, sent to platform, approved,
rejected with its reason, cancelled), newest first, each number linking to
the request's page. "Total USD used" stays and still sums approved requests
only. Shared table: `src/components/shared/account-limit-requests-table.tsx`.
`listAdAccountUsageFn` → `listAdAccountLimitRequestsFn` (agency: only its own
org's requests, so a pool account's earlier holder stays private) and
`listPoolAccountUsageFn` → `listPoolAccountLimitRequestsFn` (platform: every
agency, adds the Agency column, leaves out the agency's BDT charge to its
client, refuses a non-pool account). The platform page's tab bar now scrolls
on a phone like the agency's. e2e `account-limit-requests.spec.ts`: both
pages (light/dark/phone), links, and agency B replaying the fn with agency
A's account id gets none of its requests.

## 2026-10-26

**Agency → client page: the period filter for one client (no migration).**
Owner: "this spending filtering option is also need in client overview in
agency." `/agency/clients/$clientId` → Overview now opens with Today /
Yesterday / This week / This month / Last month: USD spent, Limit approved
(+ BDT billed), **Paid by client**, the day-by-day table and Refresh — the
same figures that client sees on its own dashboard (spend only while an
account was assigned to them). The client computation moved out of
`dashboard-period.fns.ts` into `src/server/dashboard/client-period.service.ts`
(`clientPeriodTotals()`, `refreshClientSpend()`), shared by the client's fns
and the new `agencyClientPeriodTotalsFn` / `refreshAgencyClientSpendFn`
(`requireAdmin(CLIENTS_VIEW)`, client must belong to the caller's agency, every
read scoped to it). `PeriodSection` takes an optional `clientId`. Also fixed
on that page: its six tabs overflowed a phone by 225px — the tab bar now
scrolls on its own. e2e: agency A sees the client's $7.50 / $0.00-yesterday
figures; agency B replaying its own request with agency A's client id gets
"Client not found" and no figures. `npm test` 320/320, e2e 49/49, build clean.
**Merged as PR #33 and live** (2026-10-26 18:03 UTC; live bundle
`index-B5kUFD03.js`, the period-section chunk carries the one-client
`Paid by client` branch; zero production errors after).

**Dashboards: "Yesterday" period (no migration).** Owner: "i need
'yesterday' after today." Agency and client dashboards now offer Today /
Yesterday / This week / This month / Last month — `DASHBOARD_PERIODS` in
`src/lib/dashboard/periods.ts` (the Dhaka day before today; unit tested across
a month, a year and 29 Feb; a new test keeps every period inside the spend
cache). Like Today it's a single day, so it shows the cards without the
day-by-day table (now hidden for any one-day range). On phones the five
buttons sit in an even 3 + 2 grid instead of wrapping "Last month" alone. e2e:
the agency's Yesterday matches the database; a client's Yesterday is $0.00
when the account's $100 that day was spent before it was assigned to them.
**Merged as PR #32 and live** (2026-10-26 07:51 UTC; auto-deployed in ~5 min,
`index-C_gDePBr.js`; zero production errors after).

**Production: PR #31 (client dashboard) needed a manual deploy.** Merged
2026-10-25 08:17 UTC, but Hostinger's auto-deploy didn't pick it up (12 min
later the site still served PR #30's `index-Cwv7Zl2_.js`; GitHub shows no
Hostinger record). The owner deployed from hPanel; live bundle →
`index-AmuEfdF0.js` with the client period section, zero errors after.
Production read-only the same day: the nightly meta-sync's daily-spend job
read **34/34 accounts from real Meta Insights** (1,870 rows, Sep 1 → today,
all USD) — the first live check of `fetchMetaDailySpend` — and day totals
track the cron's own amount-spent deltas ($204.83 on 10-24 vs $214.13 for
its 09:00→09:00 window). The cron still runs at 09:00 Dhaka (the 1 AM change
hasn't been made in hPanel).

## 2026-10-23

**Client dashboard: the same period filter (no migration).** Owner: "i need
this also client dashboard too." `/client` gets Today / This week / This
month / Last month with USD spent, Limit approved (+ BDT billed) and **You
paid**, a day-by-day table and Refresh — the shared `PeriodSection` now takes
`audience: 'agency' | 'client'`. Server: `clientPeriodTotalsFn` /
`refreshClientSpendFn` (`dashboard-period.fns.ts`), scoped to the client the
login is viewing (`requireClientMembership`, so multi-client logins follow
`rt_active_client`) and to its organization. Spend counts an account only
while it was assigned to THIS client — from the Dhaka day assigned up to,
not including, the day released, so a transfer day belongs to the new client
(`heldOnDay()` in `src/lib/dashboard/periods.ts`, unit tested); spend before
an account was theirs never shows. Approvals and payments come from the
client's own ledger by Dhaka day, read in pages. Refresh fetches only the
client's current accounts, at most once a minute. No Meta Due or other
agency figures reach the client. e2e `client-dashboard-period.spec.ts`: a
$100 day before the assignment is excluded, $7.50 after counts.

**Agency dashboard: period filter for spend, approvals and client payments —
migration 000067 (staging: applied; production: applied 2026-10-23 via `supabase db push`).** Owner request:
daily USD spending, approved limit and paid by clients — today, this week,
this month, last month. Owner decisions: spend comes from **Meta's own daily
spend (Insights)**, weeks start **Sunday**. New `meta_daily_spend` cache (one
row per account per day, 0 for a fetched day without spend; display only)
filled by `fetchMetaDailySpend()` (`act_…/insights`, `time_increment=1`, paged,
8 accounts at a time like `fetchMetaAdAccounts`) through
`refreshDailySpend()` — nightly for every account (new 5th meta-sync job,
"daily spend", covering the 1st of last month → today) and the dashboard's
Refresh (scoped to the agency's accounts, at most once a minute).
`agency_daily_totals()` gives limits approved (USD + BDT billed) and client
payments per Asia/Dhaka day from the ledger — the same rule as the old
"today" cards. Dashboard: the three fixed "Today's …" tiles are replaced by a
Today / This week / This month / Last month switch, USD spent / Limit approved
/ Paid by clients cards, "Meta spend as of …" + Refresh, and a day-by-day
table (not for Today). Only USD accounts are summed (others counted). Pure
date logic in `src/lib/dashboard/periods.ts` (Dhaka days, Sunday weeks, year
rollover, leap Feb) and Insights parsing in `src/lib/meta/insights.ts`, unit
tested. Not testable against real Meta from staging (inert token): the first
production Refresh is the live check. `npm test` 313/313, e2e 46/46 (new
`agency-dashboard-period.spec.ts`), build clean. Production before/after
(read-only): 2 purchases ৳110,010, 0 agency payments, 5 charges, 2 journal
entries, 283 ledger rows net ৳111,821, 34 ad accounts — unchanged; 0 spend
rows (filled by the first Refresh / nightly run). **Merged as PR #30 and
live** — Hostinger deployed it ~30 s after the merge (`/login` → new
`index-Cwv7Zl2_.js`; "Meta spend as of" in the agency chunk). Production
check after (read-only): `supabase db push --dry-run` up to date;
`meta_daily_spend` still empty and the last meta-sync ran 09:00 Dhaka, before
the deploy — the next nightly run (or a Refresh) is the first real Insights
read.

**e2e: cold dev server broke the first test in CI.** PR #30's e2e failed on
CI only: on a fresh Vite cache the first page load found
`@tanstack/router-core` (+ `/isServer`, `/ssr/client`) and `seroval`, which the
startup scan misses, re-bundled React mid-render and crashed the page
("reading 'useEffect'" / 504 Outdated Optimize Dep). Reproduced locally by
clearing `node_modules/.vite`; fixed by pre-bundling them
(`optimizeDeps.include` in `vite.config.ts`, dev only) — cold run then clean.
The retry had failed too (same `external_account_id` seeded twice): the
dashboard spec now seeds a unique id per attempt and checks figures read
from the database instead of fixed amounts.

**Dashboard spend read past 1,000 rows.** Found in review before merging:
PostgREST returns at most 1,000 rows (`max_rows`, checked on staging and
production), and the dashboard read `meta_daily_spend` in one query —
production's 34 accounts × 31 days of "Last month" is 1,054 rows, so days
would have gone missing silently. New `readDailySpend()`
(`meta-daily-spend.service.ts`) pages and chunks the ids by 100;
`allSpendAccounts()` (nightly refresh) pages too. Live test seeds 1,250 days
and reads them all back through a 150-id list.

**Agency Finance now connects clients and the platform (no migration).**
Owner: "what's the need of Finance? … client payments are sent to the platform
for platform-assigned accounts." Production facts (read-only): the agency
Finance page was a manual USD buy/sell margin log with **0 entries ever**, while
every approval of both agencies is on a platform pool account (xRush 160 /
$21,880 billed to clients ৳2,848,360; Arrow 2 / $330 ৳42,900). Owner decisions:
the agency owes the platform at approval (unchanged), one automatic Finance
page, SUPER_ADMIN only. `/agency/finance` is rebuilt
(`agency-finance.fns.ts`): **Overview** for a month — billed to clients, owed
to the platform for the same limits (its rate), margin (and per USD);
collected from clients (ledger payments net of reversals) vs paid to the
platform; what it owes the platform now, with a jump to paying. **Margin by
approval** — each pool-account approval: client rate/BDT, platform rate/BDT,
margin, status (priced / waiting for a rate / before platform billing /
platform reversed; a client-side ledger reversal zeroes the client side), CSV.
**Pay the platform** — the former Platform Billing page, moved into a panel;
`/agency/platform-billing` now redirects to it. Nav: one "Finance" item,
SUPER_ADMIN only (it was shown to every admin). Removed the manual margin log
UI, its server fns, schema and type. e2e `agency-finance.spec.ts` (renamed):
a $100 pool approval at the client's ৳130 vs the agency's ৳125 shows ৳13,000 /
৳12,500 / ৳500 margin (৳5.00 per USD) on both tabs; a regular admin is
redirected from both addresses; the payment flow now settles what the agency
owed. `npm test` 302/302, e2e 45/45, build clean.

**Agencies can now pay the platform — migration 000066 (staging: applied;
production: applied 2026-10-23 via `supabase db push`).** Gap reported by the owner: the platform could bill
agencies (000064) but an agency could neither see what it owed nor pay. Owner
decisions: the agency submits, the platform approves; SUPER_ADMIN only;
subscription fees stay separate. New **/agency/platform-billing** ("Platform
Billing", nav item shown to the SUPER_ADMIN only, the route redirects other
admins, every server fn calls the new `requireSuperAdmin()`): what the agency
owes, its credit, its rate, charges waiting for a rate, the platform's payment
instructions, its payments (with proof link and withdraw while under review),
every charge, and a client-safe statement CSV (same builder as the platform's,
moved to `agency-statement.service.ts`). **Pay the platform** submits amount,
method, transaction id, date paid and a required proof (private `proofs`
bucket; the submission is withdrawn if the proof can't be stored;
`agency_payment_submissions`, idempotent by key). Platform: **Payments to
review** at the top of Finance → Agencies (view proof, approve the amount that
arrived, or reject with a reason) — approval books it through
`record_agency_payment` dated when the agency paid; the agency's SUPER_ADMINs
are told the outcome in-app (`notifySuperAdmins()`, new), platform admins get
in-app + Telegram (`agency_payment.submitted`). Overview checklist counts
payments to review. **Platform → Settings → "How agencies pay you"**
(`platform_settings.agency_payment_instructions`). Submissions go with their
agency on deletion (like `subscription_payments`); a booked payment survives
as platform history. Also fixed: six finance cards used `space-y-*` inside the
Card's own `gap-6` flex column, doubling the spacing — now `gap-*`.
`StatusBadge` takes an optional `label`. `npm test` 302/302 (new live suite:
settle-then-credit split, dated when paid, approve once, corrected amount,
reject needs a reason, can't withdraw another agency's, idempotent, public key
locked out), e2e 44/44 (new spec: a regular admin can't see it; SUPER_ADMIN
submits with proof; platform approves; instructions round-trip; the agency sees
it accepted as credit), build clean. Production before/after (read-only): 2 purchases ৳110,010, 0
agency payments, 5 charges (all waiting for a rate), 2 journal entries, 283
ledger rows net ৳111,821, 3 agencies — unchanged; 0 submissions.

---

## 2026-10-21

**Deploys: verify, don't assume.** Finance v2 went live only on 2026-10-21
13:34 Dhaka, as hPanel deployment `5df75f30` (PR #26, started by hand): auto-
deploy from GitHub had stopped after PR #21 (last row 2026-10-13), so #22–#25
were never built, and hPanel's "Redeploy" only rebuilt the old snapshot ("Source:
previous deployment source"). Nothing broke meanwhile — migrations 000059–000065
were additive and the old build ran against them. CLAUDE.md's "the merge is the
deploy" now says to verify, and `docs/DEPLOYMENT-HOSTINGER.md` §6 has the
checks (deployment row = merge commit, live `/assets/index-*.js` changed, the
"Redeploy ≠ deploy `main`" trap, and the stale-tab "data is undefined" error).

**Platform finance v2: Milestone 5 — close-out (migration 000065; staging:
applied; production: applied 2026-10-21 via `supabase db push`).** New **Overview** tab replaces the weighted-
average "USD Stock" tab: stock, owed by agencies, owed to Meta, this month's
revenue and gross profit, and the go-live checklist (each line jumps to its
tab). **Profit** tab: revenue − Meta cost − write-offs = gross profit by event
date for a month, "costs still to come" (Meta spend not yet paid, dollars
billed not yet spent), and an estimated per-agency margin, with CSV export —
spend events now snapshot the agency holding the pool account
(`meta_spend_events.agency_org_id`). **Reconcile** tab: real wallet USD vs
FIFO stock and real bank BDT vs account 1010 (`reconciliation_records`; within
৳1/$1 matches, a difference stays open until explained), and a one-time
**opening bank balance** (`finance_openings`, Dr 1010 / Cr 3000). **Prepaid
credit return / write-off** on Meta Accounts (`meta_prepaid_adjustments`):
return becomes a new batch at the lot's cost (`usd_purchases.kind =
PREPAID_RETURN`, no supplier; only reversible through the return), write-off
posts to new account 5800. **Agency statement** CSV (Agencies → View),
client-safe. Source Summary rebuilt on FIFO as **Suppliers** (bought, cost,
average cost, still in stock). **Security:** `toCsv()` now escapes cells
starting `= + - @` (tab/CR) against spreadsheet formula injection — this also
fixes the existing agency reports export; numbers stay numbers. Removed dead
code: the weighted-average and sale server fns, `usd-stock.ts`,
`agency-allocations.ts` (+ tests), the sales table, unused sale schemas and
types (`usd_sales` and its views stay as history). `npm test` 296/296 (new
close-out live suite: return at the lot's cost ৳3,780.04, write-off of exactly
what is left ৳2,520.02, guards, reversals, opening bank, reconciliation,
profit report), e2e 40/40, build clean. Production before/after
(read-only): 2 purchases ৳110,010 (both now kind PURCHASE), 0 payouts, 2
journal entries, 0 spend events, 0 charges, 274 ledger rows net ৳122,121 —
unchanged.

**Found: production is NOT running Finance v2 yet — Hostinger hasn't
redeployed since before PR #22.** The live finance page bundle
(`/assets/finance-Bq8BURSb.js`) still has "Record agency sale" and "Agency
Summary" and none of Inventory / Meta Accounts / Journal / Fee Rules, and this
morning's meta-sync cron summary has no `pool_spend` key (the M3 job always
writes one). Merges #22–#25 are on `main` but were never built. Nothing broke:
every migration 000059–000065 is additive and the old code runs against the
new schema (old purchase inserts get batch fields from the 000059 trigger, the
journal triggers post, and pool approvals already create "waiting for a rate"
charges). The fix is a redeploy from Hostinger's panel; "the merge is the
deploy" (CLAUDE.md) did not hold.

**Platform finance v2: Milestone 4 — agency billing, payments, advances,
periods (migration 000064; staging: applied; production: applied 2026-10-21 via `supabase db push`).** Owner
decisions: bill each approval; bill xRush Agency too (internal rate); start
at go-live with one opening balance per agency. Facts that drove it
(production, read-only): 157 approved pool limits so far — xRush 155 ($21,380),
Arrow Solutions 2 ($330) — and no agency sale ever recorded. New
`agency_usd_rates` (effective-dated), `agency_charges` (one per approved pool
limit, created by a trigger on `limit_requests` → APPROVED, PENDING_RATE until
a rate is in force; never blocks an approval — failures go to
`platform_finance_audit`), `agency_payments` (split at posting into settled +
advance), `finance_periods`. Journal lines gain `party_org_id`, so receivables
(1300) and advances (2300) are per agency; an advance is applied to the next
charges automatically. Guards: a payment whose advance paid later charges
can't be reversed first; one opening balance per agency; duplicate rate dates
refused. Periods: `journal_post` / `journal_reverse` refuse an event in a
closed month; only ended months close, not while charges wait for a rate;
reopening needs a reason. UI: "Agency Summary" → **Agencies** (rate, billed,
paid, owed, advance, waiting-for-rate; Payment / Rate / View with each
agency's charges, payments, reversals and opening balance); "Record agency
sale" → **Record agency payment** (shows how a payment will split); **Months**
card on the Journal tab. Removed the orphaned sale dialog and allocation
history table. Shared `PageHeader` actions now wrap on a phone (the longer
header button pushed the page 176px sideways — caught by the e2e phone check).
`npm test` 318/318 (new live suite: pending rate → priced, own account never
billed, payment → advance → applied, reversal guards, rate change, opening
balance, summary = journal, closed month), finance e2e passes, build clean. Production before/after
(read-only): 2 purchases ৳110,010, 0 payouts, 2 journal entries, 157 approved
limits, 274 ledger rows net ৳122,121 — unchanged; 0 agency charges (billing
starts at go-live, as decided). First CI e2e run failed twice over, neither from the
billing code: (1) the Journal tab listed entries by event date, so the live
tests' future-dated entries pushed today's postings off the 100-row list — it
now lists the most recently posted first (better for the owner too); (2) a
CI run cancelled midway left the Meta-token "already alerted" state on staging,
so the next run's monitoring.spec "alerts once" saw 0 alerts — e2e setup now
clears that state before a run, not only after.

---

## 2026-10-20

**Platform finance v2: Milestone 3 — Meta accounts (migration 000063;
staging: applied; production: applied 2026-10-21 via `supabase db push`).** Each platform pool account has a
Meta billing mode (`ad_accounts.meta_billing_mode`, postpaid by default — not
the client `segment`). The meta-sync cron gains a fourth job, `readPoolSpend()`
(`meta-spend.service.ts`): refresh every pool account from its own Meta node,
then `record_meta_spend_readings()` posts the change in `amount_spent` since
the last reading as a spend event (first reading = baseline; today's readings
are seeded as baselines, so no historical spend is booked). A drop is flagged
(`meta_spend_exceptions`) and re-baselined, never booked negative; non-USD
accounts are flagged. Postpaid spend is a USD "owed to Meta" (spend − bills
paid), cost at the bill payment's FIFO cost. Prepaid: new outflow kind
`META_PREPAID_FUNDING` loads FIFO-costed dollars into the account's own
`meta_prepaid_lots`; spend consumes them oldest-first (Dr 5000 / Cr 1400);
overspend is flagged and never drives the asset negative. Guards: prepaid →
postpaid refused while credit is left; spent funding can't be reversed;
spend reversals mirror lot allocations. New **Meta Accounts** tab: per account
spent / funded / prepaid left / paid to Meta / owed to Meta (four separate
figures, no spend cap) beside Meta's own balance, billing-mode switch, Fund /
Pay bill / Add spend, "Read spend now", spend list with reversal, review list
for flagged spend. Live suite replays the golden dataset's Meta half through
the RPCs (৳88,200.88 funding, ৳81,900.82 prepaid spend, ৳57,235.82 bill) plus
overspend, a Meta drop, guards and the 1400/1200 tie-outs. Not built yet:
returning or writing off unspent prepaid credit (Milestone 5). `npm test`
310/310, e2e 40/40, build clean. Production before/after (read-only): 2 purchases
৳110,010, 0 payouts, 2 journal entries, 274 ledger rows — unchanged; 34 pool
accounts, all postpaid, each baselined from its current USD reading, 0 spend
booked. The first spend posts at the next daily cron.

**Platform finance v2: Milestone 2 — double-entry journal (migrations 000061,
000062; staging: applied; production: applied 2026-10-20 with 000060 via `supabase db push`).** New `gl_accounts` (chart of
accounts: Bank & cash, USD inventory, Agency receivables, Meta prepaid,
payables, Opening equity, Revenue, Meta service cost, Other outflows, FX
difference), `journal_entries`, `journal_lines`. BDT is the booking currency;
USD is a memo on the lines that move dollars, never added to taka. Every entry
balances (deferred constraint trigger, checked at commit) and is insert-only.
Posting is done by triggers on `usd_purchases` / `usd_outflows` /
`usd_sales`, so no code path can skip it; reversals post mirror entries; the
posting map is in `docs/ACCOUNTING_POLICY.md` §8. Backfill posts everything
already recorded (production: the 2 opening batches → Dr USD inventory /
Cr Opening equity ৳110,010). `gl_trial_balance(as_of)` by event date. New
**Journal** tab: trial balance as of a Dhaka business day, balanced check,
and a tie-out of the USD inventory account against the FIFO stock (over
everything posted — the FIFO stock has no date), plus the latest entries.
000062: purchases, payouts and agency sales can no longer be deleted (the
journal would stop tying out — found on staging, where the 000041 test
cleaned up by deleting; it now reverses). Staging's orphaned entries from
earlier deletions were corrected with reversal entries, nothing deleted.
Bank & cash shows net movement since v2 until opening bank balances are
entered (Milestone 5). `npm test` 301/301; finance e2e covers the Journal
tab (light/dark/phone). Staging note: CI e2e and local live tests share one
staging inventory — don't run both at once (a CI payout landed mid-run). Production after the push
(read-only): 4 sources, 2 purchases $858.48 / ৳110,010.00, 0 sales —
unchanged; journal = 2 opening entries, Dr 1200 ৳110,010 ($858.48) / Cr 3000,
tying to the FIFO stock. The client ledger moved 264 → 266 rows (net
৳100,771 → ৳119,921) from normal activity before the push (TXN-000284 limit
approval +৳19,800, TXN-000285 payment −৳650), not the migrations.

**Fixed (Finance v2, before it went live): a purchase's cost counted a USD
fee twice — migration 000060.** Found while designing the Milestone 2
journal: 000059 added your share of a USD fee to the batch cost as fee ×
rate (৳1.26 on a $1,000 Binance buy), but no taka left your accounts for it —
the principal already paid for the dollars that never landed — so the
purchase's journal entry could not balance. Now cost = BDT paid + the bank
fee you bear; supplier rate = paid ÷ (net + your USD fee share). Same fix in
`usd-batch.ts` (the `PRICING_BASIS`/`CAPITALIZE_BORNE_FEES` switches are gone:
there is one correct answer). Golden dataset: inputs restated as BDT
actually paid; every cost and downstream figure unchanged. No production row
affected — nothing had been posted through the function (the UI was not
deployed). Staging: applied; `npm test` 298/298; finance e2e passes (it now
ignores Google Fonts network outages, which timed out from this machine,
while still failing on any app/Supabase request or HTTP error).

**Platform finance v2: Milestone 1 — FIFO inventory with transfer fees
(migration 000059 — staging: applied 2026-10-20; production: applied 2026-10-20 by the owner via `supabase db push`).** Owner accepted
every Milestone 0 suggestion ("go with your suggestions"); recorded in
`docs/ACCOUNTING_POLICY.md` and the Milestone 0 doc. Key model decision:
dollars leave the platform's stock when Meta's bill is paid, not when a sale
to an agency is recorded (that is revenue). Migration 000059 (additive): every
`usd_purchases` row is now a FIFO batch (gross/net USD, fee snapshot,
capitalized fees, supplier and effective rate, posting order, reversal
status; existing rows backfilled as fee-less opening batches, no existing
value changed); `bdt_amount` now includes the fees you bear, so the
weighted-average USD Stock tab stays coherent and ignores reversed purchases.
New `fee_rules` (seeded DBBL→DBBL 0, NPSB 10, Binance 0.01), `usd_outflows`,
insert-only `inventory_allocations` and `platform_finance_audit`, views
`usd_batch_balances` / `usd_fifo_summary`, RPCs `post_usd_purchase`,
`post_usd_outflow`, `reverse_usd_outflow`, `reverse_usd_purchase` (one
advisory lock serializes all inventory writes; idempotent by transfer
reference / key; backdating and used-batch reversal refused). Suppliers gain a
receiving bank. UI on `/platform/finance`: the purchase dialog previews fees
from the rules (manual entry where no rule applies — Payoneer always — and
reasoned overrides), net USD, batch cost and effective rate, with the 124–131
soft warning; new **Inventory (FIFO)** tab (stock at cost, batches, USD paid
out with the batches it drew from, reversals, a one-time "Set opening stock"
cut-over) and **Fee Rules** tab; Source Summary shows each supplier's bank.
Live-DB suite added to `usd-ledger.test.ts` (golden figures through the RPCs
to the paisa, duplicates, concurrency, refusals, immutability, exposure) and
e2e `platform-finance.spec.ts` (supplier with bank → fee preview → purchase →
FIFO payout → reversals, light/dark/phone, zero console errors). Browser check
caught the five-tab bar pushing the page 176px sideways at 390px; it now
scrolls inside itself like the ad-account page's. Staging: applied via the
Management API (CLI stays linked to production); `npm test` 297/297, e2e
40/40, typecheck and build clean. Production before/after (read-only snapshots):
4 sources, 2 purchases $858.48 / ৳110,010.00, 0 sales, 264 ledger rows net
৳100,771.00 — identical after; the 2 purchases are now opening batches #1
($390.28 / ৳50,000) and #2 ($468.20 / ৳60,010), FIFO stock $858.48 until the
owner sets the opening stock.

**Platform finance v2: Milestone 0 (mapping + engine, no migration).**
Owner supplied "Financial Dashboard Full Plan v2" (FIFO batches, transfer
fees, double entry, Meta prepaid/postpaid, maker-checker). Per the plan's own
gate, nothing touches the database yet. `docs/FINANCE_V2_MILESTONE0.md` maps
every plan entity onto the existing Finance & Accounts tables (`usd_sources` →
suppliers, `usd_purchases` → batches, `usd_sales` → one transaction type) and
lists the traps and the decisions needed: plan defaults 4–11, plus Q1–Q6
(whose book "client" means, what a `usd_sales` row is, postpaid cost timing,
Meta billing mode per account, Meta spend source, the second approver).
`docs/ACCOUNTING_POLICY.md` is the rulebook. New pure engine in
`src/lib/finance/`: `accounting-policy.ts` (defaults as constants), `fees.ts`
(effective-dated rule matching; a missing rule blocks instead of defaulting to
0; manual Payoneer split; reasoned overrides; the owner's DBBL/NPSB/Binance
rules), `usd-batch.ts` (net USD, capitalized fees once, effective rate, 124–131
rate warning), `fifo.ts` (posting-order FIFO that rounds without stranding a
paisa, prepaid-lot spend with overspend exceptions, backdating and reversal
guards), and a hand-computed golden dataset the tests reproduce exactly. The
dashboard and its weighted-average figures are unchanged.

---

## 2026-10-12

**Fixed (dev only): random "socket hang up" / "read ECONNRESET" error overlay
on localhost.** Reported by the owner with a screenshot. Vite forwards every
request to the Nitro dev worker over a pooled local HTTP connection
(env-runner → httpxy, keep-alive on), and the worker's Node HTTP server closes
a connection idle ~5–6 s; a request sent at that instant died on the
just-closed socket with nothing retrying it. Reproduced on demand on a
throwaway staging dev server: 7 of 360 requests failed when fired ~6 s after
the previous ones. New dev-only plugin `noStaleWorkerSockets()` in
`vite.config.ts` (`apply: 'serve'`) stops the dev server process pooling
loopback connections, so each request opens a fresh one: 720 of 720 passed
across the same window. httpxy is already at its latest version (0.5.5), so
there was no upstream fix to take. Production is unaffected either way — it
has no worker proxy.

**Data (production, owner-requested): CL-0001 "xRush Digital" history
removed.** 3 ledger entries (৳52,000 billed, unpaid), 5 limit requests, 1
released assignment and 6 notifications deleted in one all-or-nothing
transaction after the owner confirmed the exact list; client record, its 2
logins and the audit log kept, plus a `CLIENT_HISTORY_PURGED` audit row.
Before/after snapshots: every other client's billed/paid/due and every ad
account limit identical; agency total due ৳161,771 → ৳109,771. Full backup of
the deleted rows kept outside the repo by the owner.

## 2026-10-08

**New: Move credit (credit transfers between a client's ad accounts).** Built
from the owner's "Inter-Ad-Account Credit Transfer: Fixed Design", with the
owner's v1 decisions: same client only (cross-client cut), pool accounts go
through the platform, and Meta failures reuse the existing spend-cap sync.
- Migration 000058: `credit_transfers` table (`CT-…`, one pending transfer
  per account), RPCs `create_credit_transfer` / `apply_credit_transfer`
  (row-locked; same client, enough limit, no pending limit request; a pool
  account can only be executed by a platform admin — checked in the database
  too), `reset_all_data()` updated. Moves `current_limit_usd` from source to
  destination; never touches the ledger, `usd_sales` or rates.
- Agency → ad account → ⋯ → **Move credit**: pick another account of the same
  client, see live Meta remaining for both (re-read before writing; refuses
  if spend moved on), amount, note. Agency-owned on both sides → done at once;
  a pool account involved → sent to the platform. New **Credit moves** tab.
- Platform → **Credit Moves**: review (fresh Meta check) → Approve and move,
  or Reject with a reason. Agency and client are notified (in-app + Telegram:
  `credit_transfer.sent_to_platform` / `.completed` / `.rejected`).
- Meta: both spend caps set by `syncAndPersistAdAccountSpendCap` (exact
  values, safe to retry), source first. While a source is out of sync, a
  destination it gave credit to is deferred (never raised first) and goes out
  automatically once the source syncs — this guard lives in the shared sync,
  so the daily retry and the manual Retry respect it too.
- Assignment history "Spent Amount" adds back credit moved out/in.
- Not built (per the design's own notes / decisions): cross-client transfers,
  ledger entries, automatic reversal transfers.
- Doc vs code: the dollars/cents question (§2) was already settled — reads
  are minor units, writes major (CLAUDE.md); "source" is `is_platform`.
- Also: the agency ad account tabs now scroll inside the bar on phones
  instead of widening the page. Live test `credit-transfer.test.ts` (5 cases).

## 2026-10-06

**Assigning or transferring an ad account now sets its USD rate to the
client's.** Reported by the owner: after assigning an account, its dollar rate
stayed as before. An account's own `usd_rate` wins over the client's
(`adAccountUsdRate()`), so a rate left by a previous client or a bulk import
kept billing the new client at the old rate. Migration 000057 redefines
`assign_ad_account` and `transfer_ad_account` (same signatures) to copy the
receiving client's `usd_rate` onto the account in the same locked step, and
record the previous and new rate in the audit row. A client without a rate
(0) leaves the account at 0 = inherit. Admins can still change an account's
rate afterwards. Existing assignments are not changed. The assign/transfer
dialogs now say the rate will be set. New live test `assign-rate.test.ts`
(reproduced the bug first: rate stayed 130 instead of 122).

## 2026-10-05

**Net Receivable (agency/platform) and Amount Payable (client).** Built from
the owner's spec (`rush-tracker-net-receivable-payable-spec.md`):
`net = gross outstanding due − unused ad account balance`, where the unused
balance is Σ max(0, spend_cap − amount_spent) over the client's ACTIVE USD ad
accounts. Display only — the ledger due stays the only financial figure.
- Logic: `src/lib/money/net-due.ts` (+ tests, incl. the owner's worked
  example $1,263.62 − $927.94 = $335.68); server: `net-due.service.ts` /
  `net-due.fns.ts` (`myNetPayableFn`, `clientNetReceivableFn`,
  `agencyNetReceivableFn`). Meta figures are read live per account (snapshot
  saved; saved snapshot used as fallback). BDT conversion uses the existing
  rule (account rate, else client rate) via new `resolveAccountUsdRate()`.
- Client portal (Dashboard + Statement): **Amount Payable** (highlighted),
  **Outstanding** (was "Current Due (USD, approx.)"), **Available Ad Credit**
  (was "Total Remaining").
- Agency: Dashboard leads with **Net Receivable (USD)**, **Gross Receivable
  (USD)** (was "Total Outstanding Due"; BDT shown under it) and **Client
  Credit / Unused Ad Balance (USD)**; client detail page gets the same row;
  Clients list gets Gross receivable / Unused ad balance / Net receivable
  columns; the Client Due Report gets Gross Due, Unused Ad Balance, Net
  Receivable (BDT) and Net Receivable (USD), all in the CSV.
- Platform support view of an agency: same three columns, from saved
  snapshots only (that view never calls Meta).
- Negative net (owner decision): client sees Amount Payable $0 plus "Credit
  balance $X"; agency/platform see "Net Credit $X" / "Credit $X".
- Finance tab untouched (it shows billing/collections over time, no
  outstanding balance); Ledger / Payment Requests are per-transaction, out of
  scope as the spec suggested.

**Meta Due removed from the client portal** (owner request): the dashboard
card is gone and `listMyAccountsMetaRemainingFn` no longer sends Meta's
balance to client logins at all. Agency and platform still show Meta Due.

**Refresh now updates both portals: Meta figures are saved per account.**
Owner asked for the pool list's Refresh to bring current Remaining, limit and
due, and to update the platform AND agency portals. Migration 000056 adds a
display-only Meta snapshot to `ad_accounts` (`meta_amount_spent`,
`meta_spend_cap`, `meta_balance`, `meta_currency`, `meta_refreshed_at`).
`refreshMetaSnapshots()` (`src/server/meta/meta-snapshot.server.ts`) reads each
account straight from its Graph node, saves the snapshot and applies renames.
- Platform → Ad Account Pool: Refresh = `refreshPoolAccountsMetaFn` (replaces
  yesterday's read-only `listPoolAccountsMetaFn`). New **Spend cap** column
  next to Current limit, plus Remaining and Meta Due, all from the snapshot.
- Agency → Ad Accounts: Refresh = new `refreshAdAccountsMetaFn`; Remaining /
  Meta Due now read the same snapshot, so both portals always agree.
- Both lists show "Meta figures updated X ago" and refresh themselves once on
  open when the snapshot is missing or older than 10 minutes.
- `listUsableMetaAdAccountsFn` (agency clients pages) and the client portal's
  `listMyAccountsMetaRemainingFn` now read accounts directly too (the stale
  portfolio listing is left only for import and the daily cron); the former
  also saves the snapshot.
- Current limit is NOT taken from Meta (owner chose the spend-cap column over
  overwriting the limit): it still only changes through approved requests.
- Shared display logic in `src/lib/meta/snapshot.ts` (+ unit tests). Verified
  on staging with a throwaway granted pool account: both lists show identical
  figures in both themes and at phone width; with Meta unreachable, Refresh
  reports the failure and keeps the previous figures.

## 2026-10-04

**Platform → Ad Account Pool: new "Refresh" button and live Meta columns.**
The pool list showed only our stored data. It now has Remaining
(`spend_cap − amount_spent`) and Meta Due (Meta's own `balance`) columns,
loaded live from Meta for every linked pool account (USD accounts at or below
the low-balance / at or above the Meta-due threshold are shown in red, same
as the agency list). **Refresh** forces a fresh read from Meta (ignores the
2-minute cache), reloads the pool, and applies any rename made in Meta through
`syncPoolAccountNameFn` (audited in the holding agency's log). New read-only
`listPoolAccountsMetaFn` (`requirePlatformAdmin`): one portfolio listing for
all accounts, with a per-account fetch for any linked account the listing
doesn't return. Spend caps and limits are never changed by Refresh.

**Fixed (same day): pool list Meta Due didn't change on Refresh.** Reported by
the owner. Meta's portfolio listing (`owned_ad_accounts`/`client_ad_accounts`)
returns stale `amount_spent`/`balance`: checked live, 11 of the 36 platform
accounts lagged the direct per-account read (e.g. "DF IT - Random 4" balance
123.74 via the listing vs 121.75 direct). `listPoolAccountsMetaFn` now reads
every account directly through the new `fetchMetaAdAccounts()` (credentials
resolved once, 8 requests at a time; Meta's `?ids=` multi-lookup is deprecated
in v26+). Accounts Meta fails to return show "—" and Refresh says how many.

## 2026-10-03

**Fixed: "Fetch" on a platform pool account didn't pick up a rename made in
Meta.** Reported by the owner for ADA-0033 (lent to Arrow Solutions; Meta now
calls it "xRush Agency - Gopal Da 02", the panel still said "EkMatrik 001" — the
only mismatch of the 34 linked accounts). The agency's Fetch/Refresh apply
Meta's name, but the platform's pool account page only reloaded data, so for an
account another agency holds nothing renamed it until the daily 03:00 UTC sync.
New `syncPoolAccountNameFn` (`requirePlatformAdmin`): reads the live name from
Meta on the server (not from the browser) and applies it through the same
`syncAdAccountName()` the cron uses, audited as `AD_ACCOUNT_RENAMED` /
`META_MANUAL_SYNC` in the holding agency's log. Called by the page's Fetch only
when the names differ.

**CI: staging e2e runs no longer overlap.** PR #15's first CI run failed
"a broken token alerts once": the `main` run triggered by merging PR #14 ran its
e2e on staging at the same time, and the two share staging-wide state (the
platform Meta-token health row), so one run's alert suppressed the other's. The
e2e job is now in a global `staging-e2e` concurrency group — runs queue instead
of overlapping.

**CLAUDE.md trimmed from 3,714 lines (258 KB, ~65k tokens loaded into every
agent session) to ~235 lines (15 KB).** The feature-by-feature "Status" log and
the per-phase convention notes moved word for word to `docs/HISTORY.md`
(frozen; nothing deleted). CLAUDE.md now holds only what an agent needs every
time: working agreements, architecture (areas, tenancy, platform pool, scope
helper), the lasting domain rules and naming traps distilled from the log, the
framework gotchas, security rules and commands. Every file and function it
names was checked to still exist.

**Expected sign-in refusals no longer count as server errors.** Found right
after the email-change deploy: a used confirmation link was logged in
`app_errors` (and would have counted in the daily error digest) — and so were
wrong passwords, wrong 2FA codes and rate-limit messages since step 6. New
`UserError` (`src/lib/errors/user-error.ts`) for refusals the user caused and
can fix; `isExpectedError()` skips it. Used only for those refusals — Supabase
failures and "not found" stay real errors. The one production row created by
my own bad-link check was deleted.

**Self-service email change.** Security page gained a "Sign-in email" card:
new address + current password (checked like a password change, counts
toward the sign-in limit). Refused before anything is sent if the address is
the current one or already used by another account; sending is rate-limited
per target address (the reset limit, 3/hour) so nobody can flood someone
else's inbox. Supabase's **secure email change** sends a link to BOTH the old
and the new address; the email changes only after both are confirmed. Links
land on the new public `/confirm-email` page, which confirms only on a button
press (mail scanners open links and would otherwise use up the single-use
token) and verifies on a throwaway client whose session is ended at once, so
**confirming never signs anyone in** — the default link would have. Audited as
`EMAIL_CHANGE_REQUESTED` / `EMAIL_CHANGED`. The shared current-password check
moved to `password-check.service.ts`. New e2e spec `email-change.spec.ts`
(refusals, both-links rule, scanner-safe page, no session handed out, single
use, new address signs in and old doesn't). Also verified with a REAL email on
staging, read back over IMAP from the mailbox. Note: Supabase's admin
`generateLink` returns a wrong token for the new address (built from the old
one) — the e2e helper computes the real token instead, documented in
`e2e/support/seed.ts`.

**Auth emails now actually reach people (closes the SMTP item below).**
Production and staging Supabase send through the Hostinger mailbox
`no-reply@panel.xrush.online` (sender "Rush Tracker" / "Rush Tracker
(staging)", 30 emails/hour). Test reset email delivered. DKIM: the three
records had been added to the `xrush.online` zone as `….panel`, but
`panel.xrush.online` is its own DNS zone, so they were never served — added to
the right zone (append only, nothing else changed). The "Change email address"
template now links to `/confirm-email?token_hash=…` and the "email changed"
notice to the old address is on. Full setup in `docs/DEPLOYMENT-HOSTINGER.md`
§4.

**Account security (upgrade plan step 6, migration `20260723000055`).**
*Supabase Auth configuration (production + staging, via the Management API):*
public **signup was open** — anyone holding the public key could create an
account (it would land in xRush's organization as a CLIENT with no data
access); now disabled (all accounts are admin-created, which still works).
Checked first: all 15 production accounts are legitimate. The site URL was
`http://localhost:3000` with no allowed redirects, so **password-reset links
could never have worked** — now `https://panel.xrush.online`. Minimum password
length 6 → 8 (every form already required 8). *Incident:* the first production
signup probe ran before the setting had propagated and created one throwaway
account; it was deleted at once (no profile or audit rows left, back to 15
accounts) and re-checking used an existing email so nothing more could be
created. **Still open: no SMTP provider is configured** — Supabase's built-in
mailer only reaches the project's own team, so reset emails don't reach agency
staff or clients until one is set up.
*Two-factor sign-in (TOTP, Supabase MFA):* `SessionUser` gained `mfaEnrolled` /
`mfaVerified`; one rule (`securityGatePath()`) sends a half-signed-in account to
`/mfa` and a platform admin without 2FA to `/mfa/setup`, and **every server
guard enforces the same rule** (`AuthError('MFA_REQUIRED')`), so skipping the
page doesn't help. Only the setup/verify fns use the new `requireSignedIn()`.
**Mandatory for platform admins** (`MFA_REQUIRED_FOR_PLATFORM_ADMINS`), optional
for everyone else via the new **Security** page (user menu → Security: add or
remove authenticators, change password). Lost-phone recovery: "Reset two-factor
sign-in" on the agency Users page (needs `users.manage`), a client's Logins tab
(`clients.manage`) and the platform agency profile — never on yourself, audited
as `MFA_RESET` into the user's own organization.
*Rate limiting* (`auth_attempts`): sign-in and 2FA codes 5 failures per account
/ 30 per IP per 15 min; reset emails 3 per address / 10 per IP per hour (same
reply either way, nothing leaked). Needed because sign-in runs on the server,
so Supabase saw one IP for everyone. Client IP = last `X-Forwarded-For` hop.
Pruned to 7 days by the cron.
*Change password* checks the current password first on a throwaway session.
*Bug found by the new e2e test:* clicking Sign in before the page's JS loaded
made the browser submit the form natively as a GET — **email and password in
the URL** (history, server logs). Every credential page form now has
`method="post"`, with a regression test on the server-rendered HTML.
Tests: 13 new unit (gate rule, rate limits, IP parsing); 8 new e2e driving the
real UI (mandatory setup, turn on 2FA, code required and enforced, wrong code,
admin reset, lockout after 5 failures, change password). `npm test` 234/234,
e2e 37/37.

**Daily Meta sync was not running — fixed (no code change).** System health's
first day showed "No successful run recorded yet". Hostinger had **no cron
entries at all**: the job had only been running because the old Vercel
project's cron kept calling it, and it stopped when that did (last sign:
2026-10-02 03:38 UTC). Created the Hostinger cron (`0 3 * * *`, uid
`T9jasSyGe0`, `curl` with `CRON_SECRET` to `https://panel.xrush.online/api/cron/meta-sync`)
and ran the missed sync by hand: success, 36 pool accounts, platform token
valid, 0 errors — recorded as the first `cron_runs` row.

**Vercel retired.** `vercel.json` removed; README, `docs/DEPLOYMENT.md`,
`docs/DEPLOYMENT-HOSTINGER.md` and CLAUDE.md now name Hostinger as production
(the spec's original Vercel wording in `docs/PROJECT_SPEC.md` is left as the
owner's document). The Vercel project itself is deleted from the Vercel
dashboard by the owner. Note: `rush-tracker.vercel.app` is an unrelated Next.js
app, not this project.

**Leaked credentials rotated.** The Supabase access token pasted during setup
was revoked (verified 401) and replaced in `.env`. Staging moved to the new
publishable/secret API keys (`.env.test` + GitHub secrets, full suite and CI
green with them) and its legacy JWT `anon`/`service_role` keys were disabled —
the leaked ones now return 401 ("Legacy API keys are disabled"). Production
keys untouched.

**Monitoring (upgrade plan step 5, migration `20260723000054`).** Prompted by
the move from Vercel to Hostinger: the daily Meta sync used to be scheduled by
Vercel Cron, and the only evidence it still runs was an indirect digest
notification. Now:
- *Cron run log* (`cron_runs`): every `/api/cron/meta-sync` call records start,
  finish, status (`success`/`partial`/`failed`), a summary and who called it
  (host + user agent). A run is `partial` when any part fails — including one
  portfolio failing inside an otherwise-finished sync, which previously looked
  like success because `syncMetaAdAccounts()` reports per-portfolio failures in
  `skipped` instead of throwing. Failures alert platform admins (in-app + the
  platform Telegram bot). Runs kept 90 days.
- *Meta token health* (`integration_health`): each run (and a "Check now"
  button) asks Meta's `debug_token` about the platform token and every active
  agency's own token. Invalid, or expiring within 7 days, alerts the owner of
  that token (platform admins, or that agency's admins) **once per change of
  state**, not every day. A network failure is "couldn't check", never a false
  "invalid".
- *Server error log* (`app_errors`): a global server-function middleware
  (`src/start.ts` → `src/server/monitoring/error-capture.ts`) records any
  unexpected error with the function name, then rethrows it unchanged. Expected
  errors (auth, plan limits, validation, router redirects, Meta not connected)
  are skipped. The cron sends platform admins a daily count with the top
  messages when there were any. Kept 30 days.
- **Platform → System health** shows all three: a red "Stale" banner when no
  successful run for 26 h, token status per portfolio, and errors grouped by
  message.
All three tables: RLS on, zero policies, no foreign keys (a log write must never
fail, and logs outlive what they describe); monitoring writes never throw.
Three new Telegram event types (`meta.token_problem`, `system.cron_failed`,
`system.errors_digest`), mutable per chat like the rest. Verified on staging:
the middleware captures a real server-fn error, the cron records a `partial`
run against an invalid token, two runs produce exactly one token alert, and
the health page renders it; 16 new unit tests. `npm test` 221/221, e2e 29/29,
client bundle confirmed free of the service-role code.

**Subscription plans live in production.** Migration `20260723000053` applied
to production *before* merging PR #7 — the new code reads the plan tables when
adding clients/staff/ad accounts, so deploying it first would have broken those
paths. Verified after: 4 plans present, xRush Agency on Unlimited and billing
exempt, Arrow Solutions / xRush Digital on no plan (no limits), both new tables
RLS-on with zero policies; row counts for 18 tables, the client list and
per-client dues identical before and after. **Hosting note:** production runs
on Hostinger (pulls `main`). The Vercel check on PRs is a leftover integration
— its failure on PR #7 (while the same commit built cleanly with the Vercel
preset locally and in CI) has no effect on production; disconnect the Vercel
project if the red check is distracting.

---

## 2026-10-02

**Subscription plans with limits + agency payments ledger (upgrade plan step 4,
owner-approved design; migration `20260723000053`).** Four starting plans:
Basic ৳1,500 (5 active clients / 15 ad accounts / 2 staff logins), Standard
৳4,000 (20/60/5), Advance ৳8,000 (60/200/15) and Unlimited ৳15,000 (no limits)
— all editable from the new **Platform → Plans** page. xRush Agency is on
Unlimited and `billing_exempt`; agencies with no plan have no limits, so nothing
changed for anyone on the day this shipped.
*Limits are hard blocks on adding*, never removals: an agency at or over a limit
(e.g. after a downgrade) keeps everything and just can't add more. Enforced
server-side in one place (`src/server/subscription/plan-limits.service.ts`) and
called from every path that adds a countable thing — client create/edit/
reactivate, Meta import (checked as a whole batch), pool grant and account-
request fulfilment, staff create/reactivate, and the platform's "Add admin" /
admin reactivation. What counts: ACTIVE clients; owned + granted ad accounts;
ACTIVE ADMIN/SUPER_ADMIN profiles excluding platform operators. Accepted
limitation: check-then-insert isn't one transaction, so two simultaneous adds
can land one over — quotas, not money.
*Payments ledger* (`subscription_payments`): append-only, one row per payment
covering a period; "paid through" is derived from the latest period end, never
stored. Billing status (Paid / Overdue / No payment yet / Billing exempt / No
paid plan) shows as a badge on the organizations list and the agency profile's
new **Plan & billing** card (usage meters, Change plan, Record payment — period
prefilled to continue from the paid-through date, amount from the plan fee).
Overdue is a badge only; suspension stays manual. Agencies see their own plan,
usage and paid-through read-only on **Settings → Your plan**. Both new tables:
RLS on, zero policies (server layer only), payments cascade on agency delete so
offboarding still works. Plan changes and payments are audited into the
agency's own audit log.
Tests: 18 unit (limit maths, billing status, Dhaka business day, period
roll-over), 5 live (what counts toward each limit, refusal at the limit, payment
constraints), 4 e2e (plans page, change plan + record payment through the real
dialogs, agency's read-only view). Found and fixed in the e2e teardown: a
recorded payment's `recorded_by` blocked deleting the platform test user, so
teardown now removes subscription payments first. `npm test` 205/205, e2e
25/25, typecheck and build clean.

---

## 2026-10-01

**Staging-environment groundwork (upgrade plan step 1).** The three live-DB
integration tests (`pool-isolation`, `offboarding`, `usd-ledger`) each read
`.env` directly — i.e. production — and wrote real rows to it. They now share
`src/test/live-env.ts`, which reads only `.env.test` (or `SUPABASE_TEST_*` CI
variables), never `.env`, and throws if the test URL equals production's. With
no credentials the suites skip, so `npm test` stays green (109 passed, 30
skipped). Added `npm run test:live`, `.env.test.example`, gitignore entries,
and `docs/STAGING.md` (project creation, `supabase db push`, `proofs` bucket,
rules).

**Staging project created and verified.** `rush-tracker-staging`
(`coyqcoefivrgsfsmrncq`, ap-northeast-1) has all 48 migrations applied via
`supabase db push` and a private `proofs` bucket; `.env.test` points at it. The
CLI was re-linked to production afterwards (`supabase/.temp/project-ref` =
`fhrvtgizyhmxsduwxfwn`) — **always check the linked ref before a production
`db push`**. `npm run test:live`: 39/39. One test
(`pool-isolation` "xRush's own fleet") asserted that org zero already had
accounts, which only holds on production data; it now seeds its own pool
account and grant and cleans up. With `.env.test` present `npm test` runs the
live suites too: 139/139. `SUPABASE_ACCESS_TOKEN` stored in `.env` (gitignored).


**Permanent e2e suite + CI (upgrade plan step 2).** Playwright is now a dev
dependency (`npm run test:e2e`), no longer installed and removed per session.
`e2e/` seeds throwaway agencies/logins on STAGING, signs them in by password,
and checks: each role is kept inside its own area (`/platform`, `/agency`,
`/client`) and signed-out users go to login; agency A never sees agency B's
client or ad account (list screens and a direct by-id URL); a suspended agency
lands on the suspended page; every sidebar link of all three areas loads
without an uncaught error. 21/21 pass; teardown verified to leave zero rows on
staging and nothing on production. The dev server under test gets explicit
staging credentials plus inert Meta/Telegram/cron values, so the production
tokens in `.env` can't be reached. `.github/workflows/ci.yml` (new) runs on
push to `main` and every PR: `scripts/check-migrations.mjs` (name format,
duplicate versions), typecheck, build, `npm test`, then e2e; live/e2e steps
skip when the `SUPABASE_TEST_*` secrets are absent. CLAUDE.md gained a
"Working agreements" section (commit same day; never run destructive checks on
production; check the linked Supabase ref before `db push`). **Verified on GitHub
(PR #3):** unit + live-DB 139/139 and e2e 21/21, after two CI-only fixes — the
`SUPABASE_TEST_*` secrets were missing (e2e silently skips without them), and
the agency sidebar test needed a 5-minute budget because the dev server
compiles each route on first visit on a slow runner.


**SECURITY FIX — privileged database functions were callable with the public
anon key (migrations 000050–000052; applied to staging AND production, 2026-10-01).**
Found by the step-3 tenant-isolation audit. Every migration meant its RPCs to be
service_role-only (`revoke ... from public; grant ... to service_role`), but
Supabase's default privileges grant EXECUTE on every new `public` function to
`anon` and `authenticated` directly, and revoking from PUBLIC doesn't touch a
role's own grant. Confirmed by calling them with only the anon key (which ships
in the browser bundle): `reset_all_data(org)`, `approve_payment`,
`approve_limit_request`, `assign/release/transfer_ad_account`,
`create_adjustment`, `reverse_financial_transaction`, `submit_payment`,
`find_auth_user_by_email` (email -> user id) and the dashboard aggregates all
executed. `reset_all_data` wipes an agency's business data and org zero's id is
the fixed `00000000-0000-0000-0000-000000000001`, so xRush's data was one
unauthenticated request away from deletion. Production had the identical grants
(read-only ACL query: 28 functions executable by anon). No evidence of abuse was
looked for in this pass.
**Applied to production 2026-10-01** after a `--dry-run` showed exactly these
three pending: only the six RLS helpers remain executable by anon/authenticated,
`reset_all_data`/`approve_payment`/`find_auth_user_by_email` are service_role-only,
0 tables grant writes to either role, and a probe function created in a
rolled-back transaction came out locked. Verified WITHOUT calling any
destructive function on production (read-only ACL queries only). Data proof:
row counts for 23 tables, the client list and per-client dues were snapshotted
before and compared after — identical (7 clients, 152 ledger entries, 62
payments).
Fix: 000050 revokes EXECUTE from public/anon/authenticated on every `public`
function except the six read-only helpers RLS policies call (`current_org_id`,
`has_permission`, `is_admin`, `is_client_member`, `is_org_active`,
`is_platform_admin`); 000051 removes the *schema-scoped* default privilege entry
(000050's global revoke left it, so a function created afterwards was exposed
again — caught by creating a probe function and reading its ACL); 000052 revokes
INSERT/UPDATE/DELETE/TRUNCATE on all tables from anon/authenticated (RLS already
denied writes; this removes the dependency on it) and adds
`client_exposure_report()` (service_role only). All 33 `.rpc(` call sites go
through the service-role client, so the app is unaffected. New live test
`src/server/security/client-exposure.test.ts` asserts the real privileges: only
the six helpers exposed, no table writes, privileged RPCs return 42501 to anon
and to a signed-in user. Staging: 149/149 tests, e2e 21/21.


**Tenant-isolation sweep finished (upgrade plan step 3).** Beyond the privilege
lockdown above: (1) audited every `public` function body that compares an
organization id — all nine IDOR guards compare against `NOT NULL` columns
(`limit_requests`, `payments`, `ledger_entries`, `clients`), and
assign/release/transfer use the NULL-safe `org_can_use_ad_account`, so the
earlier pool-account bug class has no other instance. **Residual, accepted:**
those guards use `<>`, so a NULL `p_organization_id` would skip them; the
functions are service_role-only now and every caller passes a non-null
`actor.organizationId`, so it isn't reachable — switch to `IS DISTINCT FROM`
if these functions are ever rewritten. (2) New live test
`src/server/security/rls-isolation.test.ts` (33 tests): seeds two agencies, each
with an admin, a client login and rows in 15 tables, then reads every table
through the anon key as each user. Asserts each admin sees its own rows (so a
blanket-deny can't pass) and none of the other agency's, a client login sees
only its own client's money rows, and no tenant user can read
`app_settings`/`platform_settings`/`organizations`. 33/33 on staging; teardown
leaves nothing. Not covered (need long FK chains to seed): `limit_requests`,
`ad_account_assignments`.

---

## 2026-09-28

**Two genuinely missing pieces added on top of the multi-role Telegram system
(not a rebuild — see the note below on why).** Migration `20260723000049`
applied to the live project and verified: `telegram_notification_mutes` exists,
`notification_events.status` now also accepts `skipped_preference_off`.

*Per-chat notification preferences.* Each connected Telegram chat can now mute
individual event types without disconnecting — a new **Preferences** button
next to **Disconnect** on every chat row in the Telegram card (Platform/Agency
Settings, Client Profile). `telegram_notification_mutes` is a mute list, not a
preference row per event type: absence of a row means enabled, so nothing had
to be pre-populated for every existing connection. `notifyTelegram()` checks it
with one batched query per event (not one per subscriber) right before
delivery and logs `skipped_preference_off` instead of sending when muted — the
chat stays connected either way. The event-type catalog
(`src/lib/telegram/event-types.ts`) is a fixed list in code, not a database
table: every event type is already tied to a specific `notifyTelegram()` call
site, so a second, editable copy of "what events exist" would just be a second
place to drift out of sync with the first.

*Platform → Notifications.* A new page (`/platform/notifications`) lists
`notification_events` — every send attempt, not just successes — filterable by
status, with connected-chat counts by role at the top. Read-only; connecting
and disconnecting stays where it already was, in each portal's own Settings.

**Why not the full rebuild that was asked for**: the request that prompted
this (a "centralized, role-based Telegram Notification System" spec) turned
out to describe rebuilding what had just been merged the day before — new
tables duplicating `telegram_subscriptions`/`notification_events`, a new
central dispatcher duplicating `notifyTelegram()`, and a different connect
flow (email + in-chat OTP) in place of the working `/start` deep-link tokens.
It also assumed six roles (`platform_owner`/`platform_admin`/`agency_owner`/
`agency_admin`/`agency_staff`/`client`) that don't exist here — the real model
is three (`SUPER_ADMIN`/`ADMIN`/`CLIENT`) plus a separate `is_platform_admin`
flag. Flagged both mismatches (the spec's own text asked to confirm rather
than guess on exactly these two points) and got a direct answer: keep the
working system, add only what it was actually missing. `npm test`: 136/136.

**Split into two bots: a shared one (agency + client, unchanged) and a new,
separate platform-only bot.** Prompted by the platform admin's personal
Telegram account hitting Telegram's own "restricted access" block on the
shared bot — confirmed via `@SpamBot` etc. to be an account-side restriction,
not a code problem, but the owner's call was to stop depending on any one
personal account entirely and give the platform its own dedicated bot.

`TELEGRAM_PLATFORM_BOT_TOKEN` is a new, independent env var — the platform
bot works with no shared bot configured and vice versa. `botKindFor()`
(`src/lib/telegram/recipients.ts`) derives which bot a recipient type talks
to (`platform_admin` → platform bot, `agency`/`client` → shared bot,
structurally, not by config); every function that touches the Bot API
(`telegramApi`, `sendTelegramText`, `getBotUsername`, `deliver`) now takes or
derives that kind rather than reading one global token.

New webhook route `/api/telegram/webhook/platform` for the platform bot,
alongside the existing `/api/telegram/webhook` for the shared one — same
`TELEGRAM_WEBHOOK_SECRET` for both (the URL tells them apart, not the
secret). `handleTelegramUpdate()` takes the bot kind and refuses a `/start`
token minted for the other bot instead of silently creating a subscription
that could never actually receive anything (Telegram requires replying
through the same bot that received the message — a chat_id reached via one
bot means nothing to the other). `deactivateChat()` and the supergroup
migration handler are now scoped to only the recipient types a given bot
could own too: a private chat's `chat.id` is the same numeric value
regardless of which bot it's talking to, so an unscoped update could
otherwise deactivate the OTHER bot's subscription for the same person.

Platform Settings now shows two "Telegram bot" diagnostics cards, one per
bot, each with its own Register webhook action and its own linked-chat
counts scoped to only the recipient types that bot serves. `npm test`:
139/139 (3 new for the bot-kind routing).

---

## 2026-09-27

**Migrations `000046` and `000047` applied to the live project**, via
`supabase db push` after reading both in full. `000046`'s reversal netting was
checked against `reverse_financial_transaction` first (reversal rows copy the
original's positive `usd_amount` and point at it by id, and are
duplicate-guarded, so nothing is subtracted twice). Verified directly
afterwards: `telegram_subscriptions`, `telegram_link_requests` and
`notification_events` exist and return nothing to the anon key; Gopal (CL-0086)
now shows `total_approved_usd` $280 instead of the double-counted $560, with due
unchanged at ৳0. Migration history is in sync through `000047`.

**Dropped the superseded per-user Telegram tables** (`user_telegram_links`,
`telegram_link_tokens`, from `000045`) with migration `000048`, applied and
verified. Both were confirmed empty and unreferenced by any code first; plain
`DROP` with no `CASCADE`, so a hidden dependency would have failed the migration
rather than been removed with it. The multi-role tables from `000047` are
untouched.

---

## 2026-09-26

**Multi-role Telegram notifications — one bot, per-recipient chats (Phases
B–D of the Telegram spec, most of E). Migration `20260723000047` written, NOT
YET APPLIED — see the blocker below.**

*Outage diagnosis (Phase A).* The old integration had no webhook and no
polling: `sendTelegramMessage()` POSTed to one env-configured
`TELEGRAM_CHAT_ID`, and a failure was only a `console.error`. Nothing in the
code path had regressed, so the outage is operational (env var missing on
Vercel, revoked token, or the chat upgraded to a supergroup — which changes
its id and 400s every send). Could not be confirmed from here: no Telegram
credentials locally, no Vercel CLI. The new design surfaces all three on the
platform Settings page and self-heals the supergroup case.

*Cross-tenant leak fixed.* `createLimitRequestFn` sent **every agency's**
limit requests into xRush's single chat. Every Telegram message is now
addressed to exactly the agency, client, or (broadcast) platform admins the
event belongs to.

*Schema.* `telegram_subscriptions` (recipient_type + recipient_id as the spec
asks, plus typed FK columns tied to it by a CHECK so offboarding / "Clear all
data" / client deletion cascade), `telegram_link_requests` (single-use,
15-minute, SHA-256-hashed /start tokens) and `notification_events` (every
send, skip and failure with Telegram's raw response). All three RLS-on, zero
policies.

*Linking.* `/api/telegram/webhook` (secret-token header, constant-time
compare) consumes `/start <token>` from a DM or `/start@Bot <token>` from a
group, atomically, then confirms in the chat. Bot removed/blocked (403 or a
`my_chat_member` update) deactivates the subscription; a supergroup migration
follows the new chat id. A "Telegram" card on Platform Settings, agency
Settings (`integrations.manage`) and the client Profile page connects,
disconnects and sends a test message. Platform Settings also gains a **Telegram
bot** card: token/secret status, webhook URL vs. this deployment,
`getWebhookInfo`'s last error, per-type chat counts, recent failed sends,
**Register webhook**, and **Import legacy chat** (turns `TELEGRAM_CHAT_ID`
into xRush Agency's agency chat so it keeps receiving).

*Events wired* (all alongside the existing in-app notification, none
replacing it): platform ← agency requests an ad account, agency sends a limit
request for platform review, alerts on ungranted pool accounts; agency ←
client limit request, client payment submitted, platform approved/rejected an
escalated limit request, platform fulfilled/declined an ad account request,
pool account granted/withdrawn, Meta disabled/low-balance on its accounts
(now **every** agency, routed to the grant holder — the org-zero-only gate
existed only because there was one shared chat); client ← limit request
approved / rejected / forwarded for review, payment approved / rejected.
Not wired because the features don't exist yet: pool running low, agency
payments/overdue to the platform, subscription expiry, funding applied.

*Blocker — not applied.* The live project has migrations
**000041–000045 that exist nowhere in this repo** (not on origin, not on this
machine). They created an empty `telegram_link_tokens` + `user_telegram_links`
pair (per-user linking) and `usd_purchases`/`usd_sales`/`usd_sources`. The
token table here was renamed to avoid colliding with them, but `supabase db
push` will refuse to run until those five are pulled into the repo or
repaired, and the untracked `000046` would be pushed alongside. Owner call.

*Update, same day:* recovered all five with `supabase migration fetch` (run in
a scratch copy; the fetched 001–040 were confirmed identical to ours first)
and added them to `supabase/migrations/` — history is back in sync, only 000046
and 000047 pending. Only the SQL was recoverable: the app code that uses those
tables (platform USD stock ledger / Finance & Accounts, per-user Telegram) is in
no copy of this repo.

New env: `TELEGRAM_WEBHOOK_SECRET` (docs/DEPLOYMENT.md). `npm test` 87/87 (4
new), typecheck and build clean.

*Update, same day: the "app code not recoverable" call was wrong — found and
reintegrated.* The Platform USD/BDT stock ledger ("Finance & Accounts",
migrations 000041–000044) and the per-user Telegram design (000045) both had
working app code sitting uncommitted on a different machine running this
project. Branched this Telegram work onto `telegram-notifications-integrated`
and layered the recovered Finance feature on top (`finance.fns.ts`,
`src/lib/finance/`, the Finance dialogs/route/schema, and the `UsdSource` /
`UsdPurchase` / `UsdSale` / `UsdStockSummary` / `AgencyUsdSummaryRow` /
`AgencyLimitApproval` domain types) — zero overlap with the Telegram files, so
it applied cleanly. New "Finance & Accounts" item in the platform nav. The
recovered per-user Telegram *app* code was left out on purpose: this
multi-role design replaces it outright, so reviving it would just reintroduce
the single-chat leak this whole change fixes. Also added the one small gap
found while merging: `sendLimitRequestToPlatformFn` had a Telegram message to
the platform but no in-app bell, so a platform admin with no chat linked had
no notification at all — added the matching `notifyPlatformAdmins()` call.
`npm test` 131/131 (Finance's live-DB tests ran for real against the project),
typecheck and build clean. Sitting on `telegram-notifications-integrated`,
not on `main` — awaiting review before merge.

---

## 2026-09-20

**Six more payment methods in the client "Make a payment" dialog, no migration.**
Added Brac Bank, DBBL, IBBL, UCB, City Bank and EBL to `PAYMENT_METHODS`
(`src/schemas/payment.ts`), listed first — at the top of the dropdown, in the
order given — with the existing methods after them in their original order.
The preselected default is now UCB (was bKash), set in `pay-dialog.tsx` in
both the initial state and the reset that runs each time the dialog opens, so
it holds on every open rather than only the first. The field is now labelled
"Send to" instead of "Method" everywhere it appears: the payment dialog, the
client payment history, the agency payment list and detail page, and the
payments report (whose column header is also the CSV export's header).

The **Amount (BDT)** field in that dialog now opens empty with an "Enter
amount" placeholder instead of being pre-filled with the whole outstanding due
(a pre-filled full amount nudged clients toward paying everything and had to be
deleted before typing a partial one). Submit stays disabled until a valid
amount and a proof are both present, and the over-limit error still only
appears once something has been typed. When the dialog is opened from a
specific **payment request** it still pre-fills that request's amount — an
explicit figure the agency asked for, not a guess. Also dropped `outstanding`
from the dialog's open-effect dependencies: it is no longer read there, and
leaving it would have wiped a half-typed payment if the due refetched.

**Verified in a real browser** (temporary Playwright + magic-link, removed
after, lockfile hashes byte-identical) as the client login with ৳39,000 due:
amount empty, placeholder present, "Send to" label, UCB preselected, Submit
disabled while empty, over-limit error shown for 99,999,999 and cleared for
100, dropdown order banks-first, reopening resets the amount to empty, and the
"Send to" header on the client payment history and the agency payments list.
Nothing was submitted. 13/13 checks. The list is defined once
and read by both the dialog and the server-side zod enum, so the two cannot
disagree. `payments.payment_method` is a plain text column with no constraint,
so no migration was needed and existing payments keep whatever they were saved
with. "Bank Transfer" was kept as the generic option rather than removed.
`npm test` 83/83, typecheck clean.

---

## 2026-09-19

**Agency-initiated "Request Ad Account" (spec §4.4) — done, pending owner
review. Migration `20260723000040` — confirmed applied to the live project.**

The spec was pasted again with one genuinely new piece: an agency asking the
platform for a NEW pool account (no client, no existing ad account involved).
Everything else in it was already built (§4.3 limit-request routing, the
spend-cap lock, the platform detail page, the pool + grants).

**What it does**: an agency user with `ad_accounts.manage` clicks **Request
Ad Account** on `/agency/ad-accounts`, writes one free-text note, and it goes
straight to the platform — there is no agency-review step because the agency
is the requester. Platform admins are notified, work it on the new
**Account Requests** page (`/platform/account-requests`), and either **Assign
account** (pick an unassigned, non-deactivated pool account) or **Decline**
with a reason. Assigning is the same act as the pool panel's manual Grant,
plus closing the request; the agency sees the outcome in a new "Ad account
requests" card on its Ad Accounts page and gets an in-app notification.

**Mapped onto this codebase, not copied from the spec**: the spec's shared
`ad_account_requests` table (three `request_type`s) collapses here, because a
client's limit request already lives in `limit_requests` with its own approval
RPCs. So the new table, `platform_account_requests` (`AAR-000N` codes), holds
only the type that had no home. `agencies`/`requesting_agency_id` are
`organization_id`; fulfilment reuses `platform_account_grants`. `status` is
text + CHECK, not an enum — a new enum value can't be used in the transaction
that adds it, and nothing here needs the enum.

**Decisions made on the spec's §9 open questions, flagged so they can be
overruled**: an agency may withdraw its own PENDING request (built — small,
and a request that can never be taken back is worse); several pending
requests at once are allowed; fulfilment is one at a time, no bulk assign.

**Design points worth keeping**:
- Fulfilling **claims the request first** (conditional `PENDING → FULFILLED`
  update), then grants, and undoes the claim if the grant fails. Grant-first
  would leave a granted account behind a still-PENDING request if the second
  write failed, and two platform admins could both pass a plain status check.
- The grant logic was extracted from `grantPoolAccountFn` into
  `pool-grant.service.ts` so the manual Grant and fulfilment can't drift. A
  plain service module (not an export from a `.fns.ts`) for the same
  import-protection reason as `limit-request-approval.service.ts`.
- Request decisions are audited into the **requesting agency's**
  organization, so the agency sees what the platform decided in its own Audit
  Log (same principle as "View agency data"). The grant itself keeps its
  existing audit row in the platform's organization.
- `notifyPlatformAdmins()` is new — platform admins had no notification path
  before. Recipients are grouped by their own home organization since
  `notifications.organization_id` is NOT NULL.
- `platform_account_requests` is in `OFFBOARD_ORDER`. Its `requested_by` is a
  NO ACTION FK to `auth.users`, so it must be cleared before the agency's
  logins are deleted; cascading from the organization row is too late.

**Ordering constraint, worth remembering: the migration must be applied BEFORE
this code is deployed.** `deleteOrganizationFn` now clears
`platform_account_requests`; against a database without the table, deleting an
agency fails with "Failed clearing platform_account_requests". The live-DB
`offboarding.test.ts` caught exactly this while the migration was pending (4
tests failed, 79/83). The first thing seen in the browser while it was pending
was the platform queue's own error state — "Could not find the table
'public.platform_account_requests' in the schema cache" — which is what
prompted applying it.

Also fixed: the notification bell's "View all" link pointed platform admins at
`/client/notifications`, which bounces them straight back (their stored role is
CLIENT). Now hidden for platform admins, who newly receive notifications.

**Verified end to end against production** (temporary Playwright + magic-link,
a throwaway agency + super admin + pool accounts, all removed afterwards;
lockfile hashes byte-identical): 33 checks, all passing — agency submits
through the real dialog; the row lands PENDING with an `AAR-` code scoped to
the agency; the audit row lands in the AGENCY's organization; the platform
admin is notified; the platform queue shows it with agency name and notes; the
Assign dialog offers only an unassigned, active account (a deactivated one and
one held by another agency are hidden); assigning marks it FULFILLED, grants
the account to the requesting agency (`granted_by` recorded), writes the
decision audit into the agency's org and the grant audit into the platform's,
and notifies the agency, whose Ad Accounts page then shows the assignment link
and the account itself; Decline blocks an empty reason and the agency sees
"Declined: <reason>"; Withdraw cancels and drops it from the platform's Pending
list. Edge cases through the real server fns: an already-FULFILLED request is
refused; a deactivated account is refused with the request untouched; an
account already held by xRush is refused naming the holder AND the claim is
undone (clean PENDING, no second grant); an agency admin is refused on both
platform fns; another agency cannot withdraw this agency's request and its own
list contains none of them; and two concurrent fulfilments of one request with
different accounts resolve to exactly one winner and exactly one grant.
`npm test` 83/83 (the 4 offboarding tests pass now), typecheck and build clean.
Also validated the SQL in PGlite before applying (constraints, `set null` on
account delete, cascade on organization delete). The refactored manual Grant
was regression-checked too.

**One harness false-positive worth recording**: the first isolation check
"passed" only because the second agency's page had never navigated, so the call
failed on module resolution rather than being refused by the server. Caught by
reading the returned message instead of trusting the PASS; the check now
requires the server's own refusal text.

---

---

## 2026-09-16

**Limit requests on platform-assigned accounts now route through the agency
to the platform for approval (spec §4.3). Migrations `20260723000038` and
`20260723000039` — confirmed applied to the live project.**

Requested as the next slice of the "Mother Platform Account Control" spec,
confirmed via a clarifying question first (a bare "okay" was ambiguous —
this is a real behavioral change to how every one of xRush's 34 live
accounts' limit requests gets approved, so it wasn't assumed).

**What changes**: for a request against a `platform_assigned` account, the
agency can no longer approve it directly at all — only reject it outright, or
send it to the platform for review. Approving it (and setting the amount and
rate) becomes the platform's call; agency-owned accounts are completely
unaffected, and keep working exactly as they do today.

New `limit_requests.status` value `PENDING_PLATFORM_REVIEW` (added in its own
migration first — Postgres won't let a new enum value be used in the same
transaction that creates it) plus two new columns, `sent_to_platform_at` /
`sent_to_platform_by`. The one-pending-per-account unique index now covers
both in-flight statuses, so a client still can't submit a second request
while the first is awaiting platform review.

**Gated the same way `canMutateSpendCap()` already gates the direct-edit
lock** — `ad_accounts.is_platform`, not a copy of that flag on the request
itself. `approveLimitRequestFn` (agency) now refuses outright when the
account is platform-assigned; a new `sendLimitRequestToPlatformFn` is the
agency's alternative action, and a new `server/platform/limit-requests.fns.ts`
(`listPlatformLimitRequestsFn` / `getPlatformLimitRequestFn` /
`approvePlatformLimitRequestFn` / `rejectPlatformLimitRequestFn` /
`rebasePlatformLimitRequestFn` / `getPlatformLimitProofUrlFn`) is where the
platform actually reviews and decides — all `requirePlatformAdmin`, scoped
across every agency, not by organization.

**The platform's approval calls the exact same `approve_limit_request` RPC**
the agency's own approval always has — same ledger debit, same prepaid/
partial auto-payment, same stale-baseline guard — just with
`p_organization_id` resolved from the request's own client/agency rather than
the caller's own org (a platform admin has no agency of their own). Both
migrations widen that RPC's (and `rebase_limit_request`'s) status check to
accept `PENDING_PLATFORM_REVIEW` as an alternative starting point — they
don't need to know about `is_platform` at all, since the TS layer above never
calls them for the wrong combination.

Everything downstream of approval (linking the client's payment proof,
notifying the client, pushing the new cap to Meta) is identical either way —
factored into a shared `finishLimitRequestApproval()`. **That factoring
caused a real build failure, caught before shipping**: a plain helper
function that touches a `.server.ts` import is only safe to leave in a
`.fns.ts` file if every call site is confined to that same file's
`createServerFn().handler()` bodies, which get specially stripped from the
client bundle. The moment a second `.fns.ts` file imported it by name, the
bundler could no longer prove it was dead code, so its body — and the
`getSupabaseAdminClient()` call inside it — survived into the client bundle,
and the import-protection plugin correctly refused the build. Same root cause
as this file's own documented `ReturnType<typeof getSupabaseAdminClient>`
gotcha, just triggered by a function instead of a type alias. Fixed by moving
`finishLimitRequestApproval` and `proofPathForRequest` into a plain
`limit-request-approval.service.ts` — the same shape `audit.service.ts` and
`notification.service.ts` already use for exactly this reason.

UI: the agency's approval page swaps the amount/rate form for a plain
Reject-or-Send-to-Platform card on a platform-assigned account's pending
request, and shows a read-only "awaiting platform review" card once sent — no
rebase or approve controls remain on the agency's side past that point. New
`/platform/limit-requests` (list, defaults to the actionable "Awaiting
Review" tab) and `/platform/limit-requests/$requestId` (review — full
approve/reject/rebase form, proof viewer, same as the agency's own screen)
mirror the agency's pages, with an added Agency column/row since requests
here span every organization. New `PENDING_PLATFORM_REVIEW` `StatusBadge`
color (indigo) so the state reads clearly everywhere it's shown, including
the client's own portal list (no code change needed there — it already
renders whatever status comes back, and the existing Cancel button already
only shows for literal `PENDING`, so a client correctly can't cancel a
request once it's under platform review).

**Verified live against the real production database** (temporary Playwright
+ magic-link session, removed after; `package-lock.json`'s only diff is the
pre-existing `engines` field npm syncs in from `package.json`, unrelated to
Playwright) — against a real, currently-pending request (`LR-000060`, a
prepaid $100 request on `ADA-0018 "xRush Agency - Azalyn"`, a platform-assigned
account): the agency's own approval page correctly shows the new
Reject/Send-to-Platform card with no amount/rate inputs, confirmed against the
real request rather than a synthetic one. The platform's own `/platform/
limit-requests` nav item and pages render correctly and error-free.

**Update, same day: both migrations applied and re-verified.** Initially
reported as blocked — no `SUPABASE_ACCESS_TOKEN` was available in this dev
environment, and this was confirmed directly rather than assumed (the live
database was missing `sent_to_platform_at`, `42703: column does not exist`,
while the underlying query logic was independently proven correct by running
the same SELECT with that column left out of the `ORDER BY`). The owner
supplied an access token; `supabase migration list` reported both already
applied, which was **not** trusted at face value (this project's own history
has a case of the CLI's bookkeeping table drifting from reality) — confirmed
against the real schema instead: `sent_to_platform_at`/`sent_to_platform_by`
both queryable, `PENDING_PLATFORM_REVIEW` accepted as a real status value,
and the live `LR-000060` unaffected (`status: 'PENDING'`,
`sent_to_platform_at: null`, exactly as before). Re-ran the browser
verification against the now-real schema: `/platform/limit-requests`'s
"Awaiting Review" tab loads cleanly (0 results — nothing escalated yet), and
"Not Yet Sent" correctly lists the real `LR-000060` with its agency
("xRush Agency") in the new Agency column. Nothing was actually sent to the
platform or approved/rejected — that's a real decision on a real client
request, left to the owner rather than exercised as part of verification.
`npm test` 83/83, typecheck and build clean throughout.

---

**Pool account detail page on `/platform/ad-accounts` — Rename, Edit
details, Activate/Deactivate, Grant/Revoke, and a persistent Meta live data
card.**

Requested as "shift ad account details page, rename and other things and
also live data" — the platform panel had only the flat pool list (row
dropdown + on-demand dialogs), never a real detail page the way the agency
side has one. `/platform/ad-accounts/$accountId` mirrors that agency page's
structure (header actions, status banner, Overview / Assignment History /
Usage tabs) for a pool account instead.

Six new `requirePlatformAdmin`-gated fns in `pool.fns.ts` — `getPoolAccountFn`,
`renamePoolAccountFn`, `updatePoolAccountDetailsFn`, `setPoolAccountStatusFn`,
`listPoolAccountHistoryFn`, `listPoolAccountUsageFn` — literal platform
counterparts of `getAdAccountFn`/`renameAdAccountFn`/`updateAdAccountFn`/
`setAdAccountStatusFn`/`listAssignmentHistoryFn`/`listAdAccountUsageFn`, same
split rationale as the spend-cap fns from the entry two days ago: `is_platform
= true` only, no organization check, since a platform admin manages the whole
pool account regardless of who currently holds the grant. The history/usage
fns are deliberately **not** organization-scoped either — the entire point is
seeing an account's full history across every agency that has ever held it,
not just the current holder. Schemas (`adAccountRenameSchema` etc.) are reused
as-is from `schemas/ad-account.ts` since none of them depend on an
organization.

New `PoolRenameDialog` / `PoolEditDialog`
(`components/platform/ad-accounts/pool-account-dialogs.tsx`) — near-duplicates
of the agency's `RenameDialog`/`AccountEditDialog` calling the new pool fns
and invalidating `platform-pool-accounts`/`pool-account` instead of
`ad-accounts`/`ad-account`. The already-shipped `PoolSpendCapDialog` is reused
as-is for "Edit spend cap" on the new page rather than building a third
variant.

The persistent "Meta live data" card is new (previously only reachable via a
dialog on the list page) — same fields and low-balance red styling as the
agency page's card, auto-fetched via the existing `fetchPoolAccountMetaFn`.
Grant/Revoke moved onto the detail page's header dropdown too (reusing the
existing `grantPoolAccountFn`/`RevokeGrantDialog`), so the page now has full
parity with the list row's actions plus Rename/Edit/Activate-Deactivate/
tabs the list never had.

`RevokeGrantDialog` gained one more query invalidation
(`['pool-account', id]`) so a revoke made from the detail page updates
"Assigned agency" immediately rather than only on the next full reload — a
one-line addition, harmless on the list page where that key doesn't exist.

**Verified live** against the real production database (temporary Playwright
+ magic-link session, removed after, package-lock diff is only the
pre-existing `engines` field npm filled in from `package.json`, unrelated to
Playwright): opened a real linked account (`ADA-0003 "DF IT Random 01"`) and
got genuine live Meta data ($4,450.00 cap / $4,359.57 spent) on both the
persistent card and the "Edit spend cap" dialog opened from it; confirmed
"Assigned agency" links to xRush Agency; confirmed the header dropdown shows
Rename/Edit details/Deactivate/Revoke; opened Rename and confirmed it
prefilled the real account name, then cancelled with nothing saved; confirmed
tabs show real counts (Assignment History (1), Usage (1)). Confirmed the
negative case too: xRush's own agency admin hitting the new URL directly
still redirects to `/agency`. Zero console errors. `npm test` 83/83,
typecheck and build clean.

**Header now shows the agency name next to "Admin"/"Client Portal", no
migration.** Reported from a screenshot: the header only ever said "Rush
Tracker Admin" with nothing naming which agency's data is on screen — no
longer enough now that several real agencies exist side by side
(xRush Agency, Arrow Solutions, xRush Digital).

`SessionUser` gained `organizationName`, resolved in `loadSessionUser()`
(`auth.fns.ts`) from the same `organizations` row already queried for
`subscription_status` — one extra selected column, no new query. Agency
area label is now `Admin · {organizationName}`; the client portal's is now
`Client Portal · {organizationName}` (or `{clientName} · Client Portal ·
{organizationName}` for a login with more than one active membership,
extending the existing client-switcher label rather than replacing it). For
a CLIENT user this is the agency that manages them, not their own client
company — the same `organization_id` every client's data is already scoped
by.

Verified live against real accounts of both roles (temporary Playwright +
magic-link session, removed after — `package.json`/`package-lock.json`
hashes confirmed byte-identical before and after): an agency ADMIN
(`test@gmail.com`, xRush Agency) shows "Admin · xRush Agency"; a CLIENT
login (`kikiandcocobaby@gmail.com`, also under xRush Agency) shows "Client
Portal · xRush Agency". Zero console errors either side. `npm test` 83/83,
typecheck and build clean.

---

## 2026-09-15

**Platform-side Meta spend-cap controls added — closes the gap the entry below
left open.**

Requested as "shift editing options in the platform manager." Without this,
the 3 actions just locked to platform admins (see the entry directly below)
had nowhere to be performed at all.

New `updatePoolAccountSpendCapFn` / `applyPoolAccountSpendCapFn` /
`retryPoolAccountSpendCapSyncFn` / `fetchPoolAccountMetaFn`
(`src/server/platform/pool.fns.ts`), all `requirePlatformAdmin`. **Deliberately
NOT scoped by grant**, unlike every agency-side ad-account fn — these check
only `is_platform = true`, nothing else, since a platform admin manages the
whole pool regardless of who currently holds a grant. Kept as literal
near-duplicates of the agency-side handlers rather than one shared helper — the
one line that differs (an organization check vs. none) is the entire point of
the split, and folding it in would have obscured that.

Audit rows land in whichever agency currently holds the grant
(`operatingOrganizationId()`, the same helper the cron already used for this)
— same transparency principle as the platform's "View agency data" screen: the
holder sees a platform-made change in its own audit log.

UI: new `PoolSpendCapDialog` (`src/components/platform/ad-accounts/`) —
combines the agency side's two separate dialogs (fetch+apply, edit) into one,
since a pool account has no detail page with tabs to spread them across. Wired
into `/platform/ad-accounts`'s row dropdown as "Meta spend cap", plus a
conditional "Retry sync" item and a `TriangleAlert` next to Current limit when
`meta_sync_pending`.

**Verified live, including the path with no natural test case.** Opened the
dialog on a real granted account (`ADA-0001`) and got real Meta data
($11,100.00 cap / $11,070.40 spent). Since 0 of the 34 live accounts are
`meta_sync_pending` today, temporarily flagged that same account to exercise
"Retry sync" for real — the warning icon rendered, the retry correctly
resolved it against live Meta data with no Meta write (already in sync), and
the account was confirmed back to its exact original state
(`meta_sync_pending: false`, `meta_sync_error: null`,
`current_limit_usd: 11100`) immediately after. Confirmed the negative case
too: xRush's own agency admin still redirects to `/agency` when hitting
`/platform/ad-accounts` directly. `npm test` 83/83, typecheck and build clean.

---

**Manual Meta spend-cap actions restricted to the platform, on
platform-assigned accounts only.**

First slice of the "Mother Platform Account Control" spec the owner pasted for
review. Checked every table it proposed against the live schema before writing
anything — all 11 were missing, because the concepts already exist here under
different names (`organizations`, `is_platform_admin`, `ad_accounts.is_platform`
+ `platform_account_grants`, `payments` + `ledger_entries`). This is the one
genuinely new rule the spec asked for, not a rename of existing machinery.

**The scope decision was confirmed via `AskUserQuestion`, not guessed.**
Locking ALL writes on a platform-assigned account (the spec's literal
pseudocode) would have stopped xRush editing any of its own 34 accounts the
day this shipped, since 100% of them are currently platform-assigned. So the
lock is narrow: only the 3 actions that reach or pull from the account's own
Meta connection — `updateMetaSpendCapFn` (push), `applyMetaSpendCapFn` (pull),
and `retryMetaSpendCapSyncFn` — now require `isPlatformAdmin`. Rename, status
change, assign/release/transfer, limit-request approval, and viewing live Meta
data (Remaining, Meta Due) are unchanged for every account an agency holds,
owned or granted.

New `canMutateSpendCap(account, actor)`
(`src/lib/meta/credential-scope.ts`, 6 new unit tests):
`!account.is_platform || actor.isPlatformAdmin`. **Deliberately does NOT gate**
`syncAndPersistAdAccountSpendCap`, the automatic sync called from inside
`approve_limit_request` with no actor (confirmed zero diff on
`spend-cap-sync.server.ts` and `limit-request.fns.ts`) — that stays fully
agency-controlled, since it's the side effect of an agency approving its own
client's limit request, not a manual platform-only action.

UI: the ad account detail page's "Edit spend cap" button and out-of-sync
"Retry sync" banner both swap to a "Managed by the platform" note when locked;
`MetaFetchDialog` gained a `canApplySpendCap` prop that does the same to "Apply
as current limit" while leaving the read-only fetch itself untouched.

Verified live against a real granted account (`ADA-0001`, held by xRush):
"Edit spend cap" hidden with the note; "Fetch from Meta" still returns real
Meta data (spend $11,068.21 / cap $11,100.00, proving the read path is
untouched) but "Apply as current limit" is replaced with the note; the actions
menu still shows Rename/Edit details/Fetch from Meta/Deactivate/Release
exactly as before. `npm test` 83/83.

---

**Removed "New account" from the agency ad accounts page.**

Requested: the option isn't needed. Ad accounts now reach an agency either by
grant from the platform pool or by "Import from Meta" — typing one in by hand
was the redundant third path. Removed the header button, its dialog state, and
the `AccountCreateDialog` component itself (267 lines), which nothing else used.

`AccountEditDialog`, `AccountRenameDialog` and `TransferDialog` live in the same
file, so the cut was the real risk here. Verified in a browser on a real account
(`ADA-0003`): the actions menu still offers Rename / Edit details / Fetch from
Meta / Deactivate / Release, and **Edit details opens correctly populated**
(`META`, ad account id, `4400`, `130`, `0`). Nothing was saved. Zero console
errors. `npm test` 80/80, typecheck and build clean.

`createAdAccountFn` and `adAccountCreateSchema` were **left in place** — nothing
calls them now, but they are the whole restore path if the button is ever wanted
back, and the endpoint stays behind `requireAdmin(AD_ACCOUNTS_MANAGE)`. Say the
word to delete them too.

---

**Removed the Employees feature from the agency app.**

Requested: "i dont need the feature right now." Deleted the `/agency/employees`
screen, the Employees tab on the client detail page, the three employee dialogs,
`employee.fns.ts`, `schemas/employee.ts`, the `Employee`/`EmployeeWithClients`/
`ClientEmployeeRow` domain types, the nav item, and the `employees.view` /
`employees.manage` permission constants (so they no longer appear as togglable
permissions on the Users screen).

**The two tables were deliberately left in place.** "Right now" reads as
reversible, and dropping `employees` / `client_employees` would be a one-way
schema change nobody asked for — it would also break the live
`reset_all_data()` RPC, which truncates them, and force edits to `WIPE_ORDER`
and `OFFBOARD_ORDER`. Both are empty anyway (the seeded E1–E6 went in the
earlier "Clear all data" incident), so nothing is being preserved except the
option to bring the feature back. The `employees.view`/`employees.manage` rows
in the `permissions` table are likewise left; **0 role grants and 0 user grants
reference them**, so they are inert.

`WIPE_ORDER`, `OFFBOARD_ORDER` and `offboarding.test.ts` still name both tables
— correctly, since the tables and their FK to `organizations` still exist, and
removing them from the delete order would leave rows behind and break
offboarding. Both lists now carry a comment saying why, so the next reader
doesn't "tidy" them away.

Stale copy fixed in the same pass: the "Clear all data" dialog no longer lists
"employee" among what it deletes, `revoke-grant-dialog`'s comment no longer
cites a delete-employee dialog that no longer exists, and `team.fns.ts`'s note
distinguishing **Team Members** (a client's own portal logins — untouched, and
never the same feature) now says the other side was removed.

Verified in a browser as a real agency SUPER_ADMIN: sidebar is 13 items with no
Employees, `/agency/employees` returns 404, a real client detail page
(`CL-0004`) renders with 6 tabs and no Employees tab, and `/agency/users` no
longer mentions employees anywhere. `npm test` 80/80, typecheck and build clean.

---

**Fixed: the platform account's user menu said "Role: CLIENT".**

Reported as confusing by the platform owner, and it was — the header printed
`user.role` raw. That column is the account's **agency** role, and the platform
account genuinely has none: `handle_new_user()` defaults every new signup to
CLIENT, and `rush@xrush.online` was deliberately left there when the platform
and agency were split into separate accounts. Confirmed live — `role=CLIENT`,
`is_platform_admin=true`, **0 client memberships**, so the CLIENT role grants it
nothing; it is the absence of agency powers, and it is what keeps `/agency`
closed to the account (`isAdminRole()` fails).

`requirePlatformAdmin()` checks only `is_platform_admin`, never the role, so
platform access never depended on that column.

**The label was the bug, not the data** — and the obvious "fix" would have been
harmful: promoting the account to SUPER_ADMIN would make it a super admin *of
organization zero*, handing it xRush Agency's clients and ledger, which is
exactly what separating the two removed. New pure `displayRoleFor()`
(`src/lib/auth/types.ts`, beside `homePathForUser`, 3 unit tests) returns
**"Platform Owner"** whenever `isPlatformAdmin` — including for a dual-hat
account, where platform is the wider power — and the real agency role for
everyone else. The column is untouched.

Verified in a browser: platform → "Role: Platform Owner", agency SUPER_ADMIN →
"Role: SUPER ADMIN", client → "Role: CLIENT". `npm test` 80/80.

---

**URL scheme renamed: `/admin` → `/agency`, `/portal` → `/client`.**

The three areas now read as what they are: **`/platform`** (the vendor plane,
unchanged), **`/agency`** (one agency's own data) and **`/client`** (one client's
own data). `/client` also matches the original spec's `_client` naming.

`src/routes/admin/` → `src/routes/agency/` and `src/routes/portal/` →
`src/routes/client/` (git mv, so history follows), then every quoted route path
rewritten — 50 `/admin` and 19 `/portal` across 21 files. The rewrite only
matched paths at the start of a quoted string (`'/admin`, `"/admin`, `` `/admin ``),
which cannot touch an import specifier since those all begin `@/` — confirmed
zero overlap before running it, so `@/components/admin/**` and
`@/server/admin/**` are untouched. Component directories were deliberately NOT
renamed: they are not URLs, and this was a URL change.

**Nothing outside the router referenced these paths** — checked before starting:
no path is stored in the database, and no server function builds one, so there
is no data migration and no stale link in a notification row.

Route guards and `homePathForUser()` follow automatically; the generated route
tree plus TanStack Router's typed `to` mean a missed path is a type error, not a
runtime 404. 11 stale code comments describing the old routes were corrected in
the same pass, as were `docs/DEPLOYMENT.md`, `docs/SECURITY_REVIEW.md` and
`CLAUDE.md`'s routing-convention paragraph. Log entries in `CLAUDE.md` and this
changelog dated before today still name `/admin` and `/portal`; they are a
historical record and were left as written.

**Verified in a real browser for all three roles** (temporary Playwright +
magic-link sessions, removed after, zero lockfile diff):

| signed in as | `/` lands on | cross-area attempts | old path |
| --- | --- | --- | --- |
| platform admin | `/platform/organizations` | `/agency`, `/client` → `/platform/organizations` | `/admin`, `/portal` → 404 |
| agency SUPER_ADMIN | `/agency` | `/client`, `/platform` → `/agency` | `/admin` → 404 |
| client | `/client` | `/agency`, `/platform` → `/client` | `/portal` → 404 |

Page content confirmed loading on `/agency/ad-accounts`, `/agency/clients`,
`/client/ad-accounts`, `/client/due` and `/platform/settings`, and all **26
sidebar links across the three areas** resolve under their own prefix. `npm
test` 77/77, typecheck and build clean.

**The old URLs now 404 rather than redirecting.** That is the honest result of a
rename and fine while production isn't in real use; if bookmarks or an external
link ever need to survive, legacy `/admin/*` → `/agency/*` redirect routes are a
small separate addition.

---

**Meta integration moved from xRush Agency to the Rush Tracker platform.**
Migration `20260723000037_platform_settings.sql`, **applied**.

The Meta System User token and Business Portfolio ID were modelled as org
zero's — xRush Agency's — credentials: `app_settings` is keyed by
`(organization_id, key)`, and `getMetaConfig()` fell back to the `META_*` env
vars for org zero alone. That was always a half-truth. **All 34 ad accounts
those credentials govern are platform-pool accounts** (`is_platform = true`,
`organization_id` NULL since migration 000035), so the portfolio they point at
belongs to the platform, not to the agency that happens to hold the grants.

New `platform_settings` table: key/value, **no `organization_id` at all**, RLS
enabled with zero policies (identical treatment to `app_settings` — it holds a
live secret). A separate table rather than a reserved id in `app_settings`,
because that column is NOT NULL and FK-constrained, so the platform would have
needed a fake organization row — exactly the conflation being undone. The
`META_*` env vars are now the platform's fallback, and **nothing an agency can
edit reaches them**.

`metaCredentialOrgFor()` returned an organization id and is now
`metaCredentialScopeFor()`, returning a union — `{ kind: 'platform' }` or
`{ kind: 'organization', organizationId }`. `getMetaConfig()`,
`fetchMetaAdAccount()`, `listMetaBusinessAdAccounts()`,
`updateMetaAdAccountSpendCap()` and `isMetaConfigured()` all take that scope.

**New `/platform/settings`** (platform nav) manages the platform's credentials;
`/admin/settings` keeps managing each agency's own. The credentials card is now
one shared component taking a `scope` prop rather than a second copy — the two
screens have identical masking, never-prefill and clearing rules, and a
duplicate would drift.

**Two regressions this would have caused, both prevented:**

- **Every live Meta figure for xRush would have gone blank.** The ad accounts
  list, the clients list and the client detail page all read live data through
  `listMetaBusinessAdAccountsFn`, which fetches *the agency's own portfolio* —
  and xRush no longer has one. New `listUsableMetaAdAccountsFn` instead fetches
  across every credential set the agency can actually reach (its own portfolio
  plus the platform's, for granted accounts), deduped to one Graph call per
  portfolio. Verified live: **34/34 rows still show Remaining and Meta Due.**
  The import dialog keeps the old fn, whose "your own portfolio" semantics are
  the correct ones for importing.
- **Telegram alerts for the pool would have stopped silently.** `alertTelegram()`
  gated on `organizationId !== DEPLOYMENT_ORGANIZATION_ID`; the pool used to be
  synced under org zero's id, so it passed by accident. Now gated on the
  platform scope OR org zero.

**Also added: "Add from Meta" on the pool panel** (`listPoolImportCandidatesFn`
/ `importPoolAccountsFn`, `requirePlatformAdmin`). Without it the transfer would
have removed a working capability: no agency can see the platform's portfolio
any more, and the platform had no import screen, so adding a newly-created Meta
account to the pool would have needed hand-written SQL. Imported accounts are
`is_platform: true`, ungranted, `usd_rate: 0` (no client yet, so nothing to
bill). Audited as `AD_ACCOUNT_CREATED` / `metadata.source:
'PLATFORM_POOL_IMPORT'`.

**Verified live.** `platform_settings` created and empty (env fallback live);
the platform scope resolves and reaches the portfolio (36 accounts); **both
xRush Agency and Arrow Solutions now resolve to "not configured"** — no
borrowing. Write/read/clear round-tripped through the new table using
`META_API_VERSION` only (never the token, and written to the same value as env,
so a mid-test failure changed nothing). RLS proven with a row present: service
role sees 1, the public anon key sees 0 and its write is refused (42501). In a
real browser: `/platform/settings` shows all three fields as "Environment
variable"; xRush's own Settings now shows the token and Portfolio ID as **"Not
set"** (API version still env — it is a protocol version, not a credential);
the pool import dialog lists exactly the 2 portfolio accounts not yet in the
pool, submit disabled with nothing selected. Nothing was imported. Zero console
errors. `npm test` 77/77, typecheck and build clean, Playwright removed with no
dependency diff.

---

## 2026-09-15 (earlier)

**Audit for missing data after the pool migration — one security hole, two
real bugs, no data actually lost.**

Prompted by "find any issues of data missing". Migration `20260723000035` set
`organization_id = NULL` on all 34 ad accounts, so every query still filtering
on that column silently returns nothing. Swept the SQL, the server layer, the
data, and every screen.

**SECURITY — pool accounts bypassed the assignment IDOR guard.** Migration
`20260723000036`, **applied**. `assign_ad_account`, `release_ad_account` and
`transfer_ad_account` checked ownership with
`v_account.organization_id <> p_organization_id`. For a pool account that
column is NULL, and `NULL <> x` is **NULL, not true** — which PL/pgSQL's `IF`
treats as false, so the guard never fired. **Any agency could assign, release
or transfer any pool account, including one granted to a different agency.**

Proven before fixing: agency B assigned a pool account granted only to agency A
to one of B's own clients and it **succeeded**, while the same attempt against
an account A *owned* was correctly refused. After the fix the same attack is
refused and creates no assignment row, while the legitimate holder can still
assign and release both its owned and its granted accounts. Both directions are
now regression-tested.

The replacement asks the question that is actually correct now — *may this
organization use this account?* — owned-by-them OR granted-to-them, the same
union the server layer uses, and NULL-safe because `EXISTS` returns a real
boolean.

**The agency profile reported "Ad accounts 0"** for an agency holding 34
granted accounts — its count still used a plain `organization_id` filter. Now
uses the same union.

**Revoking a grant had no confirmation step**, unlike every other destructive
action here (delete client / employee / agency / admin all confirm). A single
dropdown click silently took a live account away from an agency — and did,
twice, during this session's own browser testing, stripping `ADA-0006`
("xRush Agency - Skinthic 02") from xRush. Restored both times and now
confirmed 34/34. Revoke now goes through a dialog stating that the agency loses
the account immediately and that its clients holding it lose it too.

**No data was lost.** Full sweep across 17 tables: no dangling
`organization_id`, no financial rows orphaned from their client, no ownership
CHECK violations, all 18 active assignments consistent with the agency that
actually holds the account, and every screen reconciles against the database —
ad accounts 34/34, clients 6/6, ledger 83 rows, platform profile and pool both
34. (Search briefly looked empty in the sweep; that was the sweep's own
selector — the page renders a list, not a table.)

`npm test`: 74/74.

---

## 2026-09-14 (17)

**Platform admins can now read an agency's books, deliberately and auditably.**

The owner pointed out that the platform super admin can access all agency
accounts. Measured rather than assumed: it was **already true at the database
layer and invisible at the app layer**. Migration `20260723000031` ends 17 RLS
SELECT policies with `or public.is_platform_admin()`, so signing in as the
platform account with the **public anon key** — exactly as a browser would —
returned 7 clients (including one belonging to a separate seeded agency), 84
ledger entries, 33 payments and 34 ad accounts, plus that other agency's ledger
rows verbatim.

So the power existed and nothing recorded its use. The owner chose to keep it
and surface it properly.

**New: a read-only support view** at
`/platform/organizations/$organizationId/data` — the agency's real clients with
dues, its ad accounts (owned and granted), and its most recent 100 ledger
entries. Reached by an explicit "View agency data" click, not shown inline on
the profile.

**Every open is recorded in that agency's OWN audit log**, not the platform's,
so the customer can see when the vendor looked. Verified end to end: the entry
reads *"Rush Platform — Platform Agency Data Viewed"* at the top of xRush's own
Audit Log. The audit write happens before the data is returned, so an access
counts even if the page never renders, and the page fetches once per visit
(`staleTime: Infinity`) so background refetching cannot inflate the record with
accesses nobody made.

**Read-only on purpose.** Viewing a customer's ledger is support; editing it is
not, and would need its own design.

**The profile footnote was corrected.** It claimed an agency's data "stays
private to them" — true of the UI, false of the database, and now false of the
UI too. It now says the records are one deliberate click away and that opening
them is recorded in the agency's own log.

**Two bugs found by looking at the rendered page, not the code:**

- **The route silently didn't exist.** Adding `$organizationId.data.tsx`
  turned the sibling `$organizationId.tsx` into a layout parent with no
  `<Outlet />`, so `/data` rendered the profile page instead — no error, just
  the wrong screen. Fixed by renaming the leaf to `$organizationId.index.tsx`.
- **The profile reported "Ad accounts 0" for xRush.** Its count still used a
  plain `organization_id` filter, which the pool migration set to NULL on all
  34 accounts. It now uses the same owned-or-granted union as every other read.

---

## 2026-09-14 (16)

**Platform and agency are now two separate accounts.** This was the split
asked for two sessions ago; it needed the account email, which arrived today.

- **`rush@xrush.online` is the platform account.** Organization zero (every
  profile needs one — `organization_id` is NOT NULL), the signup trigger's
  default **CLIENT** role, and `is_platform_admin = true`.
- **`mehedi.h.prantoz@gmail.com` is now xRush Agency's owner only** — still
  SUPER_ADMIN of org zero, no longer a platform admin.

**The CLIENT role on the platform account is deliberate — do not "fix" it.**
`requirePlatformAdmin()` checks only the flag, never the role, so the platform
account needs no agency role to do its job. Giving it ADMIN or SUPER_ADMIN
would hand it access to xRush's clients and ledger, which is exactly the
separation this split exists to create.

**Done in the safe order**, with the old account's access never interrupted:
the new account was created first, proven to sign in **through the real login
form with the real password** (not an injected session) and reach `/platform`,
and only then was the flag removed from the original account. The removal
script refused to run unless the new account was already a platform admin, so
the platform could not be left with none.

**Verified both directions.** `rush@xrush.online`: lands on
`/platform/organizations`, sees both agencies and all 34 pool accounts, and
`/admin` redirects away with no agency data rendered.
`mehedi.h.prantoz@gmail.com`: lands on `/admin`, sees its dashboard and all 34
ad accounts, has no platform nav, and `/platform/organizations` redirects to
`/admin` without leaking Arrow Solutions. Zero console errors on either.

**Closed a dead end this exposed**: a platform-only account holds no agency
role, so `/admin`'s role check bounced it to `/portal` — where it has no client
membership and every query would have failed. `/portal` now redirects platform
admins to `/platform`. Deliberately *not* added to `/admin`'s guard: that would
lock a dual-hat account out of its own agency, which is a migration hazard
rather than a rule worth enforcing.

---

## 2026-09-14 (15)

**Agency offboarding, and the test suite is green for the first time.**

**Delete an agency** — `deleteOrganizationFn` plus a "Delete agency" action on
the agency profile. This is the most destructive action in the app, so it is
guarded in four ways: never your own organization, never the platform's own
(org zero owns the pool credentials and every platform login), the subscription
must already be **Cancelled**, and the platform admin must retype the agency's
exact name. The name is used rather than a fixed phrase because every agency's
screen looks identical — a fixed phrase is easy to type confidently on the
wrong one.

**Why teardown order exists at all:** all 17 multi-tenant tables reference
`organizations(id)` with no `ON DELETE` clause, so the organization row cannot
be removed until its data is gone. `OFFBOARD_ORDER` satisfies those keys; it is
deliberately a superset of "Clear all data"'s `WIPE_ORDER`, which keeps an
agency running.

**Platform-pool accounts survive offboarding.** A customer leaving must not
destroy an account the platform owns and merely lent them — the account returns
to the pool unassigned, its grant removed by cascade. Asserted directly.

**Cancel subscription** is now settable from the UI. It is an end state,
distinct from Suspend's temporary lock-out, and it is the required step before
deletion. Kept on the profile page rather than the list, so terminal actions
sit where the counts of what will be destroyed are visible.

The confirmation dialog states exactly what will go: clients and their ledger
history, owned ad accounts, staff and portal logins — with real counts — plus
the note that pool accounts do not.

**Fixed the long-standing failing test.** `permissions.test.ts` asserted four
sensitive permissions; `finance.view` and `finance.manage` were added back in
commit `0e3e8fe` and the expectation was never updated. It stays an exact
allow-list on purpose — marking a permission sensitive restricts it to
SUPER_ADMIN, and un-marking one quietly widens access, so adding one *should*
fail this test until it is listed deliberately. The count is out of the test
title, which is what let it go stale.

**Verified**: a new gated integration test (`offboarding.test.ts`, 6 tests)
proves the organization cannot be deleted while its data references it, that
`OFFBOARD_ORDER` then satisfies every foreign key, that the agency's own ad
account goes while the granted pool account survives with its grant released,
and that nothing is left behind. The full flow was also driven through the real
UI: Delete blocked while Active with the name field hidden, blocked again on a
mismatched name, then a real deletion that removed the agency and redirected to
the list. Throwaway agency cleaned up; zero console errors.

**`npm test`: 72/72.** First fully green run in this project.

---

## 2026-09-14 (14)

**Platform-owned ad account pool.** A second ownership model for ad accounts:
the platform (the vendor layer, not a customer) owns a central pool and grants
individual accounts to agencies. An agency's accounts are now the union of what
it connected itself and what it has been granted. The
agency-connects-its-own-Meta-credentials flow is untouched. Migration
`20260723000035`, **applied to the live project**.

**Two things in the request could not be built as written, and both were
confirmed before anything was changed:**

- **`ad_account_assignments` already exists** — it is the Phase-2 ad account ->
  *client* table, with 18 live ACTIVE rows, its own RPCs, history UI and ledger
  interaction. The new platform -> agency table is `platform_account_grants`,
  using a deliberately different verb so the two can never be confused.
- **There were no Meta credential rows to re-tag.** Credentials live in
  `app_settings`, a key/value table keyed `(organization_id, key)`, and xRush
  had zero rows there — its credentials are the `META_*` env vars. Those env
  vars are now the platform pool's credential, which is what they already were
  in everything but name.

**All 34 of xRush's ad accounts moved into the pool and were granted straight
back to org zero in the same migration**, so nothing changed for its day-to-day
work — verified in the browser afterwards: all 34 still listed with live Meta
data, clients, balances and alerts intact.

**The union is defined once**, in `src/server/ad-accounts/scope.server.ts`, and
every ad-account read/write routes through it — list, detail, update, rename,
status, dashboard counts, assignable accounts, global search, the usage report
and the Meta functions. The multi-tenant pass had spread
`.eq('organization_id', …)` across ten files by hand; a union repeated that many
times would drift. Mutations now authorize once and act by id, because a granted
account's `organization_id` is NULL and the old double-`.eq()` silently matched
nothing.

**Meta credentials now resolve per account, not per "the current
organization"** — a pool account lives in the platform's Business Portfolio, so
an agency's own token cannot read or write it. The daily cron's unit of work
changed with it: it syncs *credential sets* (each agency's own portfolio, plus
the pool once) rather than agencies. Comparing a portfolio against rows it does
not contain would have reported every one of them as "new to import" and never
renamed any of them.

**Behaviour change worth knowing:** pool accounts survive an agency's
Settings -> "Clear all data". An agency clearing its own data must not destroy
an account the platform merely granted it.

**Panel:** `/platform/ad-accounts` — grant and revoke, one agency at a time per
account (enforced by a UNIQUE constraint, not application code), audited as
`PLATFORM_ACCOUNT_GRANTED` / `PLATFORM_ACCOUNT_REVOKED`. Granting is push-only.
Agency account rows carry an "Own" vs "Platform assigned" badge.

**Verified** with a real integration test against the live project
(`pool-isolation.test.ts`, 8 tests): two seeded agencies, a pool account granted
to A only, and B proven never to see it — not in the scoped list, not by id
(where it is indistinguishable from a missing row) — while still seeing the
account it owns outright; plus revoke/re-grant, the double-grant constraint, and
a regression test that org zero sees exactly its 34 accounts. Full suite 65/66,
the one failure being the long-standing unrelated `permissions.test.ts` one.

**Rate limits, noted not addressed** (out of scope): the pool runs through one
shared Meta app. At 34 accounts the cron makes 2 Graph calls for the whole pool
— nowhere near a concern yet.

---

## 2026-09-14 (13)

**Meta credentials are now per-agency.** This closes the largest open gap
from the multi-tenant conversion — the one Phase 1B explicitly deferred,
because `getMetaConfig()` took no parameters and scoping the table without
redesigning the Meta call graph would have shipped a Settings screen that
looked per-agency and silently wasn't.

xRush Agency keeps everything configured to date. A new agency starts with
nothing and connects its own Business Portfolio from its own Settings
screen. Migration `20260723000034_app_settings_per_organization.sql`
(**applied to the live project**) re-keys `app_settings` from `key` to
`(organization_id, key)`, backfilling every existing row to xRush.

**The rule that makes this isolation real:** `META_SYSTEM_USER_TOKEN` and
`META_BUSINESS_ID` in the environment are **org zero's credentials only**.
They're set on the deployment by the deployment's owner and point at xRush's
portfolio. Had the env fallback stayed global, a new agency with no
credentials would have silently fallen back to them — seeing xRush's ad
accounts, and able to write spend caps to them. An agency with no
credentials of its own now has no Meta integration, which is the correct
answer rather than a degraded one. (The Graph API *version* is not a
credential and is still shared.)

Threaded `organizationId` through `fetchMetaAdAccount`,
`listMetaBusinessAdAccounts` and `updateMetaAdAccountSpendCap`, and their
callers. The account-level paths take it from the `ad_accounts` row's own
`organization_id`, so an account can only ever be pushed to the portfolio of
the agency that owns it. No client-side code changed — every UI path already
went through a guarded server fn.

**The nightly cron was rewritten to iterate agencies**, each synced against
its own portfolio with its own credentials. One agency's expired token no
longer stops everyone else's sync. Two things fixed along the way:
- **Suspended agencies are now skipped** (both the sync and the pending
  spend-cap retry) — previously they'd keep being acted on nightly despite
  their users being locked out. This was an open item from the gap audit.
- **Telegram alerts fire for org zero only.** There is one chat configured
  on the deployment and it belongs to xRush; sending another agency's
  account names and balances there would leak their data. Other agencies get
  the in-app notification, which is correctly scoped. Per-agency Telegram is
  a separate feature, deliberately not guessed at here.

**Also fixed, found during verification**: the "Import from Meta" dialog
swallowed a failed fetch and fell through to its empty state, so an agency
with no portfolio connected was told *"everything in the Business Portfolio
is already linked"* — confidently wrong, and it hid the one action they
needed to take. It now shows the error, which names the fix.

Verified live against the real project with a throwaway second agency:
xRush's 34 ad accounts and Meta data still load exactly as before (no
regression), the second agency's Settings shows token and Portfolio ID "Not
set" with its own copy, and its "Import from Meta" returns the
not-configured message with **zero of xRush's accounts leaking**. The cron
endpoint was invoked for real: xRush synced (36 checked), Arrow Solutions
and the throwaway both skipped as `not_configured`. Throwaway agency deleted
afterwards; zero console errors.

---

## 2026-09-14 (12)

**Row actions on the agency profile's admin list: Deactivate/Activate and
Delete login.** Requested as a delete button; it ships as two actions
because a delete alone would fail for most real admins.

**Why:** every FK to `auth.users` in this schema (`reviewed_by`,
`created_by`, `assigned_by`, `actor_user_id`, …) was declared with no ON
DELETE clause, so Postgres itself refuses to delete an account that
approved a limit request, verified a payment or wrote an audit row — those
records must keep naming a real person. Delete is therefore only possible
for an account that has never done anything, which is exactly the case
worth supporting (added by mistake, or a duplicate).

- **Deactivate** (`setOrganizationAdminStatusFn`) is the action for
  everyone else: an inactive profile fails `loadSessionUser()`, so access
  is revoked immediately while every record they touched stays intact.
  Reversible from the same menu.
- **Delete** (`deleteOrganizationAdminFn`) checks the audit trail first and
  refuses with a message naming the number of recorded actions and pointing
  at deactivation, rather than letting a raw FK violation surface as a
  database error. If something outside the audit trail still holds a
  reference, that error is translated to the same advice.
- Both are scoped to the (organization, user) pair with a double `.eq()`,
  refuse your own account, and refuse accounts flagged `is_platform_admin`
  — the platform's own access shouldn't be revocable from an agency's
  contact card. Audited as `ORGANIZATION_ADMIN_STATUS_CHANGED` /
  `ORGANIZATION_ADMIN_DELETED`.
- **Deleting an agency's last admin is warned about, not blocked** — the
  dialog says the agency won't be able to sign in until another is added.
  Cleaning up a mistake is legitimate, and "Add admin" on the same card
  makes it recoverable.

Verified live against a throwaway agency with two seeded admins, one given
a recorded action: deactivate → `INACTIVE`, reactivate → `ACTIVE`, delete
refused for the one with history (account untouched), delete succeeded for
the clean one (profile row cascaded away), the last-admin warning renders,
and the platform admin's own row correctly shows no actions menu at all.
Audit rows correct for all three writes. Throwaway agency, users and audit
rows deleted afterwards; zero console errors.

---

## 2026-09-14 (11)

**An agency's first Super Admin can now be created from the platform panel**
— "Add admin" in the agency profile's "Who to contact" card, and a matching
button in that card's empty state, which previously said "No admin logins —
this agency can't sign in" and offered no way to fix it. That case had no
route back other than hand-written SQL, which is exactly what the "New
agency" onboarding flow was built to eliminate.

- New `createOrganizationAdminFn` (`requirePlatformAdmin`). The
  user-provisioning half of `createOrganizationFn` was extracted into a
  shared `provisionOrganizationSuperAdmin()` so both paths create an admin
  identically — including the two fields that matter most
  (`organization_id`, `role_id`), since `handle_new_user()` lands every new
  account in org zero as a CLIENT. Never `is_platform_admin`.
- The email is checked before anything is created, and a failed profile
  update deletes the half-created auth user — the auth API and Postgres
  aren't one transaction.
- Audited as `ORGANIZATION_ADMIN_CREATED`, naming the platform admin, the
  agency, and the email granted access.

**This is a real privilege, and it's stated plainly in the dialog**: the
login it creates can see that agency's own clients and ledger, which no
platform screen can. It is deliberately not restricted to agencies with
zero admins — an agency whose only admin is locked out still has a row and
would otherwise be stranded — so the audit trail is what makes it
accountable rather than a hard gate.

**Also fixed while verifying**: the "Who to contact" table had four columns
in a half-width card and clipped the Status badge off the right edge. Email
now sits under the name, so the table fits.

**Build-time gotcha worth remembering**: `type X = ReturnType<typeof
getSupabaseAdminClient>` in a `.fns.ts` file fails the client build —
a type alias referencing that binding keeps the `*.server` import alive
after the handler bodies are stripped, and import protection rejects it.
Type the parameter as `SupabaseClient` from the package instead.

Verified live through the real UI against a throwaway organization: the
empty-state button, the created admin's profile (correct `organization_id`,
`SUPER_ADMIN`, `is_platform_admin` false), the audit row, and the
duplicate-email refusal (no second auth user created). Throwaway
organization, user and audit row all deleted afterwards; zero console
errors.

---

## 2026-09-14 (10)

**Platform and agency are now fully separate entities, and each agency has
a profile page.** Owner's direction: the platform panel is not a section of
the agency app, and the two should not cross-link.

- Removed "Back to agency" from the platform sidebar and the "Platform"
  doorway from the agency sidebar, along with the `platformAdminOnly`
  nav-filtering machinery that existed only to serve it.
- **A platform admin now lands on `/platform` when they sign in.**
  `homePathForUser()` previously routed purely by role, so a platform
  account would have been dropped into the agency app — which was fine
  while one person wore both hats and wrong as soon as they don't. Covered
  by a test.
- Nothing else in the agency app changed.

**New: an agency profile at `/platform/organizations/$organizationId`**,
reached by clicking the agency name in the list. Shows what they're using
(clients, ad accounts, staff logins, portal logins), the subscription
record (plan, status, created, suspended-at, notes), and who to contact —
the agency's own admins with names, emails and roles. Suspend/activate and
edit both work from the profile as well as the list.

This closes the "no usage metrics per org" gap from the earlier audit:
there was previously no way to see how much of the product an agency
actually used, which is what you'd price a plan on.

**Deliberately aggregate-only.** The profile shows counts and contacts,
never the agency's own clients, ledger or account data. A platform admin
manages subscriptions; reading a customer's books is a different power and
isn't granted here. The page says so in a footnote, so the boundary is
visible rather than assumed.

Verified in-browser against the live database: the profile renders real
figures for xRush Agency (6 clients, 34 ad accounts, 4 staff, 9 portal
logins) and lists all four of its admins. Zero console errors; typecheck
and build clean; tests 49/50 passing (one added, same pre-existing
unrelated failure).

---

## 2026-09-14 (9)

**"New agency" onboarding — the last thing that required hand-written SQL.**
Adding a customer previously meant creating a user in the Supabase dashboard
and running two UPDATE statements; now it's a dialog on the platform panel.

`createOrganizationFn` creates the organization **and** its first
SUPER_ADMIN login together, because half of that job is useless on its own:
an organization with no login can't be reached, and a new admin without an
explicit `organization_id`/`role_id` lands in **org zero as a CLIENT** —
the signup trigger's defaults. Those two fields are exactly what the manual
SQL was for.

Guards against the ways it can go wrong:
- The email is checked **before** the organization row is created, so a
  duplicate doesn't leave an empty agency behind.
- Postgres and the auth API aren't one transaction, so anything failing
  after the org exists rolls it back (and deletes the half-created user)
  rather than orphaning it.
- The new admin is never `is_platform_admin` — they own their agency, not
  the platform.

Verified end-to-end against the live database, driving the real UI: created
an agency through the dialog, confirmed in the DB that the org was active
with its plan and that the admin's profile pointed at the **new** org with
SUPER_ADMIN and no platform flag, then signed in as that admin through the
real login form with the password set in the dialog. They landed on
`/admin` with a completely empty workspace — no Platform nav item, no sight
of xRush's six clients, their own clients list empty. Test agency and user
deleted afterwards, along with the audit rows; xRush Agency confirmed the
only organization remaining. Zero console errors, build clean, tests 48/49
(same pre-existing unrelated failure).

---

## 2026-09-14 (8)

**Platform management split into its own panel at `/platform`.** Owner's
call, ahead of adding more platform-level features: the vendor plane
shouldn't sit inside one agency's admin area.

- New `/platform` layout with its own sidebar (`PLATFORM_NAV`) and guard.
  Organizations moved from `/admin/organizations` to
  `/platform/organizations`; `/platform` redirects there until there's more
  than one screen to show.
- **The guard checks only `isPlatformAdmin`, never the agency role.** While
  the panel lived under `/admin` it inherited that route's role check, so a
  platform admin also had to hold ADMIN/SUPER_ADMIN somewhere just to reach
  it — a platform-only account would have been bounced to `/portal` and
  never seen it. Splitting the areas removes that coupling entirely.
- Two-way doorways: the agency sidebar shows a "Platform" item (platform
  admins only), the platform sidebar has "Back to agency".
- The header's global search is suppressed in the platform panel — it
  searches one agency's own clients and accounts, which is the wrong scope
  in a cross-org area. New `showSearch` prop on AppShell/Header.

`/admin` and `/portal` are untouched; no existing URL changed except the
organizations page itself.

**Also fixed a bug introduced by the design pass earlier today**: StatCard
wrapped its value in a `<p>`, but the loading Skeleton renders a `<div>` —
invalid HTML, and React logged a hydration error on every dashboard load.
Caught by watching the browser console during this verification, not by
typecheck. Now a `<div>`.

Verified in-browser for all three user types: platform admin reaches the
panel, an agency ADMIN hitting `/platform/organizations` is bounced to
`/admin` and never sees the nav item, a client user is bounced to
`/portal`. Zero console errors. Typecheck/build clean; tests 48/49 (same
pre-existing unrelated failure).

---

## 2026-09-14 (7)

**Visual design pass — KPI tiles unified, ledger made readable.** Driven by
screenshotting every admin and portal screen in both themes plus mobile
width, rather than reading the code, so the findings are things actually
visible on screen.

**One `StatCard` replaces three drifted copies** (admin dashboard, portal
dashboard, `FinancialSummary`). Two real bugs fixed in the process:

- *Dead space under every figure.* All three rendered an empty
  `<CardContent />`, which still cost the card's `gap-6` plus `py-6` —
  roughly 60px of nothing under each number. Tiles are ~25% shorter now,
  which on the admin dashboard lifts two more sections above the fold.
- *Numbers didn't share a baseline.* Any label that wrapped to two lines
  ("Pending Payment Verifications", "Total Outstanding Due (BDT)") pushed
  its figure down while its neighbours stayed put, so a row of tiles read
  as ragged. The value is now bottom-anchored, and hints sit above the
  number rather than below it, so figures line up regardless of label or
  hint length.

**Portal grid: 4 columns → 3.** With 7–9 tiles (the two Meta ones are
conditional) a 4-up grid always stranded one card alone on the last row;
9 tiles now fill a clean 3×3.

**Portal figures were not tabular.** The portal never got the `.num`
mono/tabular treatment the admin side has, so the same app rendered money
two different ways depending on which side you were on. Now consistent.

**Ledger debit vs credit were visually identical** — same weight, same
colour, on the one screen whose entire job is showing which direction
money moved. Credits now read in `--success`, debits in neutral bold, and
the empty-side em-dash is dimmed so the eye lands on the real figure.

Verified across light and dark themes and at 390px width. `npm run
typecheck` / `npm run build` clean; `npm test` 48/49 (same pre-existing
unrelated failure).

---

## 2026-09-14 (6)

**Review pass over Phases 2–3 — found and fixed a critical bug that made
the whole subscription gate's user-facing half dead code.** Migration
`20260723000033`, applied and verified live.

The Phase 3 verification had only proved that an *active* organization
isn't blocked; it never tested an *actually suspended* one. Testing that
path (throwaway organization + user, suspended, then requesting `/portal`)
showed it redirecting to **`/login`**, not `/subscription-suspended`.

Root cause: Phase 1's `user_profiles_select` RLS policy gates every row —
including the caller's own — on `is_org_active()`. But the session loader
reads exactly that row to build the session at all. So a suspended org's
user couldn't read their own profile → no session → treated as logged
out. They could never see the suspended page, and logging back in failed
with "account is inactive or not fully provisioned". Notably this exact
interaction was written down as a risk during Phase 1 and then never
closed in Phase 3 — which is why this pass went looking for it.

Fix: a user's own profile row is always readable regardless of
subscription status (it's their own identity row — no isolation lost);
other users' rows still require an org match *and* an active
subscription. The gate itself is unchanged — it lives in the server-fn
guards and the route guards.

Verified after the fix against a real suspended org: CLIENT user →
`/subscription-suspended`, ADMIN user → `/subscription-suspended`,
`/admin/organizations` → same, and the suspended page renders with the
correct copy. Throwaway org and user deleted; org zero confirmed
untouched and still active.

Also hardened: the session loader's organization lookup now logs query
errors explicitly. That lookup fails closed (a failed query is treated as
suspended), so a transient DB blip would bounce a whole organization to
the suspended page — logged loudly so it reads as an outage, not a
billing problem. Whether fail-closed is the right tradeoff is flagged for
the owner rather than changed unilaterally.

---

## 2026-09-14 (5)

**Multi-tenant subscription conversion — Phase 2 (super-admin panel) and
Phase 3 (live subscription gate). All 4 phases now done.**

Phase 2: new `/admin/organizations` page, platform-admin only (a new
`requirePlatformAdmin()` guard, distinct from `requireAdmin()` — this is
the one screen that deliberately sees every organization, not just the
caller's own). List/search/filter, an edit dialog for name/plan/notes,
and an activate/suspend toggle that stamps/clears `suspended_at` and
refuses to let a platform admin suspend their own organization (they'd
personally still bypass the gate, but everyone else in that org would be
locked out — a realistic mistake worth blocking). Both actions audited.
"Organizations" added to the admin nav behind a new `platformAdminOnly`
flag, filtered out for everyone else.

Phase 3: `SessionUser` gained `organizationSubscriptionStatus`, fetched
fresh on every session load via the service-role client (organizations
has no RLS policies for regular users). Enforced in two places: the
shared guard function every protected server fn already goes through
(so flipping the toggle blocks access immediately, not on next login),
and the admin/portal route guards' `beforeLoad` (same UX-redirect pattern
they already use for role mismatches), sending a suspended org's user to
a new `/subscription-suspended` page. Platform admins bypass both
checks everywhere, not just on the organizations panel itself.

**Real bug found and fixed during verification**: org zero's hand-picked
id (`00000000-0000-0000-0000-000000000001`, chosen back in the Phase 1
migration) isn't a real RFC 4122 UUID — Zod v4's strict `z.uuid()`
rejected it the moment it was submitted as form input, which would have
permanently blocked editing or suspending org zero specifically (any
other, normally-generated organization id would have been fine). Fixed
with a shape-only regex validator scoped to organization ids alone;
nothing else in the app was affected.

**Verified live in a real browser against the production database**, not
just typecheck/build — logged in as the real platform-admin account via
the same magic-link session-injection technique used in earlier sessions
(Playwright installed and removed again after, zero `package.json`/
lockfile diff). Confirmed: dashboard loads with no regression, the
Organizations page renders real data correctly, the self-suspend guard
actually blocks the action (verified via a direct DB read that nothing
changed and that no audit row was written for the blocked attempt), and
the edit dialog round-trips correctly (set a test value, reverted,
confirmed via direct DB read the final state exactly matches the
original, and via `audit_logs` that both changes are recorded with
correct old/new values). Zero console errors. `npm test`: 48/49, same
single pre-existing unrelated failure as every other pass today.

---

## 2026-09-14 (4)

**Migrations `20260723000031` and `20260723000032` (multi-tenant Phase 1 +
1B) applied to the live project via the Supabase CLI.** Owner asked to use
the CLI instead of the SQL editor. Blocked initially on two things, both
resolved: (1) no CLI auth in this environment (`supabase login` needs a
browser) — owner supplied a Personal Access Token, used only for this
session's CLI env var, never written to any file; (2) every prior
migration (`000001`–`000030`) had been applied by hand via the SQL editor,
so the CLI's own remote migration-history bookkeeping had zero record of
any of them — a plain `db push` would have tried to re-run all ~30 from
scratch and failed (or worse, partially executed a couple of
drop-then-recreate statements against live tables). Fixed by reconciling
history first: `supabase migration repair --status applied` for every
version through `000030` (updates only the CLI's bookkeeping table, runs
no SQL), verified after with `supabase migration list` that local/remote
now match. One migration's live status was checked directly rather than
assumed before repairing it as "applied": `approve_payment`'s signature
(migration `000024`) was probed with a safe bogus-id RPC call (fails on
its first check either way) to confirm the 3-arg form was actually live.
`db push --dry-run` then confirmed only `000031`/`000032` would run;
owner confirmed via AskUserQuestion before the real push. Both applied
cleanly, verified directly afterward: `organizations` has exactly one row
("xRush Agency"), the platform-admin account's `is_platform_admin` is
true, all 6 live clients backfilled to org zero, `total_outstanding_due`/
`all_client_dues` callable with the new `p_organization_id` param, old
unscoped signatures correctly gone from the schema cache. `CLAUDE.md`'s
Commands section updated: `supabase db push` can be used directly for
future migrations now that the CLI's history is reconciled, no local
install needed (`npx supabase ...`).

---

## 2026-09-14 (3)

**Multi-tenant subscription conversion — Phase 1B (server-layer org
scoping), migration NOT YET APPLIED to the live project.** The real
isolation layer, closing the gap Phase 1 (schema + RLS) flagged: since RLS
never runs in normal app usage (everything goes through the service-role
admin client), every read/write across all 23 `src/server/**/*.fns.ts`
files — plus `client-login.server.ts`, `notification.service.ts`,
`audit.service.ts`, `meta-sync.server.ts`, `spend-cap-sync.server.ts` —
now filters reads by `organization_id`, tags it on inserts, and validates
it before any update/delete that targets a row by id.

`SessionUser` gained `organizationId`/`isPlatformAdmin`, populated in
`loadSessionUser()` — every existing `requireAdmin()`/
`requireClientMembership()` caller gets them for free. New migration
`20260723000032_multi_tenant_rpc_scoping.sql`: 9 write RPCs that look up a
row by id gained a `p_organization_id` param, validated as an IDOR guard
before acting; 4 bulk aggregate RPCs (`total_outstanding_due`,
`all_client_dues`, `admin_today_totals`, `top_due_clients`) gained the
same param plus an internal filter, since they scan across all clients
with no per-row check otherwise.

**Two critical bugs found and fixed, not theoretical:**
1. `notifyAdmins()` fanned out to every admin across **every**
   organization with zero filter — any client's activity would have
   notified every other subscribing agency's admins too. Fixed with a
   required `organizationId` param; `notifyClientMembers()` needed no
   call-site changes since it now resolves the org from the client row
   itself.
2. The "Clear all data" button's fallback wipe path (`directWipe()`,
   used whenever the `reset_all_data()` RPC isn't installed — true right
   now, since neither pending migration is applied yet) had **its own,
   independent copy of the exact TRUNCATE-everything bug** already fixed
   in the RPC: no organization filter on any delete, and a storage
   cleanup step that emptied the **entire shared proofs bucket**, every
   organization's files. Right now, this fallback is the only working
   path (the RPC isn't live), so this was a live, reachable bug, not a
   hypothetical. Fixed: both scoped to the caller's own organization,
   storage paths captured before their owning rows are deleted. Also
   fixed incidentally: this fallback's table list had drifted out of
   sync with the RPC (missing `employees`/`client_employees`).
   Document-code sequences are shared across every organization, so
   neither reset path touches them anymore — correct, but a real,
   flagged behavior change from before.

**One earlier decision reversed, with reasoning**: Phase 1 said
`app_settings` (Meta credentials) would be scoped per-organization now.
Checking the actual runtime consumer, `getMetaConfig()`, showed it takes
zero parameters and is called from the unauthenticated daily cron —
making it org-aware is a real redesign (threading org through every Meta
API call site), not a query filter. Doing only half of it (a per-org
Settings screen over a still-single-tenant runtime) would have looked
like it worked and silently not. Left single-tenant, clearly flagged as a
dedicated follow-up. Per-account Meta actions already in scope here
(name sync, spend-cap push/apply/auto-sync) ARE correctly org-validated,
since each already operates on one specific, pre-checked account.

Also fixed along the way: `importMetaAdAccountsFn` wasn't setting
`organization_id` on newly-imported accounts at all (would have silently
defaulted every import to org zero); `provisionClientLogin()` (shared by
admin "Add login" and portal "Add teammate") now refuses to reuse an
existing login that belongs to a *different* organization, and correctly
sets a brand-new user's real org (the auth trigger defaults to org zero,
having no way to know better). `writeAudit()` gained a required
`organizationId` — 40 call sites across 14 files, 37 via a small
verified script, 3 system/cron sites by hand using the affected
account's own org.

`npm run typecheck` / `npm run build`: clean. `npm test`: 48/49, same
single pre-existing failure as Phase 1 (confirmed unrelated again).
**Owner must apply `20260723000032_multi_tenant_rpc_scoping.sql`**
alongside `20260723000031` — no DB connection available in this dev
environment.

Next: Phase 2 (super-admin panel) and Phase 3 (subscription-gate
enforcement) — not started.

---

## 2026-09-14 (2)

**Multi-tenant subscription conversion kicked off — Phase 1 of 4 (schema +
RLS foundation), migration NOT YET APPLIED to the live project.** Owner
wants to sell Rush Tracker as a subscription product to other agencies,
with fully isolated per-customer data and a manually-operated super-admin
panel to activate/suspend access (no payment gateway). Requested as 3
phases; became 4 after a finding surfaced before writing any SQL (see
below).

Before touching any code: read every migration, listed every table holding
"our agency"-scoped data (17: `clients`, `client_memberships`,
`ad_accounts`, `ad_account_assignments`, `limit_requests`,
`ledger_entries`, `attachments`, `payment_requests`, `payments`,
`adjustments`, `exchange_rates`, `employees`, `client_employees`,
`notifications`, `usd_margin_entries`, `audit_logs`, plus `user_profiles`),
and flagged three tables named in the request that don't actually exist
yet (`team_members`, `invites`, `funding_platforms`/`usd_purchases`/
`usd_treasury_ledger` — the latter a still-unbuilt, design-stage USD
purchase-tracking idea) rather than guessing at them.

Two decisions needed the owner's call before proceeding: (1) the new
cross-org access flag would have collided in name with the existing
per-organization `SUPER_ADMIN` role — resolved as `is_platform_admin`,
a distinct name, distinct concept (bypasses the subscription gate
entirely; the existing role stays subject to its own org's gate); (2)
`app_settings` (Meta integration credentials) is currently one global
value per key — resolved to scope it per-organization so each subscribing
agency can eventually plug in their own Meta Business Portfolio (not yet
built — tracked for Phase 1B).

**The finding that added a phase**: RLS in this app has never been the
real authorization layer — confirmed against this codebase's own
documented security rules and 23 real server-fn files — because virtually
every business read/write goes through `src/server/**/*.fns.ts` using the
service-role key, which bypasses RLS entirely. Schema + RLS alone would
give a working suspend/activate toggle and redirect, but would NOT stop
two simultaneously-*active* organizations from seeing each other's data
mixed together in every admin list/report, since none of those 23 files
filter by anything today. Surfaced to the owner before writing SQL; they
chose to fold "server-layer org scoping" in as an explicit Phase 1B ahead
of the super-admin panel (Phase 2) and access-gate enforcement (Phase 3).

**This pass (Phase 1 only)**: new `organizations` table, org zero seeded
("xRush Agency", fixed id), `organization_id` added to all 17 tables above
with a DB-level DEFAULT of org zero's id (safety net — every existing
insert keeps working until Phase 1B makes each one explicit; a fixed
literal was required anyway since Postgres doesn't allow subqueries in
DEFAULT expressions), `user_profiles.is_platform_admin` granted to
`mehedi.h.prantoz@gmail.com` (verified live: existing account, already
this org's `SUPER_ADMIN`), three new RLS helper functions
(`current_org_id()`, `is_org_active()`, `is_platform_admin()`) matching
the existing `is_admin()`/`is_client_member()` style, and every existing
SELECT policy on those 17 tables updated via `ALTER POLICY` to require an
organization + active-subscription match, OR'd with the platform-admin
bypass. `organizations` itself gets zero RLS policies for `authenticated`
(same treatment as `app_settings` — service-role-only). Manual rollback
documented as a comment block in the migration (Supabase's tooling has no
down-migration mechanism, matching this repo's existing convention).
`npm test`: 48/49 pass — the 1 failure is pre-existing (confirmed via
`git log`, predates this session, unrelated: a stale `SENSITIVE_PERMISSIONS`
test from the earlier Finance work). Typecheck/build unaffected (no app
code touched in this phase). **Owner must apply
`20260723000031_multi_tenant_foundation.sql`** via the SQL editor or
`supabase db push` — no DB connection/CLI available in this dev
environment (read-only service-role access was used beforehand to confirm
the target account and that `organizations` didn't already exist).

Next: Phase 1B (server-layer org scoping across the 23 `*.fns.ts` files —
the real isolation layer), then Phase 2 (super-admin panel) and Phase 3
(live subscription-gate enforcement) as originally scoped.

---

## 2026-09-14

**"Meta Due" summary added next to "Total Remaining", portal dashboard +
admin client detail page.** `listMyAccountsMetaRemainingFn`
(`meta.fns.ts`) now also returns `meta_balance` (Meta's `balance` field —
already surfaced elsewhere as "Meta Due") per account, alongside the
existing `remaining` figure — same underlying bulk Graph API fetch, no new
call. Also relaxed its per-row gate from requiring `spend_cap` to requiring
only a Meta account match (mirrors the admin-side `balanceByAccountId` fix
already documented in `CLAUDE.md`): an account can carry a Meta bill
balance with no spend cap set, and the old gate would have silently hidden
it. Portal dashboard (`portal/index.tsx`) sums this across the client's own
USD-currency linked accounts into a new "Meta Due" card, right after
"Total Remaining". Admin client detail page: `FinancialSummary`
(`components/shared/financial-summary.tsx`) gained a `totalMetaDueUsd`
prop/card, placed right after "Total Remaining"; `$clientId.tsx` computes
it the same way `totalRemainingUsd` already is, from the same
`balanceByAccountId` map the Ad Accounts tab's per-row Meta Due column
already builds — no new query. Both cards are USD-only (no FX path), same
gate as every other Meta-money aggregate in this app, and hide (rather than
show a misleading "$0.00") until the data resolves. `npm run typecheck` and
`npm run build` both pass.

---

## 2026-09-01

**New "Finance" section — USD buy/sell margin tracking (forex spread
revenue).** Built in two explicit steps at the owner's request. Step 1
(schema only): inspected the existing ledger/payments/employees/clients
tables first and flagged two real gaps before writing anything — no "buy
rate" exists anywhere in the prior schema (only the *sell* rate is
tracked, on `ledger_entries.usd_rate`), and the new `client_usd_rates`
history table is a separate thing from the existing live `clients.usd_rate`
scalar that real billing actually uses (nothing wires them together
automatically). Migration `20260723000026_finance_usd_margin.sql` adds
`client_usd_rates` and `usd_margin_entries` (the latter's `margin_bdt` is
DB-generated, `usd_amount * (sell_rate - buy_rate)`, never computed
client-side), both SELECT-only RLS, gated by two new sensitive permissions
(`finance.view`/`finance.manage`, SUPER_ADMIN-only by default). Applied by
the owner via the SQL editor; confirmed live afterward (both tables exist,
both permissions seeded, neither granted to ADMIN's role_permissions).

Step 2 (backend + UI, this pass): `src/server/finance/finance.fns.ts`
(list/create for both tables, audited), new `/admin/finance` page (nav
item added) with Margin Entries / Sell Rates tabs, create dialogs for
each, and a total-margin summary card. Insert-only from the UI (no
edit/delete), matching this app's broader financial-record convention.
`createClientUsdRateFn` auto-closes a client's prior open-ended rate the
day before a new one starts. Deliberately did not build a picker for
`usd_margin_entries.ledger_entry_id` (left optional/unset from this UI).
Does not touch `ledger_entries`, `payments`, `limit_requests`, or any Meta
spend-cap logic — purely additive. `npm run typecheck` and `npm run build`
both pass.

**Finance refined: added a real USD purchase ledger (cost-basis side) —
migration NOT YET APPLIED to the live project.** Owner asked to "recheck
and refine" the Finance idea into a "properly accounts solution." The
real gap in the first pass: `usd_margin_entries.buy_rate` was typed in
blind, with no record of what USD was actually bought for — a manual log,
not books of record. Asked the owner to choose the scope rather than
guessing given it conflicted with the original "don't touch existing
ledger" instruction; they chose the additive option (a purchase ledger)
over auto-generating margin entries from `approve_limit_request` (which
would have required touching that flow) or a reports-only pass.
New table `usd_purchases` (migration
`20260723000027_finance_usd_purchases.sql`, does not alter the already-
applied `20260723000026` tables): `purchase_date`, `usd_amount`,
`buy_rate`, `cost_bdt` (DB-generated), `source`, `note`,
`created_by → employees`. New `usd_inventory_summary()` SQL function
(same read-only-aggregate pattern as `client_financials()`) returns total
purchased, total sold (via `usd_margin_entries`), available balance, and
weighted-average cost across every purchase. Same SELECT-only RLS
convention, reuses the existing `finance.view`/`finance.manage`
permissions — no new permission needed.
Backend: `listUsdPurchasesFn`, `createUsdPurchaseFn`,
`getUsdInventorySummaryFn` in `finance.fns.ts`, audited as
`USD_PURCHASE_RECORDED`. UI: new "USD Purchases" tab on `/admin/finance`
with its own create dialog, plus two new stat cards ("Available USD
inventory", "Weighted-avg. cost") next to the existing margin total. The
margin-entry dialog now prefills `buy_rate` from the live weighted-average
cost (still editable — a specific sale can genuinely use a specific
batch) and shows a soft warning (not a hard block) when the USD amount
being sold exceeds what's actually available from recorded purchases —
deliberately not DB-enforced, since real purchase timing can lag a sale;
flagged as revisitable if the owner wants it strict. `npm run typecheck`
and `npm run build` both pass.

**`usd_purchases.purchase_date` now carries time-of-day, not just a date —
migration NOT YET APPLIED to the live project.** Owner asked to add time
to the date field on the purchase ledger. Checked first whether
`20260723000027` had already been applied (it had — table existed live,
empty), so this is a follow-up `alter column ... type timestamptz`
(`20260723000028_usd_purchases_datetime.sql`), not an edit to the
already-run file. Scoped to this one column only, matching the request —
`usd_margin_entries.transaction_date` and `client_usd_rates.effective_from/
effective_to` stay date-only. `CreatePurchaseDialog` now uses a
`datetime-local` input (converted to a real ISO timestamp on submit via
`new Date(...).toISOString()`, defaulted to the current local date/time);
the Purchases tab shows the recorded time alongside the date. `npm run
typecheck` and `npm run build` both pass.

**Finance rebuilt from scratch — the rate/inventory model was the wrong
concept.** Owner said the sell-rate history + USD purchase/inventory
design didn't match what they needed and asked to remake the whole board
around a simpler model: one entry per USD transaction — USD amount,
buying amount (total BDT paid), selling amount (total BDT received) —
margin is just selling minus buying, no rates. Also needed to see margin
totals grouped by 15 days / weekly / monthly / 6 months / yearly.
Checked live first: `client_usd_rates` and `usd_margin_entries` each held
exactly one row, matching the owner's own test values from trying out the
old design (not real data) — confirmed before dropping anything.
Migration `20260723000029_finance_rebuild.sql` drops `client_usd_rates`,
`usd_purchases`, and `usd_inventory_summary()` outright (not needed under
the new model), and drops + recreates `usd_margin_entries` with the new
shape: `transaction_date`, `usd_amount`, `buying_amount_bdt`,
`selling_amount_bdt`, `margin_bdt` (DB-generated, `selling - buying`).
No client link, no rates, no purchase ledger — exactly the 3 inputs
requested plus a date. `finance.view`/`finance.manage` permissions are
unchanged. Deleted the now-unneeded `create-client-rate-dialog.tsx` and
`create-purchase-dialog.tsx`; `finance.fns.ts` trimmed to just
`listUsdMarginEntriesFn`/`createUsdMarginEntryFn`; `create-margin-entry-
dialog.tsx` rewritten to the 3-field form with a live margin preview.
`/admin/finance` rebuilt as a single page (no more tabs — one entity now):
a total-margin card, a "Margin by period" table with a granularity
selector (15 Days / Weekly / Monthly / 6 Months / Yearly — client-side
grouping over the fetched list via decimal.js, no new query per
granularity), and the raw entry list below it. Bucket definitions are a
judgment call, flagged for the owner to correct if not what they meant:
15-day buckets are semi-monthly (1st–15th, 16th–end of month, common
payroll/billing convention) rather than a rolling 15-day window; weekly
buckets start Monday; 6-month buckets are calendar halves (Jan–Jun,
Jul–Dec). `npm run typecheck` and `npm run build` both pass. **Owner must
apply this migration** — no DB connection available in this dev
environment.

**Margin entry: added buying/selling rate inputs, amounts now
DB-computed — migration NOT YET APPLIED to the live project.** Owner
asked to put a rate field before each amount field, with the amount
auto-filled rather than typed. Checked live first (confirmed
`20260723000029` was already applied and the table still empty), so this
is another safe drop-and-recreate rather than an in-place edit.
`usd_margin_entries` gains `buying_rate`/`selling_rate` (real input
columns); `buying_amount_bdt`/`selling_amount_bdt` are now DB-generated
(`usd_amount * rate`, rounded) instead of typed directly.
`margin_bdt` is expressed straight from `usd_amount`/`buying_rate`/
`selling_rate` rather than from the two amount columns — Postgres doesn't
allow a generated column to reference another generated column.
`CreateMarginEntryDialog` now has Buying rate / Buying amount (disabled,
live-computed) and Selling rate / Selling amount (disabled, live-computed)
pairs, plus the existing margin preview — all computed client-side with
decimal.js and re-verified by the database's own generated columns on
save. `npm run typecheck` and `npm run build` both pass. **Owner must
apply this migration** — no DB connection available in this dev
environment.

**Payment dates now show time, on both admin and portal — no migration
needed.** Owner asked for exact time (e.g. "04:30 pm") on the admin
Payments list and the client portal's Due & Payments page. The underlying
column (`payments.created_at`) was already `timestamptz` — this was a
display-only gap, not a schema one. `admin/payments/index.tsx` and
`portal/due/index.tsx` both had a local date-only `fmtDate()`; replaced
with `fmtDateTime()` in each (same custom 12-hour formatter already used
elsewhere in this app for `fmtApprovalDateTime()` on the client detail
page's Limit Requests tab — zero-padded hour, lowercase am/pm), appended
after the date with a comma. Checked the admin payment detail page too —
it doesn't show a date at all, so nothing to change there. `npm run
typecheck` and `npm run build` both pass.

**"Notes" column added to both payment lists — no server change needed.**
Owner asked for admin_note to show in both the admin Payments list and
the portal Due & Payments list. Both `listPaymentsFn` (admin) and
`listMyPaymentsFn` (client, `payment.fns.ts`) already select `admin_note`/
`rejection_reason` — this was purely a missing display column, not a new
data exposure (the client-facing fn was already returning it to the
browser, just never rendered). New "Notes" column on both tables shows
`admin_note`, falling back to `rejection_reason` when a payment was
rejected with no separate note (matching the existing "the client will
see this reason" intent of the reject dialog) — truncated with
`max-w-xs truncate` like the Adjustments page's Reason column. `npm run
typecheck` and `npm run build` both pass.

---

## 2026-08-30

**Ad account detail page's Usage tab now sorts newest-first.**
`listAdAccountUsageFn` (`limit-request.fns.ts`) was ascending
(`approved_at`); changed to descending on owner request. Safe reorder —
`totalUsage` is an order-independent client-side sum and every row's
opening/approved/new-limit figures are already complete per-row values,
not computed from adjacent rows — so nothing else needed to change.
Client detail page's Limit Requests tab already sorted this way; both now
match.

**Ad account "Threshold" field (manual, admin-only) — migration NOT YET
APPLIED to the live project.** Requested to mirror Meta's own "you'll pay
when your balance reaches $X" auto-charge trigger (Ads Manager Billing
page) on the ad accounts list. Investigated first, not assumed: confirmed
live against the real Graph API (fetched a real linked account with an
expanded field list, then probed candidate field names — `billing_threshold`,
`bill_amount`, `threshold`, `payment_threshold`, `min_billing_threshold`,
`next_bill_date`, `next_bill_amount`, `current_bill_amount` — all rejected
as nonexistent fields) that this value is not exposed anywhere in the
Marketing API; it only lives in Meta's own billing-settings UI. So it's a
plain admin-entered reference value, same pattern as `current_limit_usd` —
no live-data relationship to anything Meta-fetched, never synced.
New `ad_accounts.threshold_usd` column (migration
`20260723000025_ad_account_threshold.sql`, `numeric(18,2) not null default
0 check (>= 0)`, same shape as `current_limit_usd`). Editable only through
the existing admin Create/Edit ad account dialogs (`account-dialogs.tsx`),
gated by the same `ad_accounts.manage` permission as every other account
field — no separate permission introduced, since this is just one more
field on the same admin-only form. Shown as a new **"Threshold"** column on
`/admin/ad-accounts`, placed immediately after "Meta Due" per the request
(`—` when unset/0), and as a new "Threshold" row on the ad account detail
page's Account details card (after "Current limit"). `npm test`/typecheck
both pass unchanged (49 tests). **Owner must apply the migration via the
SQL editor or `supabase db push`** — no DB connection is available in this
dev environment to apply it directly (though read-only access via the
service-role key was used to confirm `app_settings` has no override rows
and to pull real ad account ids for the live Graph API probe above).

---

## 2026-08-25

**Edit amount before approving a payment (postpaid/partial clients) — migration
NOT YET APPLIED to the live project.** Requested so an admin can correct a
payment's amount before crediting the ledger (e.g. the proof shows a
different figure than what the client typed on submission). `approve_payment`
extended with an optional `p_amount_bdt` parameter — when provided it updates
`payments.amount_bdt` and the amount is used for the ledger credit, all
inside the same row-locked transaction as before (no separate write that
could race). Migration `20260723000024_approve_payment_amount_override.sql`
drops and recreates the function (Postgres requires this for a signature
change, same pattern as the earlier `approve_limit_request` change).
**The TS call only sends `p_amount_bdt` when an admin actually edits the
amount** — a plain approval still calls with just the original 2 named
params, so normal approvals keep working against the pre-migration function
signature; only the new edit feature needs the migration applied to
function (attempting an edit before the migration lands will fail with a
clear DB error, not a broken approval flow generally).
UI: `/admin/payments/$paymentId`'s Verify card gets an "Amount to credit"
row with an Edit button when the payment's client is `postpaid` or
`partial` — not shown for `prepaid` clients, since a prepaid client's
payment is auto-recorded by `approve_limit_request` to exactly match the
frozen `amount_paid_bdt` on that limit request, and editing it here would
silently desync the two. Editing shows an inline number input (validated
>0) and the bottom "Approving credits ৳X" line updates live to the edited
figure before submit.
**Real bug found and fixed during verification**: `setAmountDraft(payment.amount_bdt)`
crashed with `amountDraft.trim is not a function` the moment "Edit amount"
was clicked — Supabase returns `numeric` columns as JS numbers at runtime
despite the TS type saying `string` (the same class of bug found and fixed
earlier this session for `usd_rate`/`current_limit_usd`). Fixed by wrapping
in `String(...)`. Verified live against a real pending payment
(`PAY-000010`, DF IT Solutions, ৳39,000): Edit button appears, input
pre-fills correctly, `0` correctly disables Approve with a visible error,
a valid edited amount re-enables it and updates the confirmation text —
deliberately stopped short of clicking Approve itself, since that would
irreversibly credit a real client's ledger and wasn't asked for.
**Owner must apply the migration via the SQL editor or `supabase db push`**
before using the edit-amount feature — no DB connection is available in
this dev environment to apply it directly.

**Billed vs. Paid & Due donut chart on the Client Due Report** — requested
as "a pie chart for billed, paid and current due." Built as a 2-segment
donut (Paid, Current Due) with Billed as the center total, not a literal
3-slice pie: Billed = Paid + Current Due (ledger-derived, spec §35), so a
3-way split would double-count the total and mislead. New
`src/components/reports/due-breakdown-donut.tsx` — pure SVG (no chart
library added), totals summed client-side from the report's own rows via
decimal.js. Center label swaps to the hovered/focused segment's value and
percent (same treatment for mouse and keyboard, no floating tooltip to
position/clip); legend rows mirror the same interaction; every value is
also visible at rest in the legend (never color-alone) and in the
existing per-client table right below. Colors are a dedicated
`--chart-paid`/`--chart-due` pair (`styles.css`) — light mode reuses
`--success`/`--warning`, but dark mode needed distinct, deliberately
deepened hexes (`#2f9968`/`#b07f2a`) since the existing dark
`--success`/`--warning` are too light to pass as large chart fills;
colorblind-safety validated both modes with the dataviz skill's
`validate_palette.js` before shipping. Verified live in both themes
(zero console errors) via the standard temporary-Playwright pattern.

**Fixed: active sidebar nav text (and any Link with its own text-color
class) was invisible** — `a { color: var(--link) }` in `styles.css` sat
outside every Tailwind `@layer`, so per CSS cascade-layer rules it always
beat any `text-*` utility (Tailwind wraps its own utilities in
`@layer utilities`) regardless of class order — silently overriding the
color on every `<Link>`/`<a>` app-wide the whole time. Invisible in
practice under yesterday's palette only by coincidence (`--link` and
`--primary` were different hues); once yesterday's rebrand gave them the
same blue, the active nav pill rendered blue text on a blue background.
Fixed by moving the rule into `@layer base`, so Tailwind's utility layer
correctly wins when a link has its own color class. Also added
`suppressHydrationWarning` to `<html>` — a leftover dev-console warning
from the theme-init script setting `data-theme` before React hydrates
(expected/correct behavior, just needed the standard React opt-out).
Verified live: active nav pill text now renders white (light)/near-black
(dark) as designed; a table `Link`'s `text-primary` renders the intended
blue in both themes; zero console errors.

**Fixed: ad accounts list always showed ৳130 for "Per USD" regardless of
client** — two related issues:
- **Display bug**: the list (and the client detail page's Ad Accounts tab,
  and the ad account detail page's Account details card) showed the
  account's raw stored `usd_rate` only, never falling back to the client's
  own rate the way actual billing does (`adAccountUsdRate()`,
  `rate.service.ts`: account rate wins when set; 0/unset inherits the
  client's rate). `AdAccountClient` (`types/domain.ts`) gained `usd_rate`;
  `currentClientMap()` (`ad-account.fns.ts`) and `listClientAccountsFn`
  (`assignment.fns.ts`) now select it. All three surfaces now show the
  resolved effective rate, italicized when it's inherited rather than the
  account's own override, so admins can tell at a glance why two accounts
  under different clients show different figures.
- **Data**: live query confirmed literally every one of the 33 ad accounts
  carried an explicit non-zero `usd_rate` (mostly ৳130, one ৳132) from an
  old bulk-import batch — so the display fix alone changed nothing
  visible. Two currently-assigned accounts were billing at the stale ৳130
  instead of their real client's configured rate: `ADA-0018` "xRush Agency
  - Azalyn" (client xRush Agency, real rate ৳1) and `ADA-0014` "xRush ADA:
  Zini" (client Foysal bhai, real rate ৳129). Owner confirmed clearing
  both. Done through the real Edit dialog (not a raw DB write) so it went
  through the normal `updateAdAccountFn` path and audit trail — verified
  live: both `usd_rate` now `0` (inherit), correct `AD_ACCOUNT_UPDATED`
  audit rows (`130 → 0`), and the list now shows ৳1 / ৳129 in italics for
  those two rows. The other 31 accounts' ৳130 was left untouched — their
  clients are genuinely configured at ৳130 too, so no mismatch exists.

## 2026-08-24

**"Financial ledger" visual design system** — a styling-only pass (no
business logic, data fetching, or component structure touched) replacing
the earlier amber/teal brand palette with a finance-grade look: cool
grays, a single blue accent reserved for actual interactive actions, and
explicit success/warning/danger tokens for budget/payment health signals.
- **Fonts**: IBM Plex Sans (UI text) + IBM Plex Mono (every numeric value —
  spend, balances, percentages, counts), loaded via the existing Google
  Fonts `@import` in `src/styles.css`. New `.num` utility class
  (`font-family: var(--font-mono); font-variant-numeric: tabular-nums`) and
  a `<Num>` component (`src/components/shared/num.tsx`) — applied to every
  location the spec named: dashboard KPI cards + section-list amounts, the
  ad accounts/clients/payments list money columns, the ad account detail
  page's Account details card, Meta live data card (Amount spent/
  Remaining/Spend cap/Balance owed to Meta), Assignment History (Opening/
  Closing/Spent Amount), the Usage tab (Total USD used + table), and the
  Edit Meta spend cap dialog's cap/spent/estimated-new-cap figures.
- **Palette**: rewired onto the *existing* shadcn variable names (no
  parallel `--bg`/`--surface` tokens alongside `--background`/`--card` —
  wired through `@theme inline`, this project's Tailwind v4 CSS-first
  equivalent of a `tailwind.config` `theme.extend.colors` block, since
  there's no `tailwind.config.js` to edit). `--primary`/`--link`/
  `--sidebar-primary` now share one accent blue (`#2f6fed` light /
  `#5a93ff` dark), reserved for buttons/links/active nav only — never used
  to tint informational cards. New `--success`/`--warning`/`--danger` (+
  `-bg` variants) tokens, reserved for budget/payment health only. New
  `--surface`/`--surface-alt`/`--border-strong`/`--text-secondary`/
  `--text-muted` tiers for finer-grained neutral surfaces than the old
  single `--muted`. `--radius` unchanged (already 10px). Existing
  hardcoded status colors (StatusBadge, due-amount urgency, low-balance
  bells) were left as-is except where they directly overlap the new status
  rail's own domain (see below) — a full sweep of every hardcoded
  `red-600`/`emerald-600` in the app was out of scope for this pass.
- **Status rail**: a 3px, never-rounded colored left border encoding
  budget/payment health at a glance (`src/components/shared/status-rail.tsx`
  — `railClassName()` for table rows, `<StatusRail>` for card use; CSS in
  `styles.css`, deliberately unlayered so it always wins over Tailwind's
  layered `border-l-*` utilities regardless of class order). Applied to:
  ad accounts list (on-track/near-cap/over-cap from the same Meta
  remaining/Meta-due figures already computed for the bell icons and
  Remaining/Meta Due columns, USD-only), clients list (sum of the client's
  own linked accounts' remaining, same thresholds), payments list
  (APPROVED → on-track, PENDING → near-cap, REJECTED/CANCELLED →
  over-cap). Rows with no Meta data (unlinked, non-USD, or the bulk fetch
  hasn't resolved) show no rail color rather than a false "on-track."
- **Dark mode, newly real**: the app had a `.dark` CSS block and `dark:`
  utility classes sprinkled throughout (status badges, due-amount coloring,
  low-balance bells) that were inert dead code — no toggle mechanism
  existed. Switched the `@custom-variant dark` selector from `.dark` to
  `[data-theme="dark"]`, so every existing `dark:` class across the app
  lit up with zero per-component changes. New `src/lib/theme/theme.ts` +
  `<ThemeToggle>` in the header (next to the notification bell): persists
  the choice in `localStorage` (`rt-theme`), defaults to system preference
  when unset, and a blocking inline `<script>` in `__root.tsx` sets
  `data-theme` before first paint (no flash of the wrong theme).
  Verified live (temporary Playwright install, same pattern as earlier
  sessions, removed after): login page and the dashboard/ad accounts/
  clients/payments admin pages in both themes — status rails, tabular-nums
  figures, and the sidebar/header chrome all render correctly light and
  dark.

**Verified everything from today's session live, and found + fixed one more
real bug while doing it** — after the owner applied both pending migrations,
re-ran every fix end-to-end against the live app rather than trusting the
earlier static checks:
- **Multi-client login + notification scoping, confirmed via real writes**:
  created a real payment request against a client the test account belongs
  to and confirmed the resulting notification correctly got the new
  `client_id` set (`find_auth_user_by_email`/`notifications.client_id`
  migrations both confirmed live). Then, using the actual real
  multi-membership account from earlier testing, created a second payment
  request against its *other* client and confirmed — with the portal
  actually open in a browser — that the notification **list** only shows it
  after switching the active client to that one, while the unread **count**
  badge stays identical (8) regardless of which client is active. All test
  payment requests/notifications/audit rows were deleted afterward.
- **New bug found while verifying the USD-rate fix**: the ad account Edit
  dialog (`AccountEditDialog`) and the client Edit dialog
  (`ClientFormDialog`) both failed to save **even with zero changes** —
  "Invalid input: expected string, received number" on `current_limit_usd`
  and `usd_rate` (accounts) / `usd_rate` (clients). Root cause: both
  dialogs seed `defaultValues` straight from the numeric prop
  (`account.usd_rate`, `client.usd_rate`, etc.), but Supabase returns
  `numeric` columns as JS **numbers** here — contradicting this repo's own
  documented convention ("NUMERIC columns come back from supabase-js as
  strings," `client.fns.ts`'s header comment) — while both dialogs'
  `z.string()`-based schemas require an actual string. This was **already
  broken before today's rate-inheritance change** — confirmed by testing
  with a completely untouched, freshly-opened dialog. Fixed by wrapping
  each numeric default in `String(...)` in both dialogs. Re-verified the
  USD-rate fix specifically via a real round-trip on a live, unassigned
  account (ADA-0007): cleared "Per USD" to blank through the actual Edit
  dialog UI, confirmed the DB value became `0`, then restored it to its
  original `130` — net-zero change, but proves the whole path (UI → schema
  → server fn → DB) now genuinely works, not just typechecks.

**Fixed: a client's own USD rate was silently ignored because every ad
account form forced an explicit, non-zero "Per USD" rate** — `rate.service.ts`'s
`adAccountUsdRate()` has always correctly implemented "account rate wins if
set, otherwise fall back to the client's rate," but every place that
creates/edits an ad account's rate (`schemas/ad-account.ts`,
`account-dialogs.tsx`'s create/edit dialogs, `schemas/meta.ts` +
`meta-import-dialog.tsx`'s bulk import) required the rate to be `> 0`,
making the "0 = inherit from client" state unreachable from the UI. In
practice this meant admins were forced to type a rate for every single
account (individually, or once as a "default rate" applied to an entire
Meta-import batch), permanently pinning that account away from ever
following its client's own configured rate again — confirmed live: every
existing ad account in the project has an explicit `usd_rate` (mostly
130, matching the bulk-import dialog's old `130.00` placeholder), so a
client's own rate has effectively never taken effect for any account
created after per-account rates shipped. Fixed by relaxing all four
`usd_rate` validators from "must be positive" to "must be non-negative" —
0/blank now means what `rate.service.ts` already documented it should
mean. Updated labels/placeholders/helper text on both the account create/
edit dialogs and the Meta bulk-import dialog to explain the inherit
behavior, and fixed a small pre-existing bug where the create dialog's
`usd_rate` field wasn't included in its on-open `form.reset()` (so a
previously-typed value could linger across dialog opens).
**Live data note, not auto-fixed**: two real accounts currently show the
exact symptom reported — `ADA-0014` ("Foysal bhai", client rate ৳129,
account pinned at ৳130) and `ADA-0018` ("xRush Agency", client rate ৳1,
account pinned at ৳130). Left as-is rather than silently edited — clearing
an account's rate override changes what future limit requests on it will
bill at, so that's the admin's call via the now-fixed Edit dialog (clear
"Per USD" to blank/0 and save), not something to change unprompted.

**Fixed: a login email already used for one client couldn't be added to a
second client** — the admin's "Add login" and the client portal's
self-service "Add teammate" both unconditionally called
`admin.auth.admin.createUser(...)`, which fails with "A user with this
email address has already been registered" the moment that email exists
anywhere in `auth.users` — even though `client_memberships` was already
schema-designed for this (`unique(user_id, client_id)`, not `user_id`
alone — one login legitimately belonging to several clients was already
"theoretically possible" per an earlier CLAUDE.md note, just never
actually reachable). New shared `provisionClientLogin()`
(`src/server/clients/client-login.server.ts`) now looks the email up
first via a new `find_auth_user_by_email` RPC (migration
`20260723000022_find_auth_user_by_email.sql`, `SECURITY DEFINER` since
`auth.users` isn't reachable via PostgREST otherwise) — if the email
already belongs to a **CLIENT**-role login, it's reused (a new
`client_memberships` row is inserted, or an existing INACTIVE one is
reactivated) instead of erroring; if it belongs to an ADMIN/SUPER_ADMIN
staff account, the request is refused with a clear message (that account
could never actually log into the portal anyway —
`requireClientMembership()` rejects non-CLIENT roles). Both `createClientUserFn`
(`client.fns.ts`) and `addTeamMemberFn` (`team.fns.ts`) now share this one
helper instead of duplicating the old logic. UI: both "Add login" dialogs
now show "Existing login linked..." vs "...created" depending on which
happened, and the password field's helper text explains it's ignored when
reusing an account. **Update, later same day: confirmed applied to the
live project** — the owner applied the migration and successfully linked
a real account (`mehedi.h.pranto@gmail.com`) to a second client ("Ahad
Bhai", CL-0004) via "Add login"; verified directly against the
`audit_logs` row this produced (`CLIENT_USER_CREATED`,
`reused_existing_user: true`). This is what surfaced the next bug, right
below.

**Brand-colored table row hover, app-wide** — the shared `TableRow`
primitive (`src/components/ui/table.tsx`), used by every table in the app,
now hovers with a soft amber `bg-accent/50` tint plus a `border-l-2` teal
(`--link`) accent stripe, replacing the generic `hover:bg-muted/50`. One
shared-component change, so every list page (ad accounts, clients, ledger,
adjustments, etc.) picked it up without a per-page edit. New `--color-link`
token registered in `@theme inline` (`src/styles.css`) so `border-l-link`/
`text-link`/etc. utilities exist — the Accent teal brand color previously
only lived in the bare `a { color: var(--link) }` rule, unreachable as a
Tailwind utility class. Verified visually via a hovered-row screenshot
against the live ad accounts list — status colors (red/emerald) inside the
row are unaffected, confirmed at a glance.

**Applied a real brand identity (Ink / Canvas / amber / teal) via theme
variables** — replaced the shadcn default gray/black palette and a leftover,
entirely-unused "ocean" template theme (`--sea-ink`, `--lagoon`, `--palm`,
`.island-shell`, `.nav-link`, decorative `body::before/::after` gradients —
confirmed zero usages anywhere in `src/routes`/`src/components` before
removal) in `src/styles.css`. New brand tokens (`--brand-ink #14171C`,
`--brand-canvas #F7F6F2`, `--brand-primary #C98A2C`, `--brand-primary-deep
#8F5F17`, `--brand-accent #0E7C86`) feed every shadcn CSS variable —
`--background`/`--foreground` (Canvas/Ink), `--primary` (Brand Primary,
`--primary-foreground` set to Ink for correct contrast — computed ~6.5:1 vs
~2.9:1 for white text on this amber), `--chart-1..5` (teal/amber/deep-amber
set), `--ring`, and the previously-unused `--sidebar*` family (now Ink
background / Canvas text / amber active-state, wired into `AppShell`,
`Header`, `SidebarNav`, and the mobile nav `Sheet` for the first time — none
of these components referenced the sidebar tokens before). Added a new
`--primary-hover` token (Brand Deep) and switched `Button`'s default variant
and `Badge`'s default variant off the `hover:bg-primary/90` opacity trick so
hover states use the real Brand Deep hex, not a lightened amber. Generic
`<a>` color now resolves to Brand Accent teal.
**Left untouched, on purpose**: `--destructive` (unrelated to due/urgency
status, already an appropriate red, not worth drifting from red-600) and
every hardcoded status color (`text-red-600`/`text-emerald-600` etc. in
`StatusBadge`, due-amount styling, low-balance bells, Meta Due alerts) —
none of those read from theme variables at all, confirmed by inspecting
`StatusBadge` (always `variant="outline"` with its own literal per-status
classes) and grepping for every `--accent`/`--primary` consumer before
changing either. The internal `text-primary` used for record-navigation
links inside individual page tables (client/account names, etc.) was
deliberately left alone this pass — those still render Brand Primary amber,
not teal, since retargeting them would mean editing className strings
across dozens of route files rather than a shared variable, which was
explicitly out of scope for this first pass ("start with shared layout/
theme variables, verify visually, then individual pages if needed").
Verified visually against the live app (temporary Playwright + magic-link
session injection, same technique as prior verification passes; the
`playwright` npm package was installed with `--no-save` and removed again
afterward — confirmed zero `package.json`/lockfile diff) across the admin
dashboard, ad accounts list, a client detail page, and the client portal
dashboard — Ink sidebar/header with amber active nav, teal links, and all
red/emerald status coloring untouched.

**"Total Remaining" summary card on the client detail page** — added a 6th
card to `FinancialSummary`, positioned right after "Current Due (USD,
approx.)", showing the sum of Meta spend headroom (`spend_cap -
amount_spent`) across the client's own linked ad accounts, USD only (no FX
path, same currency-native gate as the existing Remaining column/bell).
`FinancialSummary` takes a new optional `totalRemainingUsd` prop —
`null`/omitted hides the card entirely (no `ad_accounts.manage`, or the
bulk Meta fetch hasn't loaded yet) rather than showing a misleading
"$0.00"; the portal statement page's own `FinancialSummary` usage is
unaffected since it never passes the prop. Computed client-side in
`$clientId.tsx` by reducing over the same `balanceByAccountId` map that
already powers the Ad Accounts tab's per-row Remaining column — no new
query.

**"Remaining" column on the clients list page** — same figure, one level up:
per-client sum of Meta spend headroom across all their linked USD accounts,
shown as a new column on `/admin/clients`. Reuses the existing bulk
`listAdAccountsFn` (each row already carries `current_client.id`) joined
client-side against the existing bulk `listMetaBusinessAdAccountsFn` fetch —
no new server function, no per-client query. Shows `—` for a client with no
data yet (no `ad_accounts.manage` permission, Meta not configured, or no
linked USD accounts) rather than a misleading `$0.00`.

**"Total Remaining" card on the client portal dashboard** — the same figure
surfaced to clients themselves: `/portal` now shows a "Total Remaining"
card right after "Current Due (USD, approx.)", summing Meta spend headroom
across the client's own linked USD ad accounts. Reuses the existing
`listMyAccountsMetaRemainingFn` query (already powers the per-row
"Remaining" column on `/portal/ad-accounts`) — no new server function.
Hidden (not a `$0.00`) while the query hasn't resolved or Meta is
unreachable, matching the rest of this app's Meta-degradation convention.

**Fixed: a login belonging to multiple clients only ever saw the first
one's data** — the very next bug the multi-client-login fix above
surfaced. Every portal server fn calls `requireClientMembership()` with no
argument, which used to default unconditionally to `active[0]` — the
first client in whatever order the session query happened to return.
Confirmed live: `mehedi.h.pranto@gmail.com`'s second client ("Ahad Bhai")
was correctly linked (real `client_memberships` row, real audit entry) but
completely inaccessible — the dashboard always showed "xRush Digital"
with no way to see the other one. Fixed with a small, low-blast-radius
mechanism rather than threading a `clientId` through all ~20 call sites:
a new `rt_active_client` cookie (`ACTIVE_CLIENT_COOKIE` in
`src/lib/auth/types.ts`) holds which client is "current"; a new pure
`resolveActiveClientId(active, cookieClientId)` picks the cookie's value
if it names one of the user's own active memberships, else falls back to
the first one (never throws on a stale/foreign cookie value — unit
tested, `types.test.ts`). `loadSessionUser()` (`auth.fns.ts`) now resolves
this once per session load and puts it on `SessionUser.activeClientId`;
`requireClientMembership()` (`guards.server.ts`) uses it for its
no-argument default instead of hardcoded `active[0]` — every existing
portal server fn picked this up with **zero changes**, since none of them
ever passed an explicit `clientId` to begin with. New
`setActiveClientFn` (`src/server/auth/portal-session.fns.ts`) is the only
new endpoint — re-validates the target client via
`requireClientMembership(client_id)` (never trusts the request blindly),
then writes the cookie. UI: `/portal`'s previously-decorative client-name
badge row is now a real switcher when a login has more than one active
membership (click a client to switch; the current one is
highlighted/disabled) — clicking does a **hard navigation reload**
(`window.location.assign('/portal')`), not `router.invalidate()`, since
every portal query's cache key is client-agnostic (keyed on
`['client-dashboard-stats']`, not `[..., clientId]`) — only a full reload
guarantees nothing from the previous client survives in the TanStack
Query cache. Also: the portal header (`portal/route.tsx`'s `areaLabel`)
now shows the active client's name on *every* portal page, not just the
dashboard, so it's always clear whose data is on screen even without the
switcher visible. **Verified live end-to-end** against the exact real
account that surfaced the bug — screenshots before/after clicking "Ahad
Bhai" confirm genuinely different data (due amount, ad account, billed
total) on each side, not a UI relabel over the same query result.
**Known, deliberately out-of-scope gap**: `notifications` has no
`client_id` column at all (confirmed — it's purely `user_id`-scoped), so
notifications are shared across all of a login's clients regardless of
which one is "active." Not touched here — a real design decision (scope
per-client vs. keep global), not an oversight, and not what was reported.
Closed the same day — see the next entry.

**Closed the notifications gap above: client-scoped notification list,
global unread count** — new nullable `notifications.client_id` (migration
`20260723000023_notifications_client_scope.sql`), populated only by
`notifyClientMembers(clientId, ...)` (`notification.service.ts`) — the one
notification path that's inherently about a specific client
(limit-request/payment approvals, adjustments, assignments). Admin-facing
notifications (`notifyAdmins()`) stay `client_id: null` and are never
filtered. Two behaviors deliberately split rather than both scoped the
same way: `unreadNotificationCountFn` (the header bell badge) stays
**global** across all of a login's clients — scoping the count to the
active client risked a notification for a non-active client going
completely unnoticed, with no signal to switch and check.
`listMyNotificationsFn` and `markAllNotificationsReadFn` **do** filter to
`client_id is null or client_id = <active client>` for CLIENT-role users
(`user.activeClientId`, from the switcher fix above) — matching every
other portal page's scoping, and keeping "mark all read" from silently
clearing unread notifications on a client the user isn't even looking at.
Portal notifications page shows "Updates for {client name}" instead of
the generic description when a login has more than one active membership.
**Migration NOT YET APPLIED to the live project** — no DB connection
available in this dev environment to apply it directly; apply via the SQL
editor or `supabase db push` before this filtering takes effect (the
column doesn't exist live yet, so `listMyNotificationsFn`'s `.or(...)`
clause would error against a `client_id` column that isn't there).

## 2026-08-23

**Split `prepaid` into `prepaid` (full amount, locked) and `partial`
(editable, was the original `prepaid` meaning)** — client segment is now
three-way: `prepaid` clients must pay the full `total_cost_bdt` to submit a
request (the "Amount paid" field is disabled, always shows the full
amount, and the server ignores any submitted value and computes it itself);
`partial` clients keep the exact behavior the previous entry below
describes (editable amount, 0 < paid ≤ total, rest becomes due);
`postpaid` is unchanged. `approve_limit_request`'s auto-credit condition
widened from `segment = 'prepaid'` to `segment <> 'postpaid'`, since both
prepaid and partial pay something at submission. Two migrations:
`20260723000020_add_partial_segment.sql` (just the enum addition — kept
separate since a newly-added enum value can't safely be used in the same
transaction it's created in) and
`20260723000021_prepaid_full_partial_split.sql` (remaps existing live
`'prepaid'` rows to `'partial'` — found and correctly handled one real
case: `CL-0001` and its already-approved `LR-000012`, ৳1,522 paid of
৳13,000, a genuine partial payment that must not be relabeled `'prepaid'`
under the new stricter meaning — plus the RPC update). Confirmed both
`clients.segment` and `limit_requests.segment` were live and populated
before writing the data migration.

**Added client segmentation (prepaid / postpaid) with partial prepayment
for limit requests.** Every client is now either `prepaid` or `postpaid`
(new `clients.segment`, required, set at creation, editable by admin
later — existing clients backfilled to `postpaid`, matching their actual
behavior to date). Segment drives the limit-request flow:
- **Prepaid**: the client sees the auto-computed total cost
  (`requested_amount_usd × rate`, read-only), enters how much they're
  paying now — pre-filled with the full amount but editable **down**
  (partial payment allowed) — and must attach payment-proof before they
  can submit at all. A live "Fully paid" / "Due balance: ৳X" preview
  updates as they type.
- **Postpaid**: unchanged from the app's original behavior — no payment or
  proof at request time, the full amount becomes due, settled later via
  the existing Pay Due flow.
All of this is enforced **server-side** (`createLimitRequestFn` looks up
the client's real segment itself, never trusts it from the payload;
`total_cost_bdt`/`due_balance_bdt` are computed server-side, never
accepted as client-submitted values).
New `limit_requests` columns: `segment` (snapshotted at request time, so a
later segment change never rewrites past requests), `total_cost_bdt`
(frozen at submission — distinct from the existing `bdt_charge`, which is
computed at *approval* from the admin-editable amount/rate), `amount_paid_bdt`,
`due_balance_bdt`. Migration `20260723000019_client_segment_prepayment.sql`
(existing historical rows backfilled from `requested_amount_usd ×
default_usd_rate`, verified against all 5 real rows before writing).
On approval, `approve_limit_request` now **auto-records a matching
APPROVED payment + ledger credit for `amount_paid_bdt`** (prepaid only,
which may be a *partial* amount — the shortfall becomes real ledger due
automatically, no separate due-tracking mechanism needed) in the same
atomic transaction as the existing debit; postpaid requests are
unchanged — debit only, no auto-payment. `approve_limit_request`'s return
type changed from a bare uuid to jsonb (`ledger_id`, `payment_id`,
`payment_ledger_id`, the latter two nullable for postpaid). The client's
uploaded proof gets linked to the auto-created payment too, so it shows in
Payment History like any other payment. Segment badge + amount
paid/due balance now shown on the admin approval detail page and the
client's own Limit Requests list; the client's "View proof" button there
now shows whenever `segment === 'prepaid'` (proof exists from submission
time, not just after approval — the old condition of `status === 'APPROVED'`
would have hidden it while pending).
**Known caveat**: `total_cost_bdt`/`amount_paid_bdt` are frozen at
submission; if an admin edits the approved amount/rate during review
(still fully supported, unchanged), the auto-recorded payment reflects
`amount_paid_bdt` as entered, which could then not exactly match the
admin-approved figures — the ledger always stays internally consistent
either way (debit and credit are independent, correct entries), but this
is a real-world reconciliation note for admins to know about, not a bug.
**Supersedes an earlier same-day, never-committed design** that forced
*every* client to prepay 100% with no partial option and no postpaid
segment at all — nothing from that design shipped anywhere, so it was
replaced outright rather than layered on top of.

**Removed the "Limit update proof" requirement from limit request
approval** — this proof was never provided by the client (their submission
form has no proof field at all); `uploadLimitProofFn` was `requireAdmin`-
gated the whole time, meaning it was the *admin's* own evidence, almost
certainly a screenshot of manually updating the spend cap on Meta before
approving. The "Auto-push approved limit increases to Meta spend_cap"
feature made that manual step obsolete. Removed both the server-side check
in `approveLimitRequestFn` (spec §29's mandatory-proof rule) and the
upload/replace UI on the admin approval screen; the "Proof attached ✓
View" display stays, but only rendered when a historical request already
has one — nothing can attach a new one anymore, so the block no longer
shows a permanent "no proof attached" for every future request.
**Correction made mid-implementation**: the first pass (removing only the
upload button, keeping the server-side requirement) would have completely
blocked approval on every future limit request, since nothing left in the
app could ever satisfy that check again — caught and fixed before
shipping.

## 2026-08-22

**Security fix: closed a payment-submission race that could bypass the
overpayment guard** — `submitPaymentFn` checked "amount ≤ due − pending
payments" with two plain `SELECT`s in application code, then inserted
afterward with no lock tying the read to the write. Two concurrent
`submitPaymentFn` calls from the same client (a script, or an unlucky
double-click) could both read the same pre-insert snapshot and each
independently pass the guard, letting a client stack multiple full-amount
`PENDING` payments beyond their real outstanding due — each looking like an
individually-valid payment with proof attached, risking over-crediting the
ledger if an admin approved more than one. New `submit_payment` RPC
(migration `20260723000016_atomic_submit_payment.sql`, `SECURITY DEFINER`,
row-locks the client via `for update` before computing due/pending and
inserting) closes the race the same way `approve_payment`/
`approve_limit_request` already do for their own atomic writes.
`submitPaymentFn` now just calls the RPC instead of doing the check+insert
itself; behavior and error messages are unchanged for the normal case.

**Added Telegram notifications for three events**: a client submits a limit
request, an ad account gets disabled on Meta, and an ad account crosses the
existing low-remaining-balance threshold — the latter two detected by the
daily `/api/cron/meta-sync` job (which previously only handled renames and
counting new unlinked accounts). New `sendTelegramMessage()`
(`src/server/telegram/telegram.service.ts`), best-effort like the existing
in-app `notify()`, no-ops when `TELEGRAM_BOT_TOKEN`/`TELEGRAM_CHAT_ID`
aren't configured. Called only from these three specific event sites, not
wired into every admin notification. Disabled/threshold alerts fire once
per transition, not every day the account stays in that state — new
`ad_accounts.meta_last_status_code` / `meta_low_balance_alerted` columns
(migration `20260723000018_meta_alert_state.sql`) track last-seen state so
the cron can tell "still disabled" apart from "just became disabled".
Threshold reuses the existing `LOW_BALANCE_THRESHOLD` (≤60, USD-only) so
there's one definition of "low" across the app, not two. The existing
in-app "Meta Business Portfolio sync" digest notification now also mentions
disabled/low-balance counts when they occur, so it stays accurate.

**Renamed the "External ID" field to "Ad account ID"** across the ad
account create/edit dialogs and the detail page's Account details card —
display label only, the underlying `external_account_id` column/field name
is unchanged. **Made it required on account creation** (both the create
dialog's Zod schema and, more importantly, the server-side
`adAccountCreateSchema` — the actual enforcement point): every new ad
account must now be linked to a real Meta account id from the start.
Editing an *existing* account still allows a blank value
(`adAccountUpdateSchema` untouched), so accounts created before today
aren't retroactively blocked from being edited until someone backfills
this field.

**Cleared xRush Digital's (CL-0001) financial history** at the owner's
explicit request — deleted its `ledger_entries` (5), `limit_requests` (2),
`adjustments` (3), and `payments` (1, + its proof file), leaving
`client_financials()` at zero. Deliberately preserved: both of the
client's logins, and its active ad account assignment (`ADA-0005`). This
bypassed `deleteClientFn`'s own history guard by design (a manual,
service-role script run outside the app, not a new feature) — logged as a
`CLIENT_FINANCIAL_DATA_PURGED` audit entry noting the manual purge and
what was deliberately kept, since audit history itself is never deleted
anywhere in this app.

## 2026-08-21

**Fixed: renaming an account in Meta didn't update it here on "Fetch"** —
name auto-sync only ever existed in the once-daily background cron; no
manual action applied it, and the Meta live-data card doesn't even show
Meta's name to notice a mismatch by eye. Extracted the cron's rename logic
into a shared function and wired it into both the ad account detail page's
"Fetch" button and the ad accounts list page's "Refresh" button — either
one now applies Meta's live name immediately when it differs, same safe
non-financial auto-apply the cron already does (no confirmation needed).
Audited with a distinct `metadata.source` so manual vs. cron renames are
still tellable apart in the audit trail. Verified live against a real
linked account: temporarily set its stored name to a stale placeholder
(local DB only, nothing touched on Meta's side), ran the sync, confirmed
it correctly restored the real name and wrote the right audit row.

**Added Current balance / Per USD / Remaining / Meta Due columns** to the
client detail page's Ad Accounts tab, matching what the admin ad accounts
list page already shows. Three of the four needed no new query — the
client's due and each account's own USD rate were already in the existing
data, just not rendered as columns. Remaining/Meta Due reuse the same bulk
Meta fetch and red-highlight-when-critical logic already used on the admin
list page. Verified live against a real client's data. Also added the
same low-remaining/high-Meta-Due red bell icons next to the account name
that the admin list page has, for full parity between the two views.

## 2026-08-20

**Closed the spec §9 profile-editing gap** — `/portal/profile` was a
hardcoded "later phase" stub with no write capability. Clients can now
edit their display name via an "Edit" button on the Account card. New,
dedicated `updateMyProfileFn` (not a relaxed call into the admin-side
login-edit fn, since that one force-confirms email changes with no
verification — unsafe to expose to self-service); this one only touches
`full_name`, scoped entirely to the caller's own session. Email editing is
explicitly out of scope for now. Verified end-to-end with a real headless
browser session against a real client login and the live Supabase
project (Playwright installed on demand for this, then removed again;
`package.json` untouched) — edited the name, saw the success toast and the
header update immediately, reloaded the page to confirm it actually
persisted server-side, and separately confirmed via the database that no
other login (including another one on the very same client) was touched.

**Added DB-backed integration settings** — a new "Meta integration" card
on `/admin/settings` where the three Meta credentials
(`META_SYSTEM_USER_TOKEN`, `META_BUSINESS_ID`, `META_API_VERSION`) can be
set/updated live, no redeploy needed. This exists because environment
variables genuinely can't be live-updated from application code on any
serverless platform — they're baked in per deployment. New `app_settings`
table (zero RLS access for authenticated users, service-role only — this
can hold a live secret) with env vars kept as the automatic fallback when
nothing's set in the DB, so nothing breaks for anyone who hasn't touched
this yet. New sensitive `integrations.manage` permission (SUPER_ADMIN by
default). The token is masked (last 4 chars) everywhere it's shown and
never round-trips to the browser after saving; a blank field on save means
"leave unchanged," never "clear it." **Migration not yet applied to the
live project** — confirmed live that the current pre-migration state falls
back to env vars cleanly with zero disruption to existing Meta features in
the meantime (the DB lookup's error is swallowed by design, logged, not
thrown). Updated one existing test (`permissions.test.ts`'s hardcoded
sensitive-permission count) — full suite (45 tests), typecheck, and build
all pass.

**Confirmed the integration-settings migration is live**, and fixed a real
bug the owner caught from a screenshot of the working page: the Business
Portfolio ID field showed autofilled with the owner's own email —
`autocomplete="off"` doesn't reliably stop this in Chrome. Saving it
unnoticed would have overwritten a working Business ID with garbage.
Added format validation (digits-only for the business ID, version-shaped
for the API version) as a hard backstop that rejects this regardless of
what the browser autofills, verified directly against the exact
autofilled value from the screenshot. Also caught and fixed a latent,
unrelated bug this surfaced: the original schema's `.min(1).optional()`
per field would have rejected a normal blank "leave unchanged" submit
outright, since `.optional()` only skips validation for `undefined`, not
an empty string.

## 2026-08-19

**Confirmed migration `20260723000011_ad_accounts_external_id_unique.sql`
is live** — a second SQL-editor run of the file surfaced `42P07: relation
"idx_ad_accounts_external_unique" already exists`, which only happens once
the first run already succeeded. So the unique-partial-index backstop
against duplicate Meta account links has been applied since (at latest)
this check; `CLAUDE.md`'s "not yet applied" note from the Phase 8 hardening
pass was stale and is now updated. Flagged that the migration file itself
isn't safely re-runnable (its `drop index if exists` only targets the
pre-migration index name) — don't re-run it through the SQL editor again.

**Resolved the open `spend_cap` write-units question** from the Meta
integration hardening pass — ran a live read-write-read-restore test
against a safe $0-spend account (`act_963630549557499`, "DF IT - Darun
Food 03") using the System User token: original raw `spend_cap: "70000"`
(= $700.00), wrote `157`, read back `"15700"` (= $157.00, confirming the
write field is dollars, not cents — a cents write would have read back
`"157"` = $1.57), then restored to `700` and verified the raw value
returned to `"70000"`. `amount_spent` was `"0"` throughout, so no live
delivery was ever at risk. `updateMetaSpendCapFn`'s existing dollars-write
assumption is now confirmed correct; no code change was needed.

**Auto-push approved limit increases to Meta's spend_cap** — closes the
manual step where an admin approves a client's limit increase and someone
still has to go update the linked Meta ad account's spend cap by hand.
After `approve_limit_request` commits, `approveLimitRequestFn`
(`src/server/limit-requests/limit-request.fns.ts`) now calls the new
`syncAndPersistAdAccountSpendCap()` (`src/server/meta/spend-cap-sync.server.ts`)
as a best-effort step, same "never blocks the primary operation" pattern as
the existing notification calls. It reuses the existing
`updateMetaAdAccountSpendCap()`/`fetchMetaAdAccount()` Meta client rather
than adding a parallel Graph API path, and the same USD-only, no-FX-path
rule the manual "Edit spend cap" dialog already enforces (non-USD or
unlinked accounts are skipped as not-applicable, never treated as
failures). The actual branching logic (skip/already-synced/would-pause-
delivery/write) is a pure function, `decideSpendCapSync()`
(`src/lib/meta/spend-cap-sync-decision.ts`), unit tested directly with no
mocks; the Meta-calling core `syncAdAccountSpendCap()` is unit tested
separately with `fetchMetaAdAccount`/`updateMetaAdAccountSpendCap` mocked —
14 new tests, 45 total.

**Approvals are never rolled back on a Meta failure.** The ledger debit,
`current_limit_usd` update, and audit row already commit atomically inside
`approve_limit_request` before any Meta HTTP call is even possible, and the
spec treats approved financial records as immutable — so a Meta-side
failure instead flags the account (`ad_accounts.meta_sync_pending` +
`meta_sync_error` + `meta_sync_attempted_at`, migration
`20260723000013_ad_account_meta_sync_state.sql`), fires a new
`META_SPEND_CAP_SYNC_FAILED` admin notification, and logs. Retried two ways:
the existing daily `/api/cron/meta-sync` job now also calls the new
`retryPendingMetaSpendCapSyncs()` (no new cron entry — avoids any
assumption about the Vercel plan's cron-frequency limits), and admins get an
immediate manual "Retry sync" button + a red out-of-sync banner on the ad
account detail page (`retryMetaSpendCapSyncFn`, `AD_ACCOUNTS_MANAGE`-gated).
Idempotent by construction: the decision function compares Meta's live
spend_cap to the target before writing, so retries/duplicate triggers
converge without re-POSTing.

Audited as `AD_ACCOUNT_UPDATED` with a new, distinct
`metadata.source: 'META_SPEND_CAP_AUTO_SYNC'` — kept separate from the
existing manual-dialog source `META_SPEND_CAP_PUSH'` so the audit trail can
tell an admin's manual push apart from the system's automatic one.

Added a new documented live-DB test procedure (`docs/TESTING.md` §4,
Procedure J) for the full approve → sync flow (success, forced failure,
retry, and idempotency) — matches this codebase's existing Phase 8 split
(Vitest for DB-independent pure logic only, live-project procedures for
DB-enforced flows) rather than introducing a new Supabase-mocking test
pattern.

**Ran Procedure J live** against the real linked account `ADA-0012` and a
throwaway account with a bogus Meta id — real Meta write + audit on
success, correct no-op on a repeat run, correct failure flagging +
notification on a real Graph API error, and the retry cron correctly
picking up the pending row; the real account was fully restored afterward.
This caught one real bug, fixed in the same pass: `already_synced` was
collapsing into the same `synced` status as an actual write, so a retry or
duplicate trigger against an already-in-sync account wrote a redundant
audit row every time. Also visually verified the out-of-sync banner +
"Retry sync" button in a real headless-browser session (screenshots,
logged in via a magic link for a real admin account rather than a shared
password) — renders correctly, click round-trips through the real server
function with the correct toast.

## 2026-08-18

**Added a "Usage" tab** to the ad account detail page (`Overview |
Assignment History | Usage`) — a running total of USD requested/approved
against the account, starting from its opening balance and accumulating
every subsequent approved limit request. No new table or migration needed:
the additive opening-balance model (spec §28) was already recorded on every
`limit_requests` row, just never surfaced as a history view before. Shows a
"Total USD used" summary plus a per-request table (client, approval date,
opening balance, requested, approved, new limit), scoped to the account's
whole lifetime across every client that has held it. Verified against a
real account (`ADA-0012`): one approved request, $700 opening + $100 →
$800, matching the account's live current limit exactly.

**Added a "Spent Amount" column** to the Assignment History table
(after Closing) — `closing_limit_usd − opening_limit_usd` per assignment
period, decimal.js. Implemented as closing-minus-opening rather than the
literally-requested opening-minus-closing, since limits only ever grow
during an assignment; the reverse would show negative numbers on nearly
every row. Shows `—` for the currently-active (not yet released)
assignment, same as the existing Closing column.

**Added a "Limit Requests" tab** to the client detail page, between
Adjustments and Logins — every approved limit request the client has ever
had, across all their ad accounts, most-recent-first. Shows which account,
the approved USD amount, and the approval date in a custom format
(`08:00pm, 7 april 2026`), driven by `approved_at` per the owner's
instruction. Verified live against both real clients with approval
history (7 and 3 requests respectively) — accounts, amounts, and dates all
correct.

**Fixed the `reset_all_data()` orphaned-employees gap** (documented as a
known issue on 2026-08-17): "Clear all data" now also truncates `employees`
(migration `20260723000014`) and resets its code counter, instead of
leaving employee rows behind with dead client links. Dialog copy updated to
mention employees. **Migration not yet applied to the live project** —
needs to be run before the next reset.

## 2026-08-17

**Added a "Fetch" button** to the ad account detail page header — refetches
the account's own data, assignment history, and live Meta data together in
one click, matching the list page's "Refresh" button.

**Added Delete for employees** (blocks if still assigned to any client,
same precaution as client deletion) — while verifying it live, ran into a
confirmed intentional use of the "Clear all data" Danger Zone feature,
which pre-dates the employees feature and doesn't clear
`employees`/`client_employees`, leaving employees orphaned after a reset.
Owner's call: leave that as-is for now. Re-verified the delete feature
itself with a fully self-contained test afterward (creates and cleans up
its own temp data) — works correctly.

**Fixed a real lockout**: a client login (`mehedi.h.pranto@gmail.com`,
CL-0002 DF IT) hit "No active client access" because its
`client_memberships.status` was INACTIVE — with no admin UI to fix it,
requiring a direct database update. Added `setClientMembershipStatusFn` and
`updateClientUserProfileFn` (scoped to the exact user+client pair, never by
user alone) plus a dropdown per row on the client detail page's Logins tab
(Edit profile / Activate / Deactivate) so this is self-service for admins
going forward. Verified live: deactivate/reactivate round-trips correctly,
and a mismatched (user, wrong client) pair correctly touches nothing.

**Employees + Team Members** — a request that arrived as a diagram proposing
to restructure the whole app around `Rush Tracker → Clients → Employees`.
Turned out, after clarification, to mean two additive features, with the
existing ad-account/limit/ledger/payment/Meta domain left completely
untouched:

- **Employees** (agency staff assigned to service clients, admin-only): new
  `employees` + `client_employees` tables (migration `…0012`, `EMP-000N`
  codes), new permissions, `/admin/employees` ("All Employees" reverse
  lookup) and a new "Employees" tab on the client detail page.
- **Team Members** (a client's own staff, self-added with real portal login
  access): no new table — reuses the existing `client_memberships`
  mechanism, just self-service from `/portal/team` instead of admin-only.
  Client-scoped server-side so one client can never touch another's team.
- Seeded the 6 placeholder employees (E1–E6) and wired them to the 3 real
  clients per the owner's diagram; the diagram's 4th client had no real
  counterpart, so that one assignment was explicitly skipped rather than
  faked. Verified live, including the many-to-many case (one employee
  serving two clients).

**Meta Business Portfolio integration** (read, sync, and spend-cap writes) —
the big addition of the day:

- Read-only Graph API integration via a Business Portfolio System User
  token — fetch one account, list/import from the whole Business Portfolio
  (`owned_ad_accounts` + `client_ad_accounts`, not just the former, which
  silently misses most of an agency's managed accounts).
- Background sync (`GET /api/cron/meta-sync`, Vercel Cron, daily) —
  auto-renames drifted account names, notifies admins about new
  unlinked accounts without auto-importing them.
- Pull direction: apply Meta's live spend cap as this app's own
  `current_limit_usd`. Push direction: edit Meta's spend cap from an
  increment-based confirm dialog ("increase by $X"), the only WRITE this
  integration makes to Meta.
- Three distinct "balance" figures added to the admin ad-accounts
  list/detail pages, deliberately never sharing a label: **Remaining**
  (Meta spend headroom), **Current balance** (the assigned client's actual
  ledger due), **Balance owed to Meta** (Meta's own accrued bill) —
  plus a **Meta Due** list column and a red-bell / double-red-bell alert
  for low remaining / high Meta Due.
- Manual **Refresh** button on the ad accounts list (force-refetches past
  the Meta query's cache window).
- Admin bootstrap: provisioned the first SUPER_ADMIN login
  (`mehedi.h.prantoz@gmail.com`) directly against the live Supabase
  project.

**Hardening pass** (a `/code-review --level max` audit, 4 parallel review
angles, over the whole Meta integration) — 7 of 8 findings fixed:

- `updateMetaSpendCapFn` no longer trusts a client-computed absolute
  spend cap; the server now computes the new cap from Meta's own live
  value at write time (closes a stale-baseline race between concurrent
  edits).
- Fixed a real crash bug in `listClientAccountsFn` (missing `current_due`
  on a type-unsafe cast).
- `getAdAccountFn` / `listClientAccountsFn` no longer pay for a full
  cross-client ledger aggregate to resolve one client's due.
- Meta buttons/data now properly hidden from view-only admins instead of
  erroring (permission-gating inconsistency).
- Low-balance bell / Meta Due alert no longer fire on flat USD-scale
  thresholds for non-USD accounts.
- Duplicate-import race narrowed (pre-insert check) and backstopped by a
  new DB migration (`20260723000011`, unique partial index on
  `external_account_id`) — **not yet applied to the live project**.
- **Left open, unresolved**: whether Meta's `spend_cap` write is really in
  dollars or cents was never empirically proven — a live test write was
  blocked by Claude Code's safety classifier. Research favors "dollars"
  3 sources to 1, not conclusive. Do not trust `updateMetaSpendCapFn` with
  a real financial decision until this is confirmed.

**Client portal**:

- Fixed a data over-exposure: the dashboard's "My Ad Accounts" section was
  shipping the full `ad_accounts` row (including the internal `usd_rate`
  and raw `external_account_id`) to the client bundle unrendered. Narrowed
  to only the fields actually displayed.
- Added red/emerald urgency styling to "Current Due" wherever it appears
  client-side (dashboard card, Due page) — previously plain black text
  regardless of how much a client owed.
- Added a **Remaining** column (Meta spend headroom) to `/portal/ad-accounts`
  — via a new, genuinely client-scoped server fn (not a relaxed admin one)
  that filters the Business Portfolio down to only the calling client's own
  accounts before anything leaves the server. Verified live: zero data
  overlap with another client's accounts.
- Added the same low-balance red bell to the client's own ad accounts list,
  with the currency-safety gate applied correctly from the start (the admin
  side needed that fixed after the fact; the client side didn't repeat the
  mistake).

**Repo housekeeping**: pushed to `main` in stages (Meta integration →
hardening pass → portal fixes); `docs/DEPLOYMENT.md` updated with the new
Meta/cron env vars and a note that Vercel's Hobby plan caps cron to daily.
