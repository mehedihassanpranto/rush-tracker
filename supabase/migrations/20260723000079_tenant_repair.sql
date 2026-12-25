-- 000079 — repair rows filed under the wrong agency (docs/TENANT_ISOLATION_AUDIT.md §2.1).
--
-- Until 000078, a platform action wrote its audit row / notification under the
-- platform admin's PROFILE organization. The platform account's profile sits in
-- org zero (xRush Agency) only because user_profiles.organization_id is NOT
-- NULL, so those rows — including grants, revocations and admin changes about
-- OTHER agencies — showed in xRush Agency's Audit Log.
--
-- This migration only CREATES the repair; it changes no rows when applied.
--
--   select * from public.tenant_repair_audit_candidates();   -- the list
--   select * from public.tenant_repair_apply();              -- dry run (default)
--   select * from public.tenant_repair_apply(false, '<actor uuid>');  -- apply
--
-- Applying it needs the owner's approval. It only re-tags organization_id on
-- audit_logs / notifications — no business data, no money — and records every
-- change, with the old value, in tenant_repair_log, so it can be undone.
--
-- Rules (a row is a candidate only if it is in org zero today AND the rule
-- gives a different answer; xRush Agency's own rows stay where they are):
--   audit_logs written by the platform account (role CLIENT + platform flag),
--   or by the system (no actor) about an ad account:
--     platform settings, plans, webhook, org deleted     -> no agency
--     the platform account's own MFA / password / email  -> no agency
--     Telegram link of the platform chat                 -> no agency
--     ORGANIZATION_*                                     -> that agency (no agency if it is gone)
--     PLATFORM_ACCOUNT_GRANTED                           -> the agency it went to
--     PLATFORM_ACCOUNT_REVOKED                           -> the agency it left
--     a limit request / account request / credit transfer -> the agency it belongs to
--     an ad account                                      -> the agency holding it AT THAT TIME,
--                                                           rebuilt from the grant/revoke history;
--                                                           an ungranted pool account -> no agency
--     PLATFORM_AGENCY_DATA_VIEWED                        -> unchanged (written to the viewed agency on purpose)
--   notifications of the platform account:
--     a limit request / account request / credit transfer / agency payment -> its agency
--     system digests (errors, cron, Meta token)          -> no agency
-- A target agency that no longer exists becomes "no agency".

create table if not exists public.tenant_repair_log (
  id                   bigint generated always as identity primary key,
  table_name           text not null check (table_name in ('audit_logs', 'notifications')),
  row_id               uuid not null,
  kind                 text not null,        -- audit action / notification type
  rule                 text not null,
  old_organization_id  uuid,
  new_organization_id  uuid,
  applied_by           uuid,                 -- no FK: must not block offboarding
  applied_at           timestamptz not null default now()
);

alter table public.tenant_repair_log enable row level security; -- zero policies
revoke all on public.tenant_repair_log from public, anon, authenticated;
grant select, insert on public.tenant_repair_log to service_role;

create or replace function public.tenant_repair_audit_candidates()
returns table (
  table_name           text,
  row_id               uuid,
  kind                 text,
  entity_type          text,
  entity_id            text,
  created_at           timestamptz,
  rule                 text,
  old_organization_id  uuid,
  new_organization_id  uuid
)
language sql
stable
security definer
set search_path = public
as $$
  with
  org0 as (select '00000000-0000-0000-0000-000000000001'::uuid as id),
  -- The platform account(s): platform flag, no agency role. A platform admin
  -- who is also an agency's staff acts for that agency and is left alone.
  platform_actor as (
    select p.user_id
    from user_profiles p
    left join roles r on r.id = p.role_id
    where p.is_platform_admin and coalesce(r.key, 'CLIENT') = 'CLIENT'
  ),
  grant_events as (
    select g.entity_id, g.created_at, g.action,
           case when g.action = 'PLATFORM_ACCOUNT_GRANTED'
                then nullif(g.new_values ->> 'organization_id', '')::uuid
                else nullif(g.old_values ->> 'organization_id', '')::uuid end as org
    from audit_logs g
    where g.entity_type = 'AD_ACCOUNT'
      and g.action in ('PLATFORM_ACCOUNT_GRANTED', 'PLATFORM_ACCOUNT_REVOKED')
  ),
  a as (
    select l.*,
           case when l.entity_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                then l.entity_id::uuid end as eid
    from audit_logs l
    where l.organization_id = (select id from org0)
      and (l.actor_user_id in (select user_id from platform_actor)
           or (l.actor_user_id is null and l.entity_type = 'AD_ACCOUNT'))
  ),
  audit_resolved as (
    select
      a.id, a.action, a.entity_type, a.entity_id, a.created_at, a.organization_id as old_org,
      r.rule, r.new_org
    from a
    left join ad_accounts acc on acc.id = a.eid and a.entity_type = 'AD_ACCOUNT'
    left join platform_account_grants cur on cur.ad_account_id = acc.id
    left join lateral (
      select ge.action, ge.org from grant_events ge
      where ge.entity_id = a.entity_id and ge.created_at <= a.created_at
      order by ge.created_at desc limit 1
    ) prev on acc.is_platform
    left join lateral (
      select ge.action, ge.org from grant_events ge
      where ge.entity_id = a.entity_id and ge.created_at > a.created_at
      order by ge.created_at asc limit 1
    ) nxt on acc.is_platform
    left join limit_requests lr on lr.id = a.eid and a.entity_type = 'LIMIT_REQUEST'
    left join platform_account_requests par on par.id = a.eid and a.entity_type = 'PLATFORM_ACCOUNT_REQUEST'
    left join credit_transfers ct on ct.id = a.eid and a.entity_type = 'CREDIT_TRANSFER'
    cross join lateral (
      select * from (values
        (case
          when a.action in ('TELEGRAM_WEBHOOK_REGISTERED', 'PLATFORM_SETTINGS_UPDATED',
                            'PLATFORM_INTEGRATION_SETTINGS_UPDATED', 'PLATFORM_INTEGRATION_SETTINGS_CLEARED',
                            'SUBSCRIPTION_PLAN_CREATED', 'SUBSCRIPTION_PLAN_UPDATED', 'ORGANIZATION_DELETED')
            then 'platform_level'
          when a.entity_type = 'USER' and a.entity_id = a.actor_user_id::text
            then 'platform_account_own'
          when a.action = 'TELEGRAM_CONNECTED' and a.new_values ->> 'recipient_type' = 'platform_admin'
            then 'platform_chat'
          when a.action = 'PLATFORM_AGENCY_DATA_VIEWED'
            then null -- written to the viewed agency on purpose
          when a.action like 'ORGANIZATION\_%'
            then 'organization_event'
          when a.action = 'PLATFORM_ACCOUNT_GRANTED' then 'grant_to_agency'
          when a.action = 'PLATFORM_ACCOUNT_REVOKED' then 'revoke_from_agency'
          when a.entity_type = 'LIMIT_REQUEST' and lr.id is not null then 'limit_request_agency'
          when a.entity_type = 'PLATFORM_ACCOUNT_REQUEST' and par.id is not null then 'account_request_agency'
          when a.entity_type = 'CREDIT_TRANSFER' and ct.id is not null then 'credit_transfer_agency'
          when acc.id is not null and not acc.is_platform then 'owned_account_agency'
          when acc.id is not null and acc.is_platform then 'pool_account_holder_then'
          else null
        end,
        case
          when a.action in ('TELEGRAM_WEBHOOK_REGISTERED', 'PLATFORM_SETTINGS_UPDATED',
                            'PLATFORM_INTEGRATION_SETTINGS_UPDATED', 'PLATFORM_INTEGRATION_SETTINGS_CLEARED',
                            'SUBSCRIPTION_PLAN_CREATED', 'SUBSCRIPTION_PLAN_UPDATED', 'ORGANIZATION_DELETED')
            then null::uuid
          when a.entity_type = 'USER' and a.entity_id = a.actor_user_id::text then null::uuid
          when a.action = 'TELEGRAM_CONNECTED' and a.new_values ->> 'recipient_type' = 'platform_admin' then null::uuid
          when a.action like 'ORGANIZATION\_%' then a.eid
          when a.action = 'PLATFORM_ACCOUNT_GRANTED' then nullif(a.new_values ->> 'organization_id', '')::uuid
          when a.action = 'PLATFORM_ACCOUNT_REVOKED' then nullif(a.old_values ->> 'organization_id', '')::uuid
          when a.entity_type = 'LIMIT_REQUEST' then lr.organization_id
          when a.entity_type = 'PLATFORM_ACCOUNT_REQUEST' then par.organization_id
          when a.entity_type = 'CREDIT_TRANSFER' then ct.organization_id
          when acc.id is not null and not acc.is_platform then acc.organization_id
          -- a pool account: who held it when the row was written
          when prev.action = 'PLATFORM_ACCOUNT_GRANTED' then prev.org
          when prev.action = 'PLATFORM_ACCOUNT_REVOKED' then null::uuid
          when nxt.action = 'PLATFORM_ACCOUNT_REVOKED' then nxt.org   -- held since before the first logged event
          when nxt.action = 'PLATFORM_ACCOUNT_GRANTED' then null::uuid -- ungranted until then
          else cur.organization_id                                     -- never moved: today's holder
        end)
      ) v(rule, new_org)
    ) r
  ),
  n as (
    select n.*,
           case when n.entity_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                then n.entity_id::uuid end as eid
    from notifications n
    where n.organization_id = (select id from org0)
      and n.user_id in (select user_id from platform_actor)
  ),
  notif_resolved as (
    select
      n.id, n.type, n.entity_type, n.entity_id, n.created_at, n.organization_id as old_org,
      case
        when n.entity_type = 'LIMIT_REQUEST' and lr.id is not null then 'limit_request_agency'
        when n.entity_type = 'PLATFORM_ACCOUNT_REQUEST' and par.id is not null then 'account_request_agency'
        when n.entity_type = 'CREDIT_TRANSFER' and ct.id is not null then 'credit_transfer_agency'
        when n.entity_type = 'AGENCY_PAYMENT_SUBMISSION' and aps.id is not null then 'agency_payment_agency'
        when n.entity_type is null and n.type in ('SYSTEM_ERRORS', 'CRON_FAILED', 'META_TOKEN', 'META_SYNC',
                                                  'META_SPEND_CAP_SYNC_FAILED')
          then 'platform_level'
        else null
      end as rule,
      case
        when n.entity_type = 'LIMIT_REQUEST' then lr.organization_id
        when n.entity_type = 'PLATFORM_ACCOUNT_REQUEST' then par.organization_id
        when n.entity_type = 'CREDIT_TRANSFER' then ct.organization_id
        when n.entity_type = 'AGENCY_PAYMENT_SUBMISSION' then aps.organization_id
        else null::uuid
      end as new_org
    from n
    left join limit_requests lr on lr.id = n.eid and n.entity_type = 'LIMIT_REQUEST'
    left join platform_account_requests par on par.id = n.eid and n.entity_type = 'PLATFORM_ACCOUNT_REQUEST'
    left join credit_transfers ct on ct.id = n.eid and n.entity_type = 'CREDIT_TRANSFER'
    left join agency_payment_submissions aps on aps.id = n.eid and n.entity_type = 'AGENCY_PAYMENT_SUBMISSION'
  ),
  unioned as (
    select 'audit_logs'::text as table_name, id, action as kind, entity_type, entity_id, created_at, rule, old_org, new_org
    from audit_resolved
    union all
    select 'notifications', id, type, entity_type, entity_id, created_at, rule, old_org, new_org
    from notif_resolved
  )
  select u.table_name, u.id, u.kind, u.entity_type, u.entity_id, u.created_at, u.rule, u.old_org,
         -- an agency that no longer exists can't own the row
         case when u.new_org is not null and not exists (select 1 from organizations o where o.id = u.new_org)
              then null::uuid else u.new_org end
  from unioned u
  where u.rule is not null
    and (case when u.new_org is not null and not exists (select 1 from organizations o where o.id = u.new_org)
              then null::uuid else u.new_org end) is distinct from u.old_org
  order by u.table_name, u.created_at;
$$;

create or replace function public.tenant_repair_apply(
  p_dry_run boolean default true,
  p_actor   uuid    default null
)
returns table (table_name text, rule text, new_organization_id uuid, row_count integer)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_audit integer;
  v_notif integer;
  v_expected_audit integer;
  v_expected_notif integer;
begin
  create temp table _tenant_repair on commit drop as
    select * from public.tenant_repair_audit_candidates();

  if not p_dry_run then
    if p_actor is null then
      raise exception 'ACTOR_REQUIRED: Name who is applying the repair';
    end if;

    select count(*) filter (where c.table_name = 'audit_logs'),
           count(*) filter (where c.table_name = 'notifications')
      into v_expected_audit, v_expected_notif
      from _tenant_repair c;

    update audit_logs l
       set organization_id = c.new_organization_id
      from _tenant_repair c
     where c.table_name = 'audit_logs' and l.id = c.row_id
       and l.organization_id is not distinct from c.old_organization_id;
    get diagnostics v_audit = row_count;

    update notifications nn
       set organization_id = c.new_organization_id
      from _tenant_repair c
     where c.table_name = 'notifications' and nn.id = c.row_id
       and nn.organization_id is not distinct from c.old_organization_id;
    get diagnostics v_notif = row_count;

    if v_audit <> v_expected_audit or v_notif <> v_expected_notif then
      raise exception 'REPAIR_DRIFT: rows changed while repairing (audit %/%, notifications %/%) — nothing applied',
        v_audit, v_expected_audit, v_notif, v_expected_notif;
    end if;

    insert into tenant_repair_log (table_name, row_id, kind, rule, old_organization_id, new_organization_id, applied_by)
    select c.table_name, c.row_id, c.kind, c.rule, c.old_organization_id, c.new_organization_id, p_actor
      from _tenant_repair c;
  end if;

  return query
    select c.table_name, c.rule, c.new_organization_id, count(*)::integer
      from _tenant_repair c
     group by c.table_name, c.rule, c.new_organization_id
     order by c.table_name, c.rule, c.new_organization_id nulls first;
end;
$$;

revoke all on function public.tenant_repair_audit_candidates() from public, anon, authenticated;
revoke all on function public.tenant_repair_apply(boolean, uuid) from public, anon, authenticated;
grant execute on function public.tenant_repair_audit_candidates() to service_role;
grant execute on function public.tenant_repair_apply(boolean, uuid) to service_role;
