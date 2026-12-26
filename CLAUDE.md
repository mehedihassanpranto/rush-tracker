# Rush Tracker — Agent Instructions

Rush Tracker is a multi-tenant SaaS for Meta-ads agencies: ad-account limits,
a client ledger (dues in BDT, limits in USD), payments, and a vendor platform
that sells it to agencies and lends them ad accounts from a central pool.
Production: `https://panel.xrush.online` (Hostinger). The first agency is
xRush Agency.

**Read `docs/PROJECT_SPEC.md` before implementing or changing anything.** It is
the source of truth for business rules, financial logic, and security
boundaries. If code conflicts with the spec, the spec wins — except where this
file records a later, owner-approved change (e.g. USD-rate resolution below).
The spec copy is truncated after §85; ask the owner for the rest if needed.

**`docs/HISTORY.md`** is the full feature-by-feature build log (moved out of
this file 2026-10-03). Read the relevant entry before changing a feature — it
holds the reasoning, the verified facts, and the mistakes already made once.
It's frozen; don't add to it.

## Changelog convention

**`CHANGELOG.md` (repo root) gets a dated entry for every day changes are
made** — newest day at the top, grouped by feature/area, not a file list. Add
to today's section when you finish a piece of work. When a change creates a
lasting rule or trap, also add ONE line to the rules below — keep this file
short; detail belongs in the changelog.

## Working agreements

- **Commit and push the same day.** `main` is protected: branch, open a PR, and
  merge only when CI (`.github/workflows/ci.yml`: typecheck, build, unit + live
  tests, Playwright e2e on staging) is green.
- **A merge should deploy, but verify it did** — Hostinger builds `main`
  (hPanel → Deployments). Auto-deploy silently stopped after PR #21 and
  #22–#25 never went live until a deploy was started by hand (2026-10-21);
  it missed #31 too (2026-10-25) — a stuck deploy is the owner's step;
  hPanel's "Redeploy" rebuilds the OLD snapshot, not `main`. After a merge,
  confirm the live bundle changed (`docs/DEPLOYMENT-HOSTINGER.md` §6). A
  migration the new code depends on must be applied to production BEFORE
  merging, and stay backward-compatible: old code may run against it.
- **Never run destructive checks against production.** Live-DB tests and e2e
  target the staging project only (`.env.test`, `docs/STAGING.md`);
  `src/test/live-env.ts` and `e2e/support/env.ts` refuse production's URL.
  Before any `supabase db push`, check `supabase/.temp/project-ref`.
  Production `fhrvtgizyhmxsduwxfwn`, staging `coyqcoefivrgsfsmrncq`.
- **Never delete or rewrite client data in production** (owner's standing
  rule). Before/after production migrations, snapshot counts and dues and
  confirm they match. Verify against throwaway staging data, not real agencies.
- Verify UI changes in a real browser (Playwright against the e2e dev server on
  :3100 with staging), both themes and phone width, zero console errors.
- **Sign-in security** (migration 000055): every guard enforces the 2FA gate
  (`securityGatePath()` in `src/lib/auth/types.ts`); only fns that must work
  mid-sign-in (`src/server/auth/mfa.fns.ts` setup/verify) may use
  `requireSignedIn()`. 2FA is mandatory for platform admins. Any page that takes
  a password or code must render `<form method="post">` (a pre-JS native submit
  must never put credentials in the URL). Public signup is disabled in Supabase
  on purpose; create accounts with the admin API. Auth emails go through
  Hostinger SMTP, and the "Change email address" template must link to
  `/confirm-email?token_hash=…`, never `{{ .ConfirmationURL }}`
  (`docs/DEPLOYMENT-HOSTINGER.md` §4).
- **Monitoring** (migration 000054): a new scheduled job records itself with
  `startCronRun`/`finishCronRun` (`src/server/monitoring/monitoring.service.ts`).
  Server-fn errors are captured by the global middleware in `src/start.ts`. A
  refusal the user caused and can fix (wrong password, expired link) throws
  `UserError` (`src/lib/errors/user-error.ts`) so it isn't logged; add other
  names to `isExpectedError()` only if genuinely normal operation.
- **New database functions are service_role-only by default** (migrations
  000050–52). Never rely on `revoke ... from public` alone. A function an RLS
  policy calls needs `grant execute ... to authenticated` AND an entry in
  `POLICY_HELPERS` (`src/server/security/client-exposure.test.ts`).

## Architecture

- **Three areas**: `/platform` (the vendor; `isPlatformAdmin` only),
  `/agency` (one agency's own data; ADMIN/SUPER_ADMIN), `/client` (one client's
  own data; CLIENT). Renamed from `/admin` and `/portal` on 2026-09-15 —
  `docs/HISTORY.md` still uses the old names. The areas don't cross-link.
  `homePathForUser()` routes a platform admin to `/platform` first.
- **Tenancy**: `organizations` = agencies. Org zero
  (`DEPLOYMENT_ORGANIZATION_ID`, `00000000-…-0001`) is xRush Agency. Every
  tenant table carries `organization_id`. That id isn't a valid RFC-4122 UUID,
  so organization ids use a shape regex (`src/schemas/organization.ts`), not
  `z.uuid()`.
- **`is_platform_admin` (cross-org, vendor) ≠ the `SUPER_ADMIN` role
  (one agency's top admin).** The platform account `rush@xrush.online` is
  deliberately role CLIENT + `is_platform_admin`, with no memberships. Never
  "fix" it to SUPER_ADMIN — that would hand it xRush's books.
  `displayRoleFor()` labels it "Platform Owner".
- **The server layer bypasses RLS** (service-role key), so RLS is only defence
  in depth. Every query in `src/server/**` must scope by the caller's
  `organization_id`: filter reads, tag inserts, and check ownership before
  acting on a row by id. RPCs that act on a row take `p_organization_id`.
- **Platform pool**: ad accounts owned by the platform (`is_platform = true`,
  `organization_id` NULL) are lent to one agency at a time via
  `platform_account_grants`. An agency's accounts = owned ∪ granted, defined
  ONLY in `src/server/ad-accounts/scope.server.ts` (`applyAdAccountScope` is
  synchronous on purpose; mutations use authorize-then-act via
  `loadAccessibleAdAccount`, never `.eq('organization_id', me)`, which
  silently misses granted rows). `operatingOrganizationId()` gives a pool
  account's holder for audit/notifications.
- **NULL trap**: never guard with `organization_id <> p_org` — NULL makes the
  guard silently pass (a real IDOR, fixed in 000036). Use
  `org_can_use_ad_account()` / `EXISTS`.
- **Whose agency** (000078): a client-portal write uses
  `membership.organizationId` (the client's agency), never `user.organizationId`.
  A platform action's audit row / `notifyPlatformAdmins()` row names the agency
  it concerns or `null` — never the platform admin's profile org (org zero =
  xRush's books). The DB refuses a client row tagged with another agency.
- Pool accounts survive an agency's offboarding and "Clear all data". Platform
  support view (`/platform/organizations/$id/data`) is read-only and writes its
  audit row into the VIEWED agency's org, on purpose.
- **Deletion order**: FKs to `organizations` and `auth.users` have no ON DELETE.
  A new table referencing them goes into `OFFBOARD_ORDER`
  (`organization.fns.ts`, + `offboarding.test.ts`) and, if it's business data,
  `WIPE_ORDER` (`maintenance.fns.ts`). Accounts that ever acted can't be
  deleted — deactivate them instead.
- **Agency roles** (000068): an ADMIN's permissions come from their agency's
  role (`user_profiles.agency_role_id`). A permission a server fn checks must
  be in `ROLE_PERMISSION_GROUPS` (a test enforces it), and the page it gates
  goes in `agencyPagePermission()`. Only a Super Admin edits roles or touches
  a Super Admin.
- **Client portal permissions** (000069): a login is an Owner or a Member
  with `requests.create`/`payments.create`/`billing.view`/`team.manage`.
  A client fn that changes or shows money uses `requireClientPermission()`,
  never bare `requireClientMembership()`.
- **Subscriptions**: a suspended org's users are gated in `loadUserOrThrow()`
  and the route guards (platform admins bypass). Any new path that adds an
  active client, ad account or staff login must call `assertPlanAllows()`
  (`src/server/subscription/plan-limits.service.ts`).
- **Multi-client logins**: one login can belong to several clients; the active
  one is the `rt_active_client` cookie (`resolveActiveClientId`), which
  `requireClientMembership()` defaults to. Switching is a hard navigation
  (query keys aren't client-scoped).
- **Notifications**: `notifyAdmins()` needs an `organizationId`;
  `notifyClientMembers()` sets `client_id`; `notifyPlatformAdmins()` for the
  vendor. The unread count is global; the list follows the active client.
- **Telegram**: `notifyTelegram()` addresses exactly one tenant — never loop
  over every agency. `platform_admin` chats use the platform bot
  (`TELEGRAM_PLATFORM_BOT_TOKEN`), agency/client the shared bot
  (`botKindFor()`). A new event type goes into `TELEGRAM_EVENT_TYPES`
  (`src/lib/telegram/event-types.ts`).

## Domain rules and naming traps

- **Similar names, different things** — keep them apart in code and UI:
  - `ad_account_assignments` (account → **client**) vs
    `platform_account_grants` (account → **agency**).
  - `limit_requests` (client raises a cap) vs `platform_account_requests`
    (`AAR-…`, an agency asks the platform for a new account).
  - **Remaining** = Meta `spend_cap − amount_spent`; **Current balance** = the
    client's due (our ledger); **Meta Due / Balance owed to Meta** = Meta's own
    `balance`. Never reuse one label for another. On switched (consumption)
    pages **Remaining Credit** = assigned − consumed (negative = "Overspent");
    there Meta's cap − spent is "Spendable on Meta", Meta Due is "Payable to
    Meta" (agency only), and the headline is Account Position
    (`accountPosition()`) — due and advance never netted across accounts.
  - Team Members (a client's own logins, `client_memberships`) vs the removed
    Employees feature. The `employees`/`client_employees` tables still exist on
    purpose — don't drop them.
- **Money**: due is never stored — always derived from `ledger_entries`
  (`client_financials_usd()`). Corrections only add rows (adjustments, reversals);
  approved records are immutable. Multi-step financial writes are row-locked
  `SECURITY DEFINER` RPCs (`approve_limit_request`, `approve_payment`,
  `submit_payment`, assign/release/transfer). Errors raised as `CODE: message`
  are unwrapped by `friendlyRpcError()`.
  A payment is edited only through `edit_payment` (000080): an approved
  one's amount/rate change reverses its credit and re-posts it (Super Admin
  + reason for anything not pending) — never update those columns directly.
- **Dollar ledger** (owner, 2026-12-17; 000072/000075): the client owes
  dollars. Every `ledger_entries` row carries `debit_usd`/`credit_usd` (NOT
  NULL since 000075) beside the taka — any new writer must set both. Read dues
  through `src/server/clients/dollar-dues.service.ts` (`client_dues_usd`,
  `client_financials_usd`), never the taka functions (kept only for old
  code). Show taka only as `usdToBdt()` = dollars × the client's rate
  (`src/lib/money/currency.ts`), labelled "Owes (USD)" / "Owes (BDT)" with
  the rate; dollars come from taka once, when a payment is approved
  (`currency-guard.test.ts` enforces it). Taka columns are history, never
  rewritten. History was converted once on production (2026-12-22); 000075
  drops the `usd_cutover_*` functions — never recreate or rerun them. Money handed back to a client is a `PAYBACK` row
  via `record_client_payback()` (capped at its dollar credit); a leaving
  client goes through `close_client()` (000074, one transaction).
- **Net Receivable / Amount Payable** = ledger due + spent over limit −
  unused ad balance, over active USD accounts: unused = Σ max(0, min(limit,
  Meta cap) − spent), over = Σ max(0, spent − limit) (owner, 2026-12-16; the
  billed limit, not Meta's cap, is what the client paid for) — display only,
  never stored (`src/lib/money/net-due.ts`, `net-due.service.ts`). Client sees
  ≥ $0 plus a credit balance; agency sees "Net Credit". Clients never see Meta
  Due. Releasing an account settles its unused balance through
  `release_ad_account_with_balance` (000071) — never close an assignment
  without it.
- **Consumption billing** (000077, `docs/CONSUMPTION_ACCOUNTING.md`): an
  agency with `organizations.consumption_since` set bills on Meta spend per
  ad account (due/advance per account, never netted). Read figures only via
  `consumption_balances()` & co. (`consumption.service.ts`). The column has
  NO default on purpose — `createOrganizationFn` switches new agencies; an
  existing one only via `consumption_cutover_apply` (dry-run first, owner
  approval, after deploy). Any handover (release/transfer/close) calls
  `syncAccountBeforeHandover` first. Credit/billing adjustments are
  SUPER_ADMIN-only; system rows are never reversed by hand.
- **USD rate**: `adAccountUsdRate()` (`src/server/exchange-rates/rate.service.ts`)
  — the account's `usd_rate` wins; `0` means inherit the client's rate.
  Assign/transfer copy the client's rate onto the account (000057), so a
  client rate edit reaches accounts only via `apply_rate_to_accounts`. The
  `exchange_rates` table is history only.
- **Credit transfers** ("Move credit", 000058): same client only; move
  `current_limit_usd` between accounts, never the ledger. A pool account →
  platform executes. Meta: source first; `syncAndPersistAdAccountSpendCap`
  defers a destination while its transfer source is out of sync.
- **Platform finance v2** follows `docs/ACCOUNTING_POLICY.md` (defaults in
  `src/lib/finance/accounting-policy.ts`). Meta's prepaid/postpaid billing is
  `meta_billing_mode`, never the client `segment`.
  FIFO stock leaves on `usd_outflows` (Meta bill paid), never on `usd_sales`
  (revenue). Inventory writes go through the 000059 RPCs only;
  `inventory_allocations` / `platform_finance_audit` are insert-only.
  The journal (000061) is posted by triggers on `usd_purchases` /
  `usd_outflows` / `usd_sales` — never post it from app code; a new money
  event needs its own trigger + posting-map row in ACCOUNTING_POLICY.md §8.
  Meta spend (000063) is the change in `meta_amount_spent` between readings
  (`record_meta_spend_readings()`, run by the cron) — never a spend cap, never
  booked negative; pool accounts only.
  Agencies are billed by a trigger on `limit_requests` → APPROVED (pool
  accounts only, 000064); it must never block an approval. Journal lines for
  receivables/advances carry `party_org_id`; closed months refuse postings.
  `toCsv()` escapes formula cells (`= + - @`) — keep every export on it.
  What an agency owes/pays the platform, and its margin, is SUPER_ADMIN-only on
  the agency side (`/agency/finance`; `requireSuperAdmin()`,
  `notifySuperAdmins()`, nav `superAdminOnly`) — never the agency's shared
  Telegram chat (000066).
- **Client segments**: `prepaid` (pays full cost up front), `postpaid` (all
  due). `partial` was dropped from the form (2026-12-25); old rows may still
  carry it — the DB enum keeps it. Segment is read server-side and
  snapshotted on each request.
- Codes (`CL-0001`, `ADA-0001`, `LR-…`, `PAY-…`) are DB sequence defaults —
  the server never sets them; ids stay UUIDs. Proof files live in the private
  `proofs` bucket, served by 60-second signed URLs (`storage.service.ts`).
  Writes go through the server layer with `writeAudit()` after (best-effort) or
  inside the RPC. Pure logic lives in `src/lib/**` so it's unit-testable.
- **A Supabase read stops at 1,000 rows** (`max_rows`, both projects) with no
  error — page with `.order().range()` any read that can grow past it
  (days × accounts does), e.g. `readDailySpend()`.
- **Supabase numerics arrive as JS numbers** at runtime even though the types
  say `string` — wrap with `String(...)` when seeding form defaults (this bug
  broke edit dialogs twice).
- **Meta integration**:
  - Credentials resolve per account via `metaCredentialScopeFor()` →
    `{kind:'platform'}` or `{kind:'organization', id}`. The `META_*` env vars
    are the PLATFORM's (`platform_settings` overrides them); an agency's own are
    in `app_settings`. No org-zero fallback: an agency without credentials has
    no Meta.
  - Listing a portfolio needs BOTH `owned_ad_accounts` and `client_ad_accounts`.
  - Units: `amount_spent`/`spend_cap`/`balance` READ in minor units (normalised
    in `toSummary()`, with `ZERO_DECIMAL_CURRENCIES`), but `spend_cap` WRITES in
    major units (verified live). Don't "fix" the asymmetry.
  - Meta's portfolio edges (`listMetaBusinessAdAccounts`) return STALE
    `amount_spent`/`balance` — for figures shown to users read each account's
    own node (`fetchMetaAdAccounts`). Shown figures live in the `meta_*`
    snapshot columns (`refreshMetaSnapshots()`), display only, never a limit.
  - Money comparisons are USD-only, no FX; threshold alerts check
    `currency === 'USD'` (`LOW_BALANCE_THRESHOLD` ≤ 60, `META_DUE_THRESHOLD`
    50, `src/lib/meta/thresholds.ts`). Format Meta money with
    `formatCurrencyAmount()`, not `formatUsd`/`formatBdt`.
  - Meta Due alerts (000070) fire from `refreshMetaSnapshots()` at each new
    $50 step (`meta_due_alerted_step`, compare-and-set) — any new writer of
    `meta_balance` must go through it. Hourly `/api/cron/meta-due` has its
    own hPanel entry.
  - Dashboard spend is Meta Insights per day (`meta_daily_spend`, 000067,
    `fetchMetaDailySpend`: spend in MAJOR units, account timezone), refreshed
    nightly + on demand — display only, never a limit or the platform's books.
  - Meta's `account_status` is display-only; our `ad_accounts.status` stays
    admin-controlled. Bulk import never sets a limit from Meta's spend cap.
  - Manual spend-cap push/pull/retry on a pool account is platform-only
    (`canMutateSpendCap()`). The automatic push after a limit approval
    (`syncAndPersistAdAccountSpendCap`) must stay ungated, and a Meta failure
    never rolls back an approval (it flags `meta_sync_pending`; the cron retries).
  - A limit request on a pool account can't be approved by the agency — only
    rejected or sent to the platform (`PENDING_PLATFORM_REVIEW`).

## Framework conventions that bit us already

- Stack (don't downgrade or swap): TanStack Start 1.169 as a **Vite plugin**
  (no `app.config.ts`/vinxi), TanStack Router file routes in `src/routes`, Vite
  8, Nitro v3 (`node-server` build on Hostinger), React 19, TS strict,
  Tailwind v4 (CSS-first, `src/styles.css`), shadcn/ui, Supabase
  (`supabase-js` + `@supabase/ssr`), Zod v4 (`z.email()`, not
  `z.string().email()`), React Hook Form, decimal.js.
- Dependencies use `^` ranges, never `"latest"`. Keep `npm audit --omit=dev`
  at 0 — a TanStack Start XSS (GHSA-qx66-fv34-fjm8) sat in production until
  2026-10-27.
- **Import protection** (enforced at build): `*.fns.ts` = `createServerFn`
  endpoints, safe to import anywhere; `*.server.ts` = server-only. Shared
  server helpers live in plain `*.service.ts` modules used only inside handler
  bodies — never export a helper from a `.fns.ts` for another `.fns.ts` to
  import, and never type a param as `ReturnType<typeof getSupabaseAdminClient>`
  in a `.fns.ts` (use `SupabaseClient`). Both break the client build.
- Dev only: `noStaleWorkerSockets()` in `vite.config.ts` stops Vite pooling
  connections to the Nitro dev worker (the worker closes them after ~5 s idle
  → random "socket hang up" overlay). Don't remove it.
- Dev only: e2e in a git worktree needs its own `npm ci` — a symlinked
  `node_modules` makes Vite refuse the dev server's entry files.
- Dev only: a dep Vite's startup scan misses re-bundles React on a cold
  server's first page ("reading 'useEffect'", 504 Outdated Optimize Dep —
  CI's first e2e test). Add it to `optimizeDeps.include`; `DEBUG=vite:deps`
  names it.
- Dev only: `npm run dev` raises Node's header limit to 64 KB — `localhost`
  cookies from other local projects pass 16 KB → Vite 431. Keep the flag.
- `createServerFn().validator(schema)` (`.inputValidator()` is deprecated).
  Request helpers come from `@tanstack/react-start/server`. A thrown error
  comes back as HTTP **200** with a serialized `$TSR/Error` body — an
  IDOR test checks the body, not the status (`client-dashboard-period.spec.ts`).
- HTTP endpoints (cron, webhooks) are files under `src/routes/api/**` with
  `server.handlers`; a top-level `server/` dir is NOT wired in.
- A child route next to a flat leaf turns the leaf into a layout: rename the
  leaf to `….index.tsx`.
- The root `beforeLoad` puts the session in `context.user`; area layouts
  (`src/routes/{platform,agency,client}/route.tsx`) guard on it.
- CSS: global element rules go in `@layer base`, or they beat Tailwind
  utilities. Dark mode is `[data-theme="dark"]`. Use the shared `StatCard`
  (headline figures, hints above the value), `StatStrip` (secondary
  figures in one card), `.num` for figures (sans + tabular digits since
  2026-11-30, not mono — codes use `font-mono`), `StatusRail`. Blue is for
  clickable things only. Pages outside the app areas use `AuthShell`.
- Migrations: never edit an applied one — add a corrective one. A new enum
  value needs its own migration before use; changing an RPC's signature needs
  drop + recreate. The CLI's migration history is in sync with production —
  keep applying through `supabase db push`.

## Security rules (non-negotiable, spec §5, §58–60)

- The browser Supabase client (`src/lib/supabase/client.ts`) is for auth flows
  only; all business reads/writes go through server functions.
- `SUPABASE_SERVICE_ROLE_KEY` is server-only, never `VITE_`-prefixed.
- Every business server fn calls a guard from
  `src/server/auth/guards.server.ts` (`requireUser` / `requireAdmin` /
  `requireClientMembership` / `requirePlatformAdmin`) first. Route guards are
  UX only.
- RLS: SELECT-only policies for `authenticated`, no write policies; tables
  holding secrets or logs get RLS on with zero policies.
- Money: PostgreSQL NUMERIC + RPCs are authoritative; server-side math uses
  decimal.js (`src/lib/money`). Never trust a frontend-computed amount.

## Commands

- `npm run dev` (:3000, needs `.env`), `npm run typecheck`, `npm run build`,
  `npm run generate-routes`
- `npm test` — Vitest unit tests + live-DB tests against staging (skipped
  without `.env.test`). `npx playwright test` — e2e against staging on :3100.
- `npx supabase db push` (needs `SUPABASE_ACCESS_TOKEN`; check the linked ref
  first). Management API (`api.supabase.com/v1/projects/{ref}/…`) for auth
  config and read-only SQL.
- Windows: don't round-trip files through PowerShell 5.1
  `Get-Content`/`Set-Content` (corrupts UTF-8 `§`/`—`).
