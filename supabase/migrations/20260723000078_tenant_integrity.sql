-- 000078 — tenant integrity on write (docs/TENANT_ISOLATION_AUDIT.md).
--
-- The 2026-12-25 audit: reads were agency-scoped, but a row could be SAVED
-- under the wrong agency — client-portal writes took the agency from the
-- login's profile, and 17 tables defaulted organization_id to org zero
-- (xRush Agency), so anything that forgot it landed in xRush's books. This
-- makes the database refuse that, whoever writes:
--
--  1. A client-scoped row must carry its client's agency (filled in when
--     omitted, refused when different) — 13 tables.
--  2. A client login and the clients it belongs to share one agency:
--     linking it to another agency's client, or moving its profile while it
--     still belongs to a client, is refused.
--  3. The org-zero defaults are dropped from the business tables (every app
--     insert and all 23 DB functions already pass organization_id; checked
--     on production). user_profiles keeps its default: the signup trigger
--     relies on it, and (2) now catches a profile left there.
--  4. audit_logs / notifications may be agency-less: platform-level events
--     (platform settings, the platform account's own 2FA, system digests)
--     belong to no agency, rather than to org zero.
--  5. user_permissions' RLS policy gains the agency scope it lacked.
--  6. Telegram monitoring: integration_health.details, and the message text
--     + retry bookkeeping on notification_events.
--
-- Backward compatible with the code running when it's applied: old code
-- always passes organization_id, every existing row already matches its
-- client's agency (0 mismatches on production), and nothing old writes NULL.

-- ---------------------------------------------------------------------------
-- 1. A client-scoped row carries its client's agency
-- ---------------------------------------------------------------------------
create or replace function public.enforce_client_organization()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org uuid;
begin
  if new.client_id is null then
    return new;
  end if;
  select c.organization_id into v_org from public.clients c where c.id = new.client_id;
  if v_org is null then
    return new; -- the client_id FK reports a missing client
  end if;
  if new.organization_id is null then
    new.organization_id := v_org;
  elsif new.organization_id <> v_org then
    raise exception 'WRONG_AGENCY: This % row belongs to a client of another agency', tg_table_name
      using errcode = 'P0001',
            detail = format('client %s is in agency %s; the row was tagged %s', new.client_id, v_org, new.organization_id);
  end if;
  return new;
end;
$$;

do $$
declare
  t text;
begin
  foreach t in array array[
    'ad_account_assignments', 'adjustments', 'advance_adjustment_requests',
    'client_employees', 'client_memberships', 'credit_transfers',
    'ledger_entries', 'limit_requests', 'notifications', 'payment_requests',
    'payments', 'telegram_link_requests', 'telegram_subscriptions'
  ] loop
    execute format('drop trigger if exists trg_%s_client_org on public.%I', t, t);
    execute format(
      'create trigger trg_%s_client_org before insert or update of client_id, organization_id on public.%I
         for each row execute function public.enforce_client_organization()', t, t);
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- 2. A client login lives in its clients' agency
-- ---------------------------------------------------------------------------
create or replace function public.enforce_membership_login_organization()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_login_org  uuid;
  v_client_org uuid;
begin
  select p.organization_id into v_login_org from public.user_profiles p where p.user_id = new.user_id;
  select c.organization_id into v_client_org from public.clients c where c.id = new.client_id;
  if v_login_org is not null and v_client_org is not null and v_login_org <> v_client_org then
    raise exception 'WRONG_AGENCY: This login belongs to another agency than the client'
      using errcode = 'P0001',
            detail = format('login %s is in agency %s; client %s is in agency %s',
                            new.user_id, v_login_org, new.client_id, v_client_org);
  end if;
  return new;
end;
$$;

drop trigger if exists trg_client_memberships_login_org on public.client_memberships;
create trigger trg_client_memberships_login_org
  before insert or update of user_id, client_id on public.client_memberships
  for each row execute function public.enforce_membership_login_organization();

create or replace function public.enforce_profile_membership_organization()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (
    select 1
    from public.client_memberships m
    join public.clients c on c.id = m.client_id
    where m.user_id = new.user_id
      and c.organization_id <> new.organization_id
  ) then
    raise exception 'WRONG_AGENCY: This login still belongs to a client of its current agency'
      using errcode = 'P0001',
            detail = format('user %s cannot move to agency %s while it has client memberships elsewhere',
                            new.user_id, new.organization_id);
  end if;
  return new;
end;
$$;

drop trigger if exists trg_user_profiles_membership_org on public.user_profiles;
create trigger trg_user_profiles_membership_org
  before update of organization_id on public.user_profiles
  for each row
  when (old.organization_id is distinct from new.organization_id)
  execute function public.enforce_profile_membership_organization();

-- Trigger functions: nobody calls these directly (000050–52 rule).
do $$
declare
  f text;
begin
  foreach f in array array[
    'public.enforce_client_organization()',
    'public.enforce_membership_login_organization()',
    'public.enforce_profile_membership_organization()'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- 3. No "first agency" fallback on business tables
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array[
    'ad_account_assignments', 'ad_accounts', 'adjustments', 'attachments',
    'audit_logs', 'client_employees', 'client_memberships', 'clients',
    'employees', 'exchange_rates', 'ledger_entries', 'limit_requests',
    'notifications', 'payment_requests', 'payments', 'usd_margin_entries'
  ] loop
    execute format('alter table public.%I alter column organization_id drop default', t);
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. Platform-level audit rows and notifications belong to no agency
-- ---------------------------------------------------------------------------
alter table public.audit_logs alter column organization_id drop not null;
comment on column public.audit_logs.organization_id is
  'The agency this entry is about (its Audit Log shows it). NULL = a platform-level event (platform settings, the platform account''s own sign-in events) — never org zero by default (000078).';

alter table public.notifications alter column organization_id drop not null;
comment on column public.notifications.organization_id is
  'The agency the event is about. NULL for a platform-level notification to platform admins (000078).';

-- ---------------------------------------------------------------------------
-- 5. user_permissions: an admin sees only their own agency's logins' rows
-- ---------------------------------------------------------------------------
drop policy if exists user_permissions_select on public.user_permissions;
create policy user_permissions_select on public.user_permissions
  for select to authenticated
  using (
    user_id = (select auth.uid())
    or (
      is_admin()
      and exists (
        select 1 from public.user_profiles p
        where p.user_id = user_permissions.user_id
          and p.organization_id = current_org_id()
          and is_org_active(p.organization_id)
      )
    )
    or is_platform_admin()
  );

-- ---------------------------------------------------------------------------
-- 6. Telegram monitoring
-- ---------------------------------------------------------------------------
alter table public.integration_health
  add column if not exists details jsonb;
comment on column public.integration_health.details is
  'Provider-specific facts from the last check — for Telegram: webhook URL, pending updates, last error, whether it was re-registered (000078).';

alter table public.notification_events
  add column if not exists message_text  text,
  add column if not exists retry_count   integer not null default 0,
  add column if not exists last_retry_at timestamptz;
comment on column public.notification_events.message_text is
  'The exact text sent (or attempted) — lets the hourly job retry a failed send (000078).';
