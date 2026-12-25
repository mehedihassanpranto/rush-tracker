# Tenant isolation and Telegram audit (2026-12-25)

Owner's report: a client of **xRush Digital** submitted a limit request and it
appeared in **xRush Agency**'s portal; Telegram notifications "stopped".
Phases 1–2 were read-only (production and staging, read-only SQL; code at
`main` a2d84dc). This file is the record; the fixes are listed at the end.

The codebase's tenant column is `organization_id` (an agency =
`organizations` row), not `agency_id`.

## Phase 1 — tenant isolation

### The reported incident

Not in either database. On production, xRush Digital has never had a client,
a limit request or any activity after 2026-09-19; staging has no such agency.
Every production limit request carries its own client's agency.

### Causes, ranked

**(a) Agency taken from the wrong record on writes — confirmed, two forms.**

1. *Client-portal writes* tag rows with `user.organizationId` — the login's
   `user_profiles.organization_id` — instead of the client's own agency
   (`createLimitRequestFn`, `cancelMyLimitRequestFn`, `submitPaymentFn`,
   `cancelMyPaymentFn`, `getMyDueFn`, `listMyTeamFn`, the client dashboard
   period functions, Telegram client linking). Session memberships
   (`loadUserOrThrow`) carried no agency at all. The two disagree whenever a
   client login's profile isn't in its client's agency — and a new login's
   profile starts in **org zero (xRush Agency)** (the column default, set by
   the signup trigger), then `provisionClientLogin()` moved it with an
   **unchecked** update. A failed update leaves the login in xRush Agency:
   its requests land in xRush Agency's queue and are missing from its own
   agency's — exactly the reported symptom. No production row is affected
   today.
2. *Platform actions* write audit rows with `actor.organizationId`, and the
   platform account's profile is org zero by design. So the creation of other
   agencies (with their admins' names and emails), their admins' status
   changes, pool grants/revokes for other agencies, pool-account imports and
   platform settings were filed under **xRush Agency** — and xRush's Audit Log
   page (`listAuditLogsFn`, filtered by the viewer's agency) shows them to
   xRush staff with `audit_logs.view`. `notifyPlatformAdmins()` tagged its
   notifications the same way. **This is a live leak.**

**(b) A read with no agency filter — not found.** All 404 server queries on
agency tables were scanned; the 164 without a visible filter are platform-only
(`requirePlatformAdmin`), a by-id read after an agency-scoped check, cron
jobs, or client reads filtered by the client. Minor: `approveLimitRequestFn`
reads a request's `is_platform` by id before scoping (reveals only whether a
foreign request is on a pool account); the Meta import's "already imported"
check spans all agencies (unique index).

**(c) RLS — low risk.** RLS is on for all 64 tables; policies are SELECT-only
for `authenticated` and scope by `current_org_id()`; the 8 views are
`security_invoker` with no grants; `authenticated` has no write grants. Gap:
`user_permissions`' policy (`user_id = auth.uid() OR is_admin()`) has no
agency scope. The server layer uses the service role by design (CLAUDE.md),
so its filters are the real boundary and RLS is defence in depth.

No endpoint accepts an organization id from input except platform-only ones,
where picking an agency is the point.

### Table audit (main tables)

| Table | org column | RLS policy | Read by | Risk |
|---|---|---|---|---|
| limit_requests | NOT NULL | own agency ∧ (admin ∨ client member) | limit-request.fns, dashboard, reports | **Medium** — client insert used the profile org |
| platform_account_requests | NOT NULL | own agency ∨ platform | account-request.fns, platform | Low |
| ad_accounts | NULL for pool | owner ∨ grant holder | `applyAdAccountScope` everywhere | Low |
| clients, client_memberships | NOT NULL | own agency | client.fns, auth | Low |
| payments, payment_requests | NOT NULL | own agency ∧ (admin ∨ member) | payment.fns | **Medium** — client insert used the profile org |
| ledger_entries, adjustments, credit_transfers, advance_adjustment_requests | NOT NULL | own agency (+ permission) / none | RPCs with `p_organization_id` | Low |
| agency_payments, agency_payment_submissions, usd_sales | partly nullable | none (server only) | agency-finance, platform | Low |
| notifications | NOT NULL | own user ∧ agency | notification.fns (by user) | Low — platform rows tagged xRush |
| audit_logs | NOT NULL | own agency ∧ permission | audit.fns | **High — live leak** |
| telegram_subscriptions, telegram_link_requests, notification_events | nullable | none (server only) | telegram.* | Low |
| attachments + `proofs` bucket | NOT NULL | own agency | via the request row; 60 s signed URLs | Low |
| user_permissions | — | **not agency-scoped** | auth | Low |

### Mis-tagged rows (production, 2026-12-25)

All client-scoped tables (13), active assignments and open limit requests
against the account holder, and attachments: **0**. Exceptions:

- **audit_logs** written by a platform admin and filed under xRush Agency but
  about another agency or about no agency: other agencies' creation/admin
  rows, Arrow's pool grants/revokes, the unheld pool import of ADA-0327, and
  platform-level rows (webhook registration, the platform owner's own MFA).
  The repair function lists them exactly (`tenant_repair_audit_candidates()`).
- **notifications**: 5 platform-owner notifications for Arrow's limit
  requests (LR-000114, LR-000212, LR-000220, LR-000291, LR-000317) tagged
  xRush — plus the other `notifyPlatformAdmins()` rows the repair lists.

## Phase 2 — Telegram

- **Design:** two bots, one webhook each (`/api/telegram/webhook`,
  `/api/telegram/webhook/platform`), used only for linking chats. Messages go
  out inline from the server function after its write; crons (`meta-sync`
  daily, `meta-due` hourly) run from Hostinger.
- **Checks:** `TELEGRAM_BOT_TOKEN` and `TELEGRAM_PLATFORM_BOT_TOKEN` valid
  (`getMe` ok); `getWebhookInfo` URL = production, 0 pending, no last error;
  both routes 401 without the secret. `notifyTelegram` never throws but logs
  every attempt with Telegram's reply to `notification_events`. 403
  deactivates the chat; a migrated group is followed; other 400s (chat not
  found) were logged but the chat stayed active; failed sends were never
  retried (one timeout on 2026-12-14 was lost). Crons: 168 `meta-due` and 7
  `meta-sync` runs in 7 days, 0 failures.
- **Recipient scoping:** one function (`resolveRecipientIds`) addresses one
  agency, one client, or every active platform admin; no unscoped subscriber
  query.
- **Root cause: no outage.** Sends succeeded every day through 2026-12-24.
  It looks stopped because (1) there has been no business activity since
  2026-12-18 — only Meta alerts went out; (2) only two chats were ever linked
  (xRush Agency's group, the platform owner's) — Arrow Solutions and every
  client never linked one, so their events are `skipped_no_subscription`;
  (3) platform events go to the platform bot, not the xRush group.
  Secondary: no retry, no health check or alert outside Telegram.

## Fixes (Phase 3, 2026-12-26)

See the 2026-12-26 CHANGELOG entry. In short: client writes take the
client's agency; mismatched memberships are dropped at sign-in; migration
000078 refuses a row whose agency differs from its client's (13 tables), a
membership into another agency's client, and a profile moved away from its
clients' agency, and drops the org-zero defaults; platform audit rows and
notifications go to the agency they concern (or to none); `user_permissions`
policy scoped; Telegram structured results, 400 deactivation, retries, a
daily health check with self-healing webhook registration and an in-app
alert.

### Repair dry run (production, read-only, 2026-12-26)

`tenant_repair_audit_candidates()` (000079), run as a plain read-only
SELECT before the migration was applied there. 46 rows; nothing changed.

| Table | Rows | Goes to |
|---|---|---|
| audit_logs | 8 `PLATFORM_ACCOUNT_GRANTED`, 2 `PLATFORM_ACCOUNT_REVOKED`, 2 `ORGANIZATION_ADMIN_CREATED` | Arrow Solutions |
| audit_logs | 1 `ORGANIZATION_CREATED`, 1 `ORGANIZATION_UPDATED` | xRush Digital |
| audit_logs | 6 `AD_ACCOUNT_RENAMED`, 2 `AD_ACCOUNT_UPDATED`, 1 `AD_ACCOUNT_CREATED` (ungranted pool accounts), 3 `TELEGRAM_WEBHOOK_REGISTERED`, 1 `MFA_ENABLED` and 1 `TELEGRAM_CONNECTED` (the platform account's own) | no agency |
| notifications | 5 `LIMIT_REQUEST_SENT_TO_PLATFORM`, 3 `CREDIT_TRANSFER_SENT_TO_PLATFORM`, 1 `AD_ACCOUNT_REQUESTED` | Arrow Solutions |
| notifications | 9 `SYSTEM_ERRORS` | no agency |

The 14 audit rows about other agencies are the ones xRush Agency's Audit
Log showed. Kept where they are: xRush's own rows (e.g. the other 5 grants
and 19 revocations, 236 limit-request approvals of xRush's requests, and 240
account updates made while xRush held the account), and the support-view rows written to the viewed
agency on purpose. **Applied on production 2026-12-26** with the owner's go (`tenant_repair_apply(false,
<platform owner>)`): the same 46 rows, each in `tenant_repair_log` with its old
value; 0 candidates left; totals and dues unchanged.

Still in xRush Agency's log: 3 rows from 2026-09-14 (Arrow's creation, with
its admin's email; a since-deleted org's status change and deletion), written
by xRush's own Super Admin while that login ran the vendor side — before the
platform account existed. The repair's rules cover only the platform account,
so they were not in the approved list.

Not repaired (left as is): `META_SYNC` digests and `META_SPEND_CAP_SYNC_FAILED`
alerts that went to xRush Agency's admins about pool accounts nobody held —
they are those users' own bell items, and the code no longer sends them.
