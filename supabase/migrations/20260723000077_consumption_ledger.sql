-- Consumption-based accounting, step 2 of 2 (owner, 2026-12-25).
--
-- A client owes what their ad accounts actually SPENT, not the credit put on
-- them. Per ad account:
--   assigned  = credit put on the account (top-ups, assignment credit, moves, credit adjustments)
--   consumed  = Meta spend (daily Insights) − usage reversals
--   remaining = assigned − consumed                      (unused ad credit)
--   billable  = consumed + billing adjustments
--   paid      = payments + allocations + advance moves in − advance moves out − refunds
--   due       = max(0, billable − paid),  advance = max(0, paid − billable)
-- Payments with no ad account sit in the client's "unallocated" bucket
-- (ad_account_id NULL), together with client-level billing adjustments, and
-- are applied to the oldest due first.
--
-- ONE implementation: consumption_effects() → consumption_balances() →
-- consumption_client_balances() / consumption_org_totals(). Everything else
-- (UI, reports, notifications) reads those.
--
-- Backward compatibility: everything that writes new-type rows is gated on
-- organizations.consumption_since (set by consumption_cutover_apply()). The
-- old code never runs against a switched organization, so it never sees the
-- new rows; until the switch, every function behaves exactly as before.
--
-- Rows are never edited or deleted. A correction is a REVERSAL row naming the
-- entry it cancels (reverses_entry_id, unique: nothing is reversed twice).
-- Amounts: money types use debit_usd / credit_usd; credit-only types
-- (assignment, moves, credit adjustments) leave both 0 and carry usd_amount.

-- ---------------------------------------------------------------------------
-- 1. Columns
-- ---------------------------------------------------------------------------

alter table public.ledger_entries
  add column if not exists ad_account_id     uuid references public.ad_accounts (id),
  add column if not exists idempotency_key   text,
  add column if not exists reverses_entry_id uuid references public.ledger_entries (id),
  add column if not exists details           jsonb;

alter table public.ledger_entries
  add constraint ledger_entries_idempotency_key_key unique (idempotency_key),
  add constraint ledger_entries_reverses_entry_id_key unique (reverses_entry_id);

create index if not exists idx_ledger_entries_ad_account on public.ledger_entries (ad_account_id);
create index if not exists idx_ledger_entries_reference on public.ledger_entries (reference_type, reference_id);

alter table public.ledger_entries
  add constraint ledger_entries_consumption_shape check (
    case type
      when 'CREDIT_ASSIGNMENT'      then usd_amount > 0  and debit_usd = 0 and credit_usd = 0
      when 'ASSIGNMENT_REVERSAL'    then usd_amount > 0  and debit_usd = 0 and credit_usd = 0
      when 'CREDIT_TRANSFER_OUT'    then usd_amount > 0  and debit_usd = 0 and credit_usd = 0
      when 'CREDIT_TRANSFER_IN'     then usd_amount > 0  and debit_usd = 0 and credit_usd = 0
      when 'CREDIT_ADJUSTMENT'      then usd_amount <> 0 and debit_usd = 0 and credit_usd = 0
      when 'CREDIT_CONSUMPTION'     then debit_usd > 0  and credit_usd = 0
      when 'USAGE_REVERSAL'         then credit_usd > 0 and debit_usd = 0
      when 'PAYMENT_ALLOCATION'     then credit_usd > 0 and debit_usd = 0
      when 'ADVANCE_ADJUSTMENT_OUT' then debit_usd > 0  and credit_usd = 0
      when 'ADVANCE_ADJUSTMENT_IN'  then credit_usd > 0 and debit_usd = 0
      else true
    end
    and (
      type not in ('CREDIT_ASSIGNMENT', 'ASSIGNMENT_REVERSAL', 'CREDIT_TRANSFER_OUT',
                   'CREDIT_TRANSFER_IN', 'CREDIT_ADJUSTMENT', 'CREDIT_CONSUMPTION',
                   'USAGE_REVERSAL', 'PAYMENT_ALLOCATION', 'ADVANCE_ADJUSTMENT_OUT',
                   'ADVANCE_ADJUSTMENT_IN')
      or ad_account_id is not null
    )
  );

-- Which ad account a payment pays (NULL = unallocated, applied oldest due first).
alter table public.payments
  add column if not exists ad_account_id uuid references public.ad_accounts (id);

-- The day an agency's books switched to consumption billing; NULL = not yet.
-- No column default on purpose: old code (and the old code's CI tests on
-- staging) must keep creating unswitched agencies while this migration is
-- live ahead of the merge. The new code sets it when it creates an agency.
alter table public.organizations
  add column if not exists consumption_since date;

-- ---------------------------------------------------------------------------
-- 2. Advance adjustment requests (moving advance between one client's accounts)
-- ---------------------------------------------------------------------------

create sequence if not exists public.advance_adjustment_seq;

create table if not exists public.advance_adjustment_requests (
  id                uuid primary key default gen_random_uuid(),
  request_number    text not null unique
                      default ('ADV-' || lpad(nextval('public.advance_adjustment_seq')::text, 4, '0')),
  organization_id   uuid not null references public.organizations (id),
  client_id         uuid not null references public.clients (id),
  source_account_id uuid not null references public.ad_accounts (id),
  target_account_id uuid not null references public.ad_accounts (id),
  amount_usd        numeric(18, 2) not null check (amount_usd > 0),
  status            text not null default 'PENDING'
                      check (status in ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED')),
  note              text,
  requested_by      uuid references auth.users (id),
  requested_at      timestamptz not null default now(),
  reviewed_by       uuid references auth.users (id),
  reviewed_at       timestamptz,
  rejection_reason  text,
  out_entry_id      uuid references public.ledger_entries (id),
  in_entry_id       uuid references public.ledger_entries (id),
  idempotency_key   text unique,
  check (source_account_id <> target_account_id)
);

create index if not exists idx_advance_adjustments_client
  on public.advance_adjustment_requests (client_id, status);
create index if not exists idx_advance_adjustments_org
  on public.advance_adjustment_requests (organization_id, status);

-- Read and written only by the server (service role), like credit_transfers.
alter table public.advance_adjustment_requests enable row level security;

-- ---------------------------------------------------------------------------
-- 3. Helpers
-- ---------------------------------------------------------------------------

create or replace function public.org_consumption_live(p_organization_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (select consumption_since is not null from public.organizations where id = p_organization_id),
    false);
$$;

-- The agency's owner (SUPER_ADMIN) — the only role that may post or reverse
-- credit and billing adjustments.
create or replace function public.is_org_owner(p_actor uuid, p_organization_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.user_profiles up
    join public.roles r on r.id = up.role_id
    where up.user_id = p_actor
      and up.organization_id = p_organization_id
      and up.status = 'ACTIVE'
      and r.key = 'SUPER_ADMIN'
  );
$$;

-- ---------------------------------------------------------------------------
-- 4. THE calculation
-- ---------------------------------------------------------------------------

-- One row per effect of each ledger entry, in USD, on one (client, account)
-- bucket. An allocation has two effects (unallocated −, account +); a
-- reversal negates every effect of the entry it names. Old rows that predate
-- ad_account_id reach their account through their limit request / payment.
create or replace function public.consumption_effects(
  p_organization_id uuid,
  p_client_id       uuid default null
)
returns table (
  entry_id      uuid,
  client_id     uuid,
  ad_account_id uuid,
  created_at    timestamptz,
  entry_type    text,
  assigned      numeric,
  consumed      numeric,
  billing       numeric,
  paid          numeric
)
language sql
stable
security definer
set search_path = public
as $$
  with le as (
    select l.*,
      coalesce(
        l.ad_account_id,
        case
          when l.type = 'LIMIT_APPROVAL' and l.reference_type = 'LIMIT_REQUEST'
            then (select lr.ad_account_id from public.limit_requests lr where lr.id::text = l.reference_id)
          when l.type = 'PAYMENT' and l.reference_type = 'PAYMENT'
            then (select p.ad_account_id from public.payments p where p.id::text = l.reference_id)
        end
      ) as acct
    from public.ledger_entries l
    where l.organization_id = p_organization_id
      and (p_client_id is null or l.client_id = p_client_id)
  ),
  base as (
    select le.id, le.client_id, le.acct, le.created_at, le.type::text as t,
      (case le.type
         when 'LIMIT_APPROVAL'      then le.debit_usd
         when 'CREDIT_ASSIGNMENT'   then le.usd_amount
         when 'ASSIGNMENT_REVERSAL' then -le.usd_amount
         when 'CREDIT_TRANSFER_IN'  then le.usd_amount
         when 'CREDIT_TRANSFER_OUT' then -le.usd_amount
         when 'CREDIT_ADJUSTMENT'   then le.usd_amount
         else 0 end)::numeric as assigned,
      (case le.type
         when 'CREDIT_CONSUMPTION' then le.debit_usd
         when 'USAGE_REVERSAL'     then -le.credit_usd
         else 0 end)::numeric as consumed,
      (case le.type
         when 'ADJUSTMENT_DEBIT'  then le.debit_usd
         when 'ADJUSTMENT_CREDIT' then -le.credit_usd
         else 0 end)::numeric as billing,
      (case le.type
         when 'PAYMENT'                then le.credit_usd
         when 'PAYBACK'                then -le.debit_usd
         when 'PAYMENT_ALLOCATION'     then le.credit_usd
         when 'ADVANCE_ADJUSTMENT_IN'  then le.credit_usd
         when 'ADVANCE_ADJUSTMENT_OUT' then -le.debit_usd
         else 0 end)::numeric as paid
    from le
    where le.type <> 'REVERSAL'
    union all
    -- the unallocated side of an allocation
    select le.id, le.client_id, null::uuid, le.created_at, le.type::text, 0, 0, 0, -le.credit_usd
    from le
    where le.type = 'PAYMENT_ALLOCATION'
  )
  select b.id, b.client_id, b.acct, b.created_at, b.t, b.assigned, b.consumed, b.billing, b.paid
  from base b
  union all
  select r.id, b.client_id, b.acct, r.created_at, 'REVERSAL',
         -b.assigned, -b.consumed, -b.billing, -b.paid
  from le r
  join base b
    on b.id = coalesce(r.reverses_entry_id,
                       case when r.reference_type = 'LEDGER_ENTRY' then
                         (select x.id from public.ledger_entries x where x.id::text = r.reference_id)
                       end)
  where r.type = 'REVERSAL';
$$;

-- Per (client, ad account) bucket; ad_account_id NULL = the client's
-- unallocated bucket. BDT = USD × the account's rate (0 = the client's).
create or replace function public.consumption_balances(
  p_organization_id uuid,
  p_client_id       uuid default null
)
returns table (
  client_id     uuid,
  ad_account_id uuid,
  assigned_usd  numeric,
  consumed_usd  numeric,
  remaining_usd numeric,
  billable_usd  numeric,
  paid_usd      numeric,
  due_usd       numeric,
  advance_usd   numeric,
  status        text,
  usd_rate      numeric,
  due_bdt       numeric,
  advance_bdt   numeric,
  needs_review  boolean
)
language sql
stable
security definer
set search_path = public
as $$
  with s as (
    select e.client_id, e.ad_account_id,
      round(sum(e.assigned), 2) as assigned,
      round(sum(e.consumed), 2) as consumed,
      round(sum(e.consumed) + sum(e.billing), 2) as billable,
      round(sum(e.paid), 2) as paid
    from public.consumption_effects(p_organization_id, p_client_id) e
    group by e.client_id, e.ad_account_id
  ),
  f as (
    select s.*,
      greatest(0, s.billable - s.paid) as due,
      greatest(0, s.paid - s.billable) as advance,
      coalesce(nullif(a.usd_rate, 0), nullif(c.usd_rate, 0)) as rate
    from s
    join public.clients c on c.id = s.client_id
    left join public.ad_accounts a on a.id = s.ad_account_id
  )
  select f.client_id, f.ad_account_id, f.assigned, f.consumed, f.assigned - f.consumed,
    f.billable, f.paid, f.due, f.advance,
    case
      when f.billable = 0 and f.paid = 0 then 'NO_ACTIVITY'
      when f.advance > 0 then 'ADVANCE'
      when f.due = 0 and f.billable > 0 then 'PAID'
      when f.paid > 0 and f.due > 0 then 'PARTIALLY_PAID'
      else 'UNPAID'
    end,
    f.rate,
    case when f.rate is null then null else round(f.due * f.rate, 2) end,
    case when f.rate is null then null else round(f.advance * f.rate, 2) end,
    (f.ad_account_id is not null and f.assigned - f.consumed < 0)
  from f;
$$;

-- Client roll-up: dues and advances are summed per bucket, never netted
-- across accounts (moving advance needs an explicit advance adjustment).
create or replace function public.consumption_client_balances(
  p_organization_id uuid,
  p_client_id       uuid default null
)
returns table (
  client_id        uuid,
  assigned_usd     numeric,
  consumed_usd     numeric,
  remaining_usd    numeric,
  billable_usd     numeric,
  paid_usd         numeric,
  due_usd          numeric,
  advance_usd      numeric,
  unallocated_usd  numeric,
  due_bdt          numeric,
  advance_bdt      numeric,
  status           text,
  review_accounts  integer
)
language sql
stable
security definer
set search_path = public
as $$
  with b as (select * from public.consumption_balances(p_organization_id, p_client_id)),
  r as (
    select b.client_id,
      sum(b.assigned_usd) as assigned, sum(b.consumed_usd) as consumed,
      sum(b.remaining_usd) as remaining, sum(b.billable_usd) as billable,
      sum(b.paid_usd) as paid, sum(b.due_usd) as due, sum(b.advance_usd) as advance,
      coalesce(sum(b.advance_usd) filter (where b.ad_account_id is null), 0) as unallocated,
      sum(b.due_bdt) as due_bdt, sum(b.advance_bdt) as advance_bdt,
      count(*) filter (where b.needs_review)::integer as review
    from b
    group by b.client_id
  )
  select r.client_id, r.assigned, r.consumed, r.remaining, r.billable, r.paid, r.due, r.advance,
    r.unallocated, r.due_bdt, r.advance_bdt,
    case
      when r.billable = 0 and r.paid = 0 then 'NO_ACTIVITY'
      when r.due > 0 and r.paid > 0 then 'PARTIALLY_PAID'
      when r.due > 0 then 'UNPAID'
      when r.advance > 0 then 'ADVANCE'
      when r.billable > 0 then 'PAID'
      else 'NO_ACTIVITY'
    end,
    r.review
  from r;
$$;

create or replace function public.consumption_org_totals(p_organization_id uuid)
returns table (
  assigned_usd  numeric,
  consumed_usd  numeric,
  remaining_usd numeric,
  billable_usd  numeric,
  paid_usd      numeric,
  due_usd       numeric,
  advance_usd   numeric,
  due_bdt       numeric,
  advance_bdt   numeric,
  clients_owing integer,
  review_accounts integer
)
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(sum(assigned_usd), 0), coalesce(sum(consumed_usd), 0),
    coalesce(sum(remaining_usd), 0), coalesce(sum(billable_usd), 0), coalesce(sum(paid_usd), 0),
    coalesce(sum(due_usd), 0), coalesce(sum(advance_usd), 0),
    coalesce(sum(due_bdt), 0), coalesce(sum(advance_bdt), 0),
    (count(*) filter (where due_usd > 0))::integer,
    coalesce(sum(review_accounts), 0)::integer
  from public.consumption_client_balances(p_organization_id, null);
$$;

-- One bucket's figures (locks nothing; callers lock first).
create or replace function public.consumption_bucket(
  p_organization_id uuid,
  p_client_id       uuid,
  p_ad_account_id   uuid
)
returns table (
  assigned numeric, consumed numeric, remaining numeric, billable numeric,
  paid numeric, due numeric, advance numeric
)
language sql
stable
security definer
set search_path = public
as $$
  select b.assigned_usd, b.consumed_usd, b.remaining_usd, b.billable_usd, b.paid_usd,
         b.due_usd, b.advance_usd
  from public.consumption_balances(p_organization_id, p_client_id) b
  where b.ad_account_id is not distinct from p_ad_account_id;
$$;

-- ---------------------------------------------------------------------------
-- 5. Ad account on new rows (works for old and new code alike)
-- ---------------------------------------------------------------------------

-- A limit-request prepayment pays that request's account.
create or replace function public.trg_payments_prepayment_account()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.ad_account_id is null and new.payment_method = 'Limit Request Prepayment' then
    select lr.ad_account_id into new.ad_account_id
      from public.limit_requests lr
      where lr.request_number = new.transaction_reference and lr.client_id = new.client_id
      limit 1;
  end if;
  return new;
end;
$$;

drop trigger if exists payments_prepayment_account on public.payments;
create trigger payments_prepayment_account
  before insert on public.payments
  for each row execute function public.trg_payments_prepayment_account();

create or replace function public.trg_ledger_entry_account()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.ad_account_id is null then
    if new.type = 'LIMIT_APPROVAL' and new.reference_type = 'LIMIT_REQUEST' then
      select lr.ad_account_id into new.ad_account_id
        from public.limit_requests lr where lr.id::text = new.reference_id;
    elsif new.type = 'PAYMENT' and new.reference_type = 'PAYMENT' then
      select p.ad_account_id into new.ad_account_id
        from public.payments p where p.id::text = new.reference_id;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists ledger_entry_account on public.ledger_entries;
create trigger ledger_entry_account
  before insert on public.ledger_entries
  for each row execute function public.trg_ledger_entry_account();

-- ---------------------------------------------------------------------------
-- 6. Credit follows assignments and credit moves (switched agencies only)
-- ---------------------------------------------------------------------------

-- Assigning: the credit already on the account is the client's to spend
-- (on a transfer, exactly what the old client had left).
-- Releasing: whatever credit is left goes back with the account.
create or replace function public.trg_assignment_credit()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_acc   public.ad_accounts;
  v_amt   numeric(18, 2);
  v_bal   record;
begin
  if not public.org_consumption_live(new.organization_id) then
    return new;
  end if;
  select * into v_acc from public.ad_accounts where id = new.ad_account_id;

  if tg_op = 'INSERT' and new.status = 'ACTIVE' then
    if exists (select 1 from public.ad_account_assignments x
               where x.ad_account_id = new.ad_account_id and x.id <> new.id
                 and x.status = 'RELEASED' and x.released_at = now()) then
      -- A transfer (released and re-assigned in one transaction): the new
      -- client gets exactly the credit just taken back from the old one.
      select coalesce(sum(l.usd_amount), 0) into v_amt
        from public.ledger_entries l
        where l.ad_account_id = new.ad_account_id and l.type = 'ASSIGNMENT_REVERSAL'
          and l.created_at = now();
    else
      -- A fresh assignment: the headroom left on Meta.
      v_amt := round(greatest(0,
                 least(v_acc.current_limit_usd, coalesce(v_acc.meta_spend_cap, v_acc.current_limit_usd))
                 - coalesce(v_acc.meta_amount_spent, 0)), 2);
    end if;
    if v_amt > 0 then
      insert into public.ledger_entries
        (client_id, type, reference_type, reference_id, usd_amount, bdt_amount,
         debit_bdt, credit_bdt, debit_usd, credit_usd, description, created_by,
         organization_id, ad_account_id, idempotency_key, details)
      values
        (new.client_id, 'CREDIT_ASSIGNMENT', 'ASSIGNMENT', new.id::text, v_amt, 0,
         0, 0, 0, 0, format('Credit on %s when assigned', v_acc.account_code), new.assigned_by,
         new.organization_id, new.ad_account_id, 'assign:' || new.id,
         jsonb_build_object('limit_usd', v_acc.current_limit_usd, 'meta_spend_cap', v_acc.meta_spend_cap,
                            'meta_amount_spent', v_acc.meta_amount_spent))
      on conflict (idempotency_key) do nothing;
    end if;
  elsif tg_op = 'UPDATE' and old.status = 'ACTIVE' and new.status = 'RELEASED' then
    select * into v_bal
      from public.consumption_bucket(new.organization_id, new.client_id, new.ad_account_id);
    v_amt := round(coalesce(v_bal.remaining, 0), 2);
    if v_amt > 0 then
      insert into public.ledger_entries
        (client_id, type, reference_type, reference_id, usd_amount, bdt_amount,
         debit_bdt, credit_bdt, debit_usd, credit_usd, description, created_by,
         organization_id, ad_account_id, idempotency_key)
      values
        (new.client_id, 'ASSIGNMENT_REVERSAL', 'ASSIGNMENT', new.id::text, v_amt, 0,
         0, 0, 0, 0, format('Unused credit on %s returned on release', v_acc.account_code),
         new.released_by, new.organization_id, new.ad_account_id, 'release:' || new.id)
      on conflict (idempotency_key) do nothing;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists assignment_credit on public.ad_account_assignments;
create trigger assignment_credit
  after insert or update of status on public.ad_account_assignments
  for each row execute function public.trg_assignment_credit();

-- A completed credit move takes assigned credit from one account to another.
-- It can't move more than the source has left.
create or replace function public.trg_credit_transfer_ledger()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_bal record;
  v_src text;
  v_dst text;
begin
  if new.status <> 'COMPLETED' or (tg_op = 'UPDATE' and old.status = 'COMPLETED') then
    return new;
  end if;
  if not public.org_consumption_live(new.organization_id) then
    return new;
  end if;
  perform 1 from public.ad_accounts where id in (new.source_account_id, new.destination_account_id)
    order by id for update;
  select * into v_bal
    from public.consumption_bucket(new.organization_id, new.client_id, new.source_account_id);
  if coalesce(v_bal.remaining, 0) < new.amount_usd then
    raise exception 'INSUFFICIENT_CREDIT: The source account has only $% of unused credit',
      to_char(coalesce(v_bal.remaining, 0), 'FM999999990.00');
  end if;
  select account_code into v_src from public.ad_accounts where id = new.source_account_id;
  select account_code into v_dst from public.ad_accounts where id = new.destination_account_id;
  insert into public.ledger_entries
    (client_id, type, reference_type, reference_id, usd_amount, bdt_amount,
     debit_bdt, credit_bdt, debit_usd, credit_usd, description, created_by,
     organization_id, ad_account_id, idempotency_key)
  values
    (new.client_id, 'CREDIT_TRANSFER_OUT', 'CREDIT_TRANSFER', new.id::text, new.amount_usd, 0,
     0, 0, 0, 0, format('Credit moved to %s (%s)', v_dst, new.transfer_number),
     coalesce(new.executed_by, new.requested_by), new.organization_id, new.source_account_id,
     'transfer:' || new.id || ':out'),
    (new.client_id, 'CREDIT_TRANSFER_IN', 'CREDIT_TRANSFER', new.id::text, new.amount_usd, 0,
     0, 0, 0, 0, format('Credit moved from %s (%s)', v_src, new.transfer_number),
     coalesce(new.executed_by, new.requested_by), new.organization_id, new.destination_account_id,
     'transfer:' || new.id || ':in')
  on conflict (idempotency_key) do nothing;
  return new;
end;
$$;

drop trigger if exists credit_transfer_ledger on public.credit_transfers;
create trigger credit_transfer_ledger
  after insert or update of status on public.credit_transfers
  for each row execute function public.trg_credit_transfer_ledger();

-- ---------------------------------------------------------------------------
-- 7. Unallocated payments → oldest due first
-- ---------------------------------------------------------------------------

create or replace function public.auto_allocate_client(p_client_id uuid, p_actor uuid)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org   uuid;
  v_left  numeric(18, 2);
  v_amt   numeric(18, 2);
  v_total numeric(18, 2) := 0;
  v_money numeric(18, 2);
  r       record;
begin
  select organization_id into v_org from public.clients where id = p_client_id for update;
  if not found or not public.org_consumption_live(v_org) then
    return 0;
  end if;

  -- A reversed lump-sum payment can leave less unallocated money than was
  -- already applied: take the newest allocations back until it isn't negative
  -- (whatever is left over is re-applied below, oldest due first).
  select coalesce(b.paid, 0) into v_money
    from public.consumption_bucket(v_org, p_client_id, null) b;
  v_money := coalesce(v_money, 0);
  if v_money < 0 then
    for r in
      select l.id, l.credit_usd, l.usd_amount, l.ad_account_id, l.transaction_number
      from public.ledger_entries l
      where l.client_id = p_client_id and l.type = 'PAYMENT_ALLOCATION'
        and not exists (select 1 from public.ledger_entries x
                        where x.reverses_entry_id = l.id
                           or (x.type = 'REVERSAL' and x.reference_type = 'LEDGER_ENTRY'
                               and x.reference_id = l.id::text))
      order by l.created_at desc, l.id desc
    loop
      exit when v_money >= 0;
      insert into public.ledger_entries
        (client_id, type, reference_type, reference_id, usd_amount, bdt_amount, debit_bdt, credit_bdt,
         debit_usd, credit_usd, description, created_by, organization_id, ad_account_id, reverses_entry_id)
      values
        (p_client_id, 'REVERSAL', 'LEDGER_ENTRY', r.id::text, r.usd_amount, 0, 0, 0,
         r.credit_usd, 0,
         format('Reversal of %s: the payment it applied was reversed', r.transaction_number),
         p_actor, v_org, r.ad_account_id, r.id);
      v_money := v_money + r.credit_usd;
    end loop;
  end if;

  select coalesce(b.advance, 0) into v_left
    from public.consumption_bucket(v_org, p_client_id, null) b;
  v_left := coalesce(v_left, 0);
  if v_left <= 0 then
    return 0;
  end if;

  for r in
    with e as (
      -- When the charge arose: the Meta spend day for spend, else when posted.
      select ef.ad_account_id, ef.entry_id, ef.consumed + ef.billing as chg,
        coalesce((l.details ->> 'spend_date')::date::timestamptz, ef.created_at) as created_at
      from public.consumption_effects(v_org, p_client_id) ef
      join public.ledger_entries l on l.id = ef.entry_id
      where ef.ad_account_id is not null and ef.consumed + ef.billing > 0
    ),
    c as (
      select e.ad_account_id, e.created_at,
        sum(e.chg) over (partition by e.ad_account_id order by e.created_at, e.entry_id) as cum
      from e
    ),
    b as (
      select bal.ad_account_id, bal.paid_usd, bal.due_usd
      from public.consumption_balances(v_org, p_client_id) bal
      where bal.ad_account_id is not null and bal.due_usd > 0
    )
    select b.ad_account_id, b.due_usd, a.account_code,
      (select min(c.created_at) from c
        where c.ad_account_id = b.ad_account_id and c.cum > b.paid_usd) as oldest
    from b
    join public.ad_accounts a on a.id = b.ad_account_id
    order by oldest nulls last, a.account_code
  loop
    exit when v_left <= 0;
    v_amt := least(v_left, r.due_usd);
    insert into public.ledger_entries
      (client_id, type, reference_type, usd_amount, bdt_amount, debit_bdt, credit_bdt,
       debit_usd, credit_usd, description, created_by, organization_id, ad_account_id, idempotency_key)
    values
      (p_client_id, 'PAYMENT_ALLOCATION', 'ALLOCATION', v_amt, 0, 0, 0,
       0, v_amt, format('Unallocated payment applied to %s (oldest due first)', r.account_code),
       p_actor, v_org, r.ad_account_id, 'alloc:' || gen_random_uuid());
    v_left := v_left - v_amt;
    v_total := v_total + v_amt;
  end loop;
  return v_total;
end;
$$;

-- An admin moves unallocated money onto one account by hand.
create or replace function public.allocate_unallocated_payment(
  p_organization_id uuid,
  p_client_id       uuid,
  p_ad_account_id   uuid,
  p_amount_usd      numeric,
  p_actor           uuid,
  p_note            text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_amt   numeric(18, 2) := round(coalesce(p_amount_usd, 0), 2);
  v_avail numeric(18, 2);
  v_code  text;
  v_id    uuid;
begin
  perform 1 from public.clients where id = p_client_id and organization_id = p_organization_id for update;
  if not found then raise exception 'NOT_FOUND: Client not found'; end if;
  if not public.org_consumption_live(p_organization_id) then
    raise exception 'NOT_SWITCHED: This agency is not on consumption billing yet';
  end if;
  if v_amt <= 0 then raise exception 'INVALID_AMOUNT: Enter an amount above $0'; end if;
  if not exists (select 1 from public.ad_account_assignments
                 where client_id = p_client_id and ad_account_id = p_ad_account_id) then
    raise exception 'NOT_FOUND: That ad account was never this client''s';
  end if;
  select coalesce(b.advance, 0) into v_avail from public.consumption_bucket(p_organization_id, p_client_id, null) b;
  if v_amt > coalesce(v_avail, 0) then
    raise exception 'TOO_MUCH: Only $% is unallocated', to_char(coalesce(v_avail, 0), 'FM999999990.00');
  end if;
  select account_code into v_code from public.ad_accounts where id = p_ad_account_id;
  insert into public.ledger_entries
    (client_id, type, reference_type, usd_amount, bdt_amount, debit_bdt, credit_bdt,
     debit_usd, credit_usd, description, created_by, organization_id, ad_account_id, idempotency_key)
  values
    (p_client_id, 'PAYMENT_ALLOCATION', 'ALLOCATION', v_amt, 0, 0, 0, 0, v_amt,
     format('Unallocated payment applied to %s%s', v_code, coalesce(' — ' || nullif(trim(p_note), ''), '')),
     p_actor, p_organization_id, p_ad_account_id, 'alloc:' || gen_random_uuid())
  returning id into v_id;
  return v_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- 8. Consumption sync: Meta daily spend → ledger
-- ---------------------------------------------------------------------------

-- Posts the change in each day's Insights spend for the client holding the
-- account that day (the last assignment that started on or before the day and
-- wasn't released before it). A day revised down posts a USAGE_REVERSAL of the
-- difference. The key names the transition (posted → new), so a retried or
-- overlapping run can't post twice. Only days from the agency's switch-over.
create or replace function public.sync_consumption(p_organization_id uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
-- Posts the change in Meta's daily spend per (account, day). "Posted" counts
-- every client's rows for that day, so on a transfer day the old client keeps
-- what was synced before the hand-over (release/transfer sync first) and the
-- new holder is charged only the rest. A downward revision is taken back from
-- the current holder first, then from earlier holders, never below zero.
declare
  r          record;
  p          record;
  v_posted   numeric(18, 2);
  v_delta    numeric(18, 2);
  v_take     numeric(18, 2);
  v_ref      text;
  v_cons     integer := 0;
  v_rev      integer := 0;
  v_skipped  integer := 0;
  v_clients  uuid[] := '{}';
  v_c        uuid;
begin
  for r in
    select d.ad_account_id, d.spend_date, round(d.spend, 2) as spend,
      coalesce(d.currency, a.meta_currency) as currency,
      h.client_id, h.organization_id, a.account_code,
      coalesce((
        select sum(l.debit_usd) - sum(l.credit_usd)
        from public.ledger_entries l
        where l.reference_type = 'META_DAILY_SPEND'
          and l.reference_id = d.ad_account_id || ':' || d.spend_date
          and l.type in ('CREDIT_CONSUMPTION', 'USAGE_REVERSAL')
      ), 0) as posted
    from public.meta_daily_spend d
    join public.ad_accounts a on a.id = d.ad_account_id
    cross join lateral (
      select x.client_id, x.organization_id
      from public.ad_account_assignments x
      where x.ad_account_id = d.ad_account_id
        and (x.assigned_at at time zone 'Asia/Dhaka')::date <= d.spend_date
        and (x.released_at is null or (x.released_at at time zone 'Asia/Dhaka')::date >= d.spend_date)
      order by x.assigned_at desc
      limit 1
    ) h
    join public.organizations o on o.id = h.organization_id
    where o.consumption_since is not null
      and d.spend_date >= o.consumption_since
      and (p_organization_id is null or h.organization_id = p_organization_id)
    order by d.ad_account_id, d.spend_date
  loop
    if r.currency is distinct from 'USD' then
      if r.spend <> 0 then v_skipped := v_skipped + 1; end if;
      continue;
    end if;
    if r.spend = r.posted then continue; end if;

    perform 1 from public.ad_accounts where id = r.ad_account_id for update;
    v_ref := r.ad_account_id || ':' || r.spend_date;
    -- Re-read under the lock: a concurrent sync may have posted already.
    select coalesce(sum(debit_usd) - sum(credit_usd), 0) into v_posted
      from public.ledger_entries
      where reference_type = 'META_DAILY_SPEND' and reference_id = v_ref
        and type in ('CREDIT_CONSUMPTION', 'USAGE_REVERSAL');
    v_delta := r.spend - v_posted;
    if v_delta = 0 then continue; end if;

    if v_delta > 0 then
      insert into public.ledger_entries
        (client_id, type, reference_type, reference_id, usd_amount, bdt_amount,
         debit_bdt, credit_bdt, debit_usd, credit_usd, description, organization_id,
         ad_account_id, idempotency_key, details)
      values
        (r.client_id, 'CREDIT_CONSUMPTION', 'META_DAILY_SPEND', v_ref, v_delta, 0, 0, 0,
         v_delta, 0,
         case when v_posted = 0 then format('Meta spend on %s, %s', r.account_code, r.spend_date)
              else format('Meta spend on %s, %s: $%s → $%s', r.account_code, r.spend_date,
                          to_char(v_posted, 'FM999999990.00'), to_char(r.spend, 'FM999999990.00')) end,
         r.organization_id, r.ad_account_id,
         format('spend:%s:%s:%s->%s', r.ad_account_id, r.spend_date, v_posted, r.spend),
         jsonb_build_object('spend_date', r.spend_date, 'meta_spend_usd', r.spend,
                            'posted_before_usd', v_posted))
      on conflict (idempotency_key) do nothing;
      if found then
        v_cons := v_cons + 1;
        if not (r.client_id = any (v_clients)) then v_clients := array_append(v_clients, r.client_id); end if;
      end if;
      continue;
    end if;

    -- Downward revision: take it back, current holder first.
    v_delta := -v_delta;
    for p in
      select l.client_id, l.organization_id,
        sum(l.debit_usd) - sum(l.credit_usd) as net
      from public.ledger_entries l
      where l.reference_type = 'META_DAILY_SPEND' and l.reference_id = v_ref
        and l.type in ('CREDIT_CONSUMPTION', 'USAGE_REVERSAL')
      group by l.client_id, l.organization_id
      having sum(l.debit_usd) - sum(l.credit_usd) > 0
      order by (l.client_id = r.client_id) desc, max(l.created_at) desc
    loop
      exit when v_delta <= 0;
      v_take := least(v_delta, p.net);
      insert into public.ledger_entries
        (client_id, type, reference_type, reference_id, usd_amount, bdt_amount,
         debit_bdt, credit_bdt, debit_usd, credit_usd, description, organization_id,
         ad_account_id, idempotency_key, details)
      values
        (p.client_id, 'USAGE_REVERSAL', 'META_DAILY_SPEND', v_ref, v_take, 0, 0, 0,
         0, v_take,
         format('Meta revised spend on %s, %s: $%s → $%s', r.account_code, r.spend_date,
                to_char(v_posted, 'FM999999990.00'), to_char(r.spend, 'FM999999990.00')),
         p.organization_id, r.ad_account_id,
         format('spend:%s:%s:%s->%s:%s', r.ad_account_id, r.spend_date, v_posted, r.spend, p.client_id),
         jsonb_build_object('spend_date', r.spend_date, 'meta_spend_usd', r.spend,
                            'posted_before_usd', v_posted))
      on conflict (idempotency_key) do nothing;
      if found then
        v_rev := v_rev + 1;
        v_delta := v_delta - v_take;
        if not (p.client_id = any (v_clients)) then v_clients := array_append(v_clients, p.client_id); end if;
      end if;
    end loop;
  end loop;

  foreach v_c in array v_clients loop
    perform public.auto_allocate_client(v_c, null);
  end loop;

  return jsonb_build_object('consumption_rows', v_cons, 'reversal_rows', v_rev,
                            'clients', coalesce(array_length(v_clients, 1), 0),
                            'skipped_non_usd', v_skipped);
end;
$$;

-- ---------------------------------------------------------------------------
-- 9. Advance adjustments between one client's accounts
-- ---------------------------------------------------------------------------

-- Amount held by other PENDING requests (so one advance can't be promised twice).
create or replace function public.advance_reserved(
  p_client_id  uuid,
  p_account_id uuid,
  p_side       text,           -- 'SOURCE' or 'TARGET'
  p_except     uuid default null
)
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(sum(amount_usd), 0)
  from public.advance_adjustment_requests
  where client_id = p_client_id
    and status = 'PENDING'
    and (p_except is null or id <> p_except)
    and case when p_side = 'SOURCE' then source_account_id else target_account_id end = p_account_id;
$$;

create or replace function public.advance_adjustment_check(
  p_organization_id uuid,
  p_client_id       uuid,
  p_source          uuid,
  p_target          uuid,
  p_amount          numeric,
  p_except          uuid default null
)
returns void
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_src  record;
  v_dst  record;
  v_free numeric(18, 2);
begin
  if p_source = p_target then
    raise exception 'SAME_ACCOUNT: Pick two different ad accounts';
  end if;
  if p_amount is null or p_amount <= 0 then
    raise exception 'INVALID_AMOUNT: Enter an amount above $0';
  end if;
  if not exists (select 1 from public.ad_account_assignments where client_id = p_client_id and ad_account_id = p_source)
     or not exists (select 1 from public.ad_account_assignments where client_id = p_client_id and ad_account_id = p_target) then
    raise exception 'NOT_FOUND: Both ad accounts must belong to this client';
  end if;
  select * into v_src from public.consumption_bucket(p_organization_id, p_client_id, p_source);
  select * into v_dst from public.consumption_bucket(p_organization_id, p_client_id, p_target);
  v_free := coalesce(v_src.advance, 0) - public.advance_reserved(p_client_id, p_source, 'SOURCE', p_except);
  if p_amount > v_free then
    raise exception 'TOO_MUCH: The source account has $% of advance free to move',
      to_char(greatest(v_free, 0), 'FM999999990.00');
  end if;
  v_free := coalesce(v_dst.due, 0) - public.advance_reserved(p_client_id, p_target, 'TARGET', p_except);
  if p_amount > v_free then
    raise exception 'TOO_MUCH: The target account owes $% that isn''t already being settled',
      to_char(greatest(v_free, 0), 'FM999999990.00');
  end if;
end;
$$;

create or replace function public.request_advance_adjustment(
  p_organization_id uuid,
  p_client_id       uuid,
  p_source          uuid,
  p_target          uuid,
  p_amount_usd      numeric,
  p_actor           uuid,
  p_note            text default null,
  p_idempotency_key text default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_amt numeric(18, 2) := round(coalesce(p_amount_usd, 0), 2);
  v_id  uuid;
begin
  perform 1 from public.clients where id = p_client_id and organization_id = p_organization_id for update;
  if not found then raise exception 'NOT_FOUND: Client not found'; end if;
  if not public.org_consumption_live(p_organization_id) then
    raise exception 'NOT_SWITCHED: This agency is not on consumption billing yet';
  end if;
  if p_idempotency_key is not null then
    select id into v_id from public.advance_adjustment_requests where idempotency_key = p_idempotency_key;
    if found then return v_id; end if;
  end if;
  perform public.advance_adjustment_check(p_organization_id, p_client_id, p_source, p_target, v_amt);
  insert into public.advance_adjustment_requests
    (organization_id, client_id, source_account_id, target_account_id, amount_usd, note,
     requested_by, idempotency_key)
  values
    (p_organization_id, p_client_id, p_source, p_target, v_amt, nullif(trim(coalesce(p_note, '')), ''),
     p_actor, p_idempotency_key)
  returning id into v_id;
  return v_id;
end;
$$;

create or replace function public.approve_advance_adjustment(
  p_request_id      uuid,
  p_organization_id uuid,
  p_actor           uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_req  public.advance_adjustment_requests;
  v_src  text;
  v_dst  text;
  v_out  uuid;
  v_in   uuid;
begin
  select * into v_req from public.advance_adjustment_requests
    where id = p_request_id and organization_id = p_organization_id for update;
  if not found then raise exception 'NOT_FOUND: Request not found'; end if;
  if v_req.status <> 'PENDING' then
    raise exception 'NOT_PENDING: This request is already %', lower(v_req.status);
  end if;
  perform 1 from public.clients where id = v_req.client_id for update;
  perform 1 from public.ad_accounts where id in (v_req.source_account_id, v_req.target_account_id)
    order by id for update;
  perform public.advance_adjustment_check(p_organization_id, v_req.client_id, v_req.source_account_id,
                                          v_req.target_account_id, v_req.amount_usd, v_req.id);
  select account_code into v_src from public.ad_accounts where id = v_req.source_account_id;
  select account_code into v_dst from public.ad_accounts where id = v_req.target_account_id;

  insert into public.ledger_entries
    (client_id, type, reference_type, reference_id, usd_amount, bdt_amount, debit_bdt, credit_bdt,
     debit_usd, credit_usd, description, created_by, organization_id, ad_account_id, idempotency_key)
  values
    (v_req.client_id, 'ADVANCE_ADJUSTMENT_OUT', 'ADVANCE_ADJUSTMENT', v_req.id::text, v_req.amount_usd,
     0, 0, 0, v_req.amount_usd, 0, format('Advance moved to %s (%s)', v_dst, v_req.request_number),
     p_actor, p_organization_id, v_req.source_account_id, 'advadj:' || v_req.id || ':out')
  returning id into v_out;
  insert into public.ledger_entries
    (client_id, type, reference_type, reference_id, usd_amount, bdt_amount, debit_bdt, credit_bdt,
     debit_usd, credit_usd, description, created_by, organization_id, ad_account_id, idempotency_key)
  values
    (v_req.client_id, 'ADVANCE_ADJUSTMENT_IN', 'ADVANCE_ADJUSTMENT', v_req.id::text, v_req.amount_usd,
     0, 0, 0, 0, v_req.amount_usd, format('Advance moved from %s (%s)', v_src, v_req.request_number),
     p_actor, p_organization_id, v_req.target_account_id, 'advadj:' || v_req.id || ':in')
  returning id into v_in;

  update public.advance_adjustment_requests
    set status = 'APPROVED', reviewed_by = p_actor, reviewed_at = now(),
        out_entry_id = v_out, in_entry_id = v_in
    where id = v_req.id;

  insert into public.audit_logs
    (actor_user_id, action, entity_type, entity_id, new_values, organization_id)
  values
    (p_actor, 'ADVANCE_ADJUSTMENT_APPROVED', 'ADVANCE_ADJUSTMENT', v_req.id::text,
     jsonb_build_object('request_number', v_req.request_number, 'amount_usd', v_req.amount_usd,
                        'source', v_src, 'target', v_dst, 'requested_by', v_req.requested_by,
                        'out_entry_id', v_out, 'in_entry_id', v_in),
     p_organization_id);

  return jsonb_build_object('id', v_req.id, 'request_number', v_req.request_number,
                            'out_entry_id', v_out, 'in_entry_id', v_in);
end;
$$;

create or replace function public.close_advance_adjustment(
  p_request_id      uuid,
  p_organization_id uuid,
  p_actor           uuid,
  p_status          text,          -- 'REJECTED' or 'CANCELLED'
  p_reason          text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_req public.advance_adjustment_requests;
begin
  if p_status not in ('REJECTED', 'CANCELLED') then
    raise exception 'INVALID_STATUS: %', p_status;
  end if;
  if p_status = 'REJECTED' and (p_reason is null or length(trim(p_reason)) = 0) then
    raise exception 'REASON_REQUIRED: Say why you are rejecting it';
  end if;
  select * into v_req from public.advance_adjustment_requests
    where id = p_request_id and organization_id = p_organization_id for update;
  if not found then raise exception 'NOT_FOUND: Request not found'; end if;
  if v_req.status <> 'PENDING' then
    raise exception 'NOT_PENDING: This request is already %', lower(v_req.status);
  end if;
  update public.advance_adjustment_requests
    set status = p_status, reviewed_by = p_actor, reviewed_at = now(),
        rejection_reason = case when p_status = 'REJECTED' then trim(p_reason) else null end
    where id = p_request_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- 10. Owner-only adjustments
-- ---------------------------------------------------------------------------

-- Changes assigned credit only (never what is billed).
create or replace function public.post_credit_adjustment(
  p_organization_id uuid,
  p_client_id       uuid,
  p_ad_account_id   uuid,
  p_amount_usd      numeric,      -- + adds credit, − removes it
  p_reason          text,
  p_actor           uuid
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_amt  numeric(18, 2) := round(coalesce(p_amount_usd, 0), 2);
  v_bal  record;
  v_code text;
  v_id   uuid;
begin
  if not public.is_org_owner(p_actor, p_organization_id) then
    raise exception 'OWNER_ONLY: Only the agency owner can adjust credit';
  end if;
  if not public.org_consumption_live(p_organization_id) then
    raise exception 'NOT_SWITCHED: This agency is not on consumption billing yet';
  end if;
  if p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'REASON_REQUIRED: A reason is required';
  end if;
  if v_amt = 0 then raise exception 'INVALID_AMOUNT: Enter an amount other than $0'; end if;
  perform 1 from public.clients where id = p_client_id and organization_id = p_organization_id;
  if not found then raise exception 'NOT_FOUND: Client not found'; end if;
  if not exists (select 1 from public.ad_account_assignments
                 where client_id = p_client_id and ad_account_id = p_ad_account_id) then
    raise exception 'NOT_FOUND: That ad account was never this client''s';
  end if;
  select account_code into v_code from public.ad_accounts where id = p_ad_account_id for update;
  if v_amt < 0 then
    select * into v_bal from public.consumption_bucket(p_organization_id, p_client_id, p_ad_account_id);
    if coalesce(v_bal.remaining, 0) + v_amt < 0 then
      raise exception 'BELOW_CONSUMED: Only $% of credit is unused on %',
        to_char(greatest(coalesce(v_bal.remaining, 0), 0), 'FM999999990.00'), v_code;
    end if;
  end if;
  insert into public.ledger_entries
    (client_id, type, reference_type, usd_amount, bdt_amount, debit_bdt, credit_bdt, debit_usd, credit_usd,
     description, created_by, organization_id, ad_account_id, idempotency_key, details)
  values
    (p_client_id, 'CREDIT_ADJUSTMENT', 'CREDIT_ADJUSTMENT', v_amt, 0, 0, 0, 0, 0,
     trim(p_reason), p_actor, p_organization_id, p_ad_account_id, 'credadj:' || gen_random_uuid(),
     jsonb_build_object('reason', trim(p_reason)))
  returning id into v_id;
  return v_id;
end;
$$;

-- Changes what is billed (charge or discount / write-off), on one account or
-- client-level (p_ad_account_id NULL). Also lists it with the adjustments.
create or replace function public.create_billing_adjustment(
  p_organization_id uuid,
  p_client_id       uuid,
  p_ad_account_id   uuid,
  p_direction       text,         -- 'CHARGE' or 'DISCOUNT'
  p_amount_usd      numeric,
  p_reason          text,
  p_internal_note   text,
  p_actor           uuid
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_usd    numeric(18, 2) := round(coalesce(p_amount_usd, 0), 2);
  v_rate   numeric;
  v_bdt    numeric(18, 2) := 0;
  v_type   public.ledger_entry_type;
  v_ledger uuid;
begin
  if not public.is_org_owner(p_actor, p_organization_id) then
    raise exception 'OWNER_ONLY: Only the agency owner can post billing adjustments';
  end if;
  if not public.org_consumption_live(p_organization_id) then
    raise exception 'NOT_SWITCHED: This agency is not on consumption billing yet';
  end if;
  if p_direction not in ('CHARGE', 'DISCOUNT') then
    raise exception 'INVALID_TYPE: Choose charge or discount';
  end if;
  if p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'REASON_REQUIRED: A reason is required';
  end if;
  if v_usd <= 0 then raise exception 'INVALID_AMOUNT: Enter an amount above $0'; end if;
  select nullif(usd_rate, 0) into v_rate from public.clients
    where id = p_client_id and organization_id = p_organization_id for update;
  if not found then raise exception 'NOT_FOUND: Client not found'; end if;
  if p_ad_account_id is not null then
    if not exists (select 1 from public.ad_account_assignments
                   where client_id = p_client_id and ad_account_id = p_ad_account_id) then
      raise exception 'NOT_FOUND: That ad account was never this client''s';
    end if;
    select coalesce(nullif(usd_rate, 0), v_rate) into v_rate from public.ad_accounts where id = p_ad_account_id;
  end if;
  if v_rate is not null then v_bdt := round(v_usd * v_rate, 2); end if;
  v_type := case when p_direction = 'CHARGE' then 'ADJUSTMENT_DEBIT' else 'ADJUSTMENT_CREDIT' end;

  insert into public.ledger_entries
    (client_id, type, reference_type, usd_amount, usd_rate, bdt_amount, debit_bdt, credit_bdt,
     debit_usd, credit_usd, description, created_by, organization_id, ad_account_id, idempotency_key)
  values
    (p_client_id, v_type, 'ADJUSTMENT', v_usd, v_rate, v_bdt,
     case when p_direction = 'CHARGE' then v_bdt else 0 end,
     case when p_direction = 'DISCOUNT' then v_bdt else 0 end,
     case when p_direction = 'CHARGE' then v_usd else 0 end,
     case when p_direction = 'DISCOUNT' then v_usd else 0 end,
     trim(p_reason), p_actor, p_organization_id, p_ad_account_id, 'billadj:' || gen_random_uuid())
  returning id into v_ledger;

  insert into public.adjustments
    (client_id, type, amount_bdt, usd_rate, amount_usd, reference_type, reference_id, ledger_entry_id,
     reason, internal_note, created_by, organization_id)
  values
    (p_client_id, (case when p_direction = 'CHARGE' then 'ADD_DUE' else 'REDUCE_DUE' end)::public.adjustment_type,
     v_bdt, v_rate, v_usd, 'LEDGER_ENTRY', v_ledger::text, v_ledger, trim(p_reason),
     nullif(trim(coalesce(p_internal_note, '')), ''), p_actor, p_organization_id);

  perform public.auto_allocate_client(p_client_id, p_actor);
  return v_ledger;
end;
$$;

-- ---------------------------------------------------------------------------
-- 11. Reversals (corrections)
-- ---------------------------------------------------------------------------

create or replace function public.reverse_financial_transaction(
  p_ledger_id       uuid,
  p_reason          text,
  p_actor           uuid,
  p_organization_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_orig    public.ledger_entries;
  v_live    boolean;
  v_first   uuid;
  v_id      uuid;
  v_ids     uuid[];
  v_one     uuid;
  v_amount  numeric(18, 2);
  v_amt_usd numeric(18, 2);
  v_adj_bdt numeric(18, 2);
  v_acct    uuid;
begin
  if p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'A reason is required';
  end if;
  select * into v_orig from public.ledger_entries where id = p_ledger_id for update;
  if not found or v_orig.organization_id <> p_organization_id then
    raise exception 'Ledger entry not found';
  end if;
  if v_orig.type = 'REVERSAL' then
    raise exception 'A reversal cannot itself be reversed';
  end if;
  if v_orig.debit_usd is null or v_orig.credit_usd is null then
    raise exception 'NOT_CONVERTED: This entry predates the dollar ledger and has no dollar value yet';
  end if;
  v_live := public.org_consumption_live(p_organization_id);
  if v_live then
    if v_orig.type in ('CREDIT_ASSIGNMENT', 'ASSIGNMENT_REVERSAL', 'CREDIT_TRANSFER_OUT', 'CREDIT_TRANSFER_IN') then
      raise exception 'SYSTEM_ENTRY: This entry follows an assignment or credit move — correct it with a credit adjustment';
    end if;
    if v_orig.type in ('ADJUSTMENT_DEBIT', 'ADJUSTMENT_CREDIT', 'CREDIT_ADJUSTMENT')
       and not public.is_org_owner(p_actor, p_organization_id) then
      raise exception 'OWNER_ONLY: Only the agency owner can reverse credit or billing adjustments';
    end if;
  end if;

  -- An advance adjustment is reversed as a pair.
  if v_orig.type in ('ADVANCE_ADJUSTMENT_OUT', 'ADVANCE_ADJUSTMENT_IN') then
    select array_agg(id order by type) into v_ids from public.ledger_entries
      where reference_type = 'ADVANCE_ADJUSTMENT' and reference_id = v_orig.reference_id
        and type in ('ADVANCE_ADJUSTMENT_OUT', 'ADVANCE_ADJUSTMENT_IN');
  else
    v_ids := array[v_orig.id];
  end if;

  foreach v_one in array v_ids loop
    select * into v_orig from public.ledger_entries where id = v_one for update;
    if exists (select 1 from public.ledger_entries
               where reverses_entry_id = v_one
                  or (type = 'REVERSAL' and reference_type = 'LEDGER_ENTRY' and reference_id = v_one::text)) then
      raise exception 'This transaction has already been reversed';
    end if;
    v_amount := greatest(v_orig.debit_bdt, v_orig.credit_bdt);
    v_amt_usd := greatest(v_orig.debit_usd, v_orig.credit_usd, abs(coalesce(v_orig.usd_amount, 0)));
    select ef.ad_account_id into v_acct
      from public.consumption_effects(p_organization_id, v_orig.client_id) ef
      where ef.entry_id = v_one and ef.ad_account_id is not null
      limit 1;
    -- Dollar-only rows (spend, allocations, advance moves) carry no taka; the
    -- adjustments record shows the reversal at the account's (else client's) rate.
    v_adj_bdt := v_amount;
    if v_adj_bdt <= 0 then
      select round(v_amt_usd * coalesce(nullif(a.usd_rate, 0), nullif(c.usd_rate, 0), 0), 2)
        into v_adj_bdt
        from public.clients c
        left join public.ad_accounts a on a.id = v_acct
        where c.id = v_orig.client_id;
      v_adj_bdt := coalesce(v_adj_bdt, 0);
    end if;

    insert into public.ledger_entries
      (client_id, type, reference_type, reference_id, usd_amount, usd_rate,
       bdt_amount, debit_bdt, credit_bdt, debit_usd, credit_usd, description, created_by,
       organization_id, ad_account_id, reverses_entry_id)
    values
      (v_orig.client_id, 'REVERSAL', 'LEDGER_ENTRY', v_one::text,
       v_orig.usd_amount, v_orig.usd_rate, v_amount,
       v_orig.credit_bdt, v_orig.debit_bdt, v_orig.credit_usd, v_orig.debit_usd,
       'Reversal of ' || v_orig.transaction_number || ': ' || p_reason, p_actor,
       v_orig.organization_id, v_acct, v_one)
    returning id into v_id;
    v_first := coalesce(v_first, v_id);

    if v_adj_bdt > 0 then
      insert into public.adjustments
        (client_id, type, amount_bdt, amount_usd, reference_type, reference_id, ledger_entry_id,
         reason, created_by, organization_id)
      values
        (v_orig.client_id, 'REVERSAL', v_adj_bdt, v_amt_usd, 'LEDGER_ENTRY', v_one::text,
         v_id, p_reason, p_actor, v_orig.organization_id);
    end if;

    insert into public.audit_logs
      (actor_user_id, action, entity_type, entity_id, old_values, new_values, organization_id)
    values
      (p_actor, 'REVERSAL_CREATED', 'LEDGER_ENTRY', v_one::text,
       jsonb_build_object('original_transaction', v_orig.transaction_number, 'original_type', v_orig.type),
       jsonb_build_object('reversal_ledger_id', v_id, 'amount_bdt', v_amount,
                          'amount_usd', v_amt_usd, 'reason', p_reason),
       v_orig.organization_id);
  end loop;

  if v_live then
    perform public.auto_allocate_client(v_orig.client_id, p_actor);
  end if;
  return v_first;
end;
$$;

-- ---------------------------------------------------------------------------
-- 12. Paying a client back (refund) — capped at their advance once switched
-- ---------------------------------------------------------------------------

create or replace function public.record_client_payback(
  p_client_id       uuid,
  p_organization_id uuid,
  p_actor           uuid,
  p_amount_usd      numeric,
  p_usd_rate        numeric,
  p_method          text,
  p_reference       text,
  p_note            text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_client  public.clients;
  v_fin     record;
  v_usd     numeric(18, 2);
  v_rate    numeric(12, 4);
  v_bdt     numeric(18, 2);
  v_credit  numeric(18, 2);
  v_ref     text := nullif(trim(coalesce(p_reference, '')), '');
  v_desc    text;
  v_ledger  public.ledger_entries;
  v_first   public.ledger_entries;
  v_live    boolean := public.org_consumption_live(p_organization_id);
  v_left    numeric(18, 2);
  v_part    numeric(18, 2);
  v_due_after numeric(18, 2);
  b         record;
begin
  select * into v_client
    from public.clients
    where id = p_client_id and organization_id = p_organization_id
    for update;
  if not found then raise exception 'NOT_FOUND: Client not found'; end if;
  v_usd := round(coalesce(p_amount_usd, 0), 2);
  if v_usd <= 0 then
    raise exception 'INVALID_AMOUNT: Enter the dollars you paid back';
  end if;
  if p_usd_rate is null or p_usd_rate <= 0 then
    raise exception 'NO_RATE: Enter the taka rate you paid back at';
  end if;
  v_rate := p_usd_rate;
  if p_method is null or length(trim(p_method)) = 0 then
    raise exception 'INVALID_METHOD: Choose how you paid';
  end if;

  if v_live then
    select coalesce(sum(advance_usd), 0), coalesce(sum(due_usd), 0) into v_credit, v_due_after
      from public.consumption_balances(p_organization_id, p_client_id);
  else
    select * into v_fin from public.client_financials_usd(p_client_id);
    if v_fin.unconverted_rows > 0 then
      raise exception 'NOT_CONVERTED: This client''s ledger isn''t fully in dollars yet';
    end if;
    v_credit := -v_fin.current_due_usd;
  end if;
  if v_credit <= 0 then
    raise exception 'NO_CREDIT: % doesn''t hold %, so there''s nothing to pay back',
      v_client.name, case when v_live then 'an advance' else 'a credit balance' end;
  end if;
  if v_usd > v_credit then
    raise exception 'TOO_MUCH: Only $% is owed to %',
      to_char(v_credit, 'FM999999990.00'), v_client.name;
  end if;
  v_bdt := round(v_usd * v_rate, 2);
  v_desc := format('Paid back $%s (৳%s at ৳%s/USD) by %s%s',
                   to_char(v_usd, 'FM999999990.00'), to_char(v_bdt, 'FM999999990.00'),
                   to_char(v_rate, 'FM999999990.00'), trim(p_method),
                   coalesce(' — ref ' || v_ref, ''));

  if v_live then
    -- Refund comes out of the advance where it sits: unallocated first, then
    -- the accounts holding the most.
    v_left := v_usd;
    for b in
      select ad_account_id, advance_usd from public.consumption_balances(p_organization_id, p_client_id)
      where advance_usd > 0
      order by (ad_account_id is not null), advance_usd desc
    loop
      exit when v_left <= 0;
      v_part := least(v_left, b.advance_usd);
      insert into public.ledger_entries
        (client_id, type, reference_type, usd_amount, usd_rate, bdt_amount, debit_bdt, credit_bdt,
         debit_usd, credit_usd, description, created_by, organization_id, ad_account_id)
      values
        (p_client_id, 'PAYBACK', 'PAYBACK', v_part, v_rate, round(v_part * v_rate, 2),
         round(v_part * v_rate, 2), 0, v_part, 0, v_desc, p_actor, p_organization_id, b.ad_account_id)
      returning * into v_ledger;
      v_first := coalesce(v_first, v_ledger);
      v_left := v_left - v_part;
    end loop;
    v_ledger := v_first;
    v_due_after := v_due_after - (v_credit - v_usd);
  else
    insert into public.ledger_entries
      (client_id, type, reference_type, usd_amount, usd_rate, bdt_amount, debit_bdt, credit_bdt,
       debit_usd, credit_usd, description, created_by, organization_id)
    values
      (p_client_id, 'PAYBACK', 'PAYBACK', v_usd, v_rate, v_bdt, v_bdt, 0,
       v_usd, 0, v_desc, p_actor, p_organization_id)
    returning * into v_ledger;
    v_due_after := v_fin.current_due_usd + v_usd;
  end if;

  insert into public.audit_logs
    (actor_user_id, action, entity_type, entity_id, old_values, new_values, organization_id)
  values
    (p_actor, 'CLIENT_PAYBACK_RECORDED', 'CLIENT', p_client_id::text,
     jsonb_build_object('credit_usd', v_credit),
     jsonb_build_object('ledger_id', v_ledger.id, 'transaction_number', v_ledger.transaction_number,
                        'amount_usd', v_usd, 'amount_bdt', v_bdt, 'usd_rate', v_rate,
                        'method', trim(p_method), 'reference', v_ref,
                        'note', nullif(trim(coalesce(p_note, '')), ''),
                        'credit_after_usd', v_credit - v_usd),
     p_organization_id);

  return jsonb_build_object(
    'ledger_id', v_ledger.id,
    'transaction_number', v_ledger.transaction_number,
    'amount_usd', v_usd,
    'amount_bdt', v_bdt,
    'usd_rate', v_rate,
    'due_usd_after', v_due_after
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 13. Switch-over (method A, owner 2026-12-25)
-- ---------------------------------------------------------------------------

-- Opening position per (client, account): what was consumed so far is
--   top-ups − unused credit + spend past the limit   (the approved Net formula)
-- less today's spend so far (the daily sync posts today in full). Released
-- accounts count as fully used. If that comes out negative, the account held
-- credit bought before this ledger: it opens as assigned credit instead.
create or replace function public.consumption_cutover_compute(p_organization_id uuid)
returns table (
  client_id        uuid,
  client_code      text,
  ad_account_id    uuid,
  account_code     text,
  active           boolean,
  readable         boolean,
  topups_usd       numeric,
  unused_usd       numeric,
  over_usd         numeric,
  spend_today_usd  numeric,
  consumption_usd  numeric,
  credit_usd       numeric,
  limit_usd        numeric,
  meta_spend_cap   numeric,
  meta_amount_spent numeric,
  meta_refreshed_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  with today as (select (now() at time zone 'Asia/Dhaka')::date as d),
  pairs as (
    select e.client_id, e.ad_account_id, round(sum(e.assigned), 2) as topups
    from public.consumption_effects(p_organization_id, null) e
    where e.ad_account_id is not null
    group by e.client_id, e.ad_account_id
    union
    select x.client_id, x.ad_account_id, 0
    from public.ad_account_assignments x
    where x.organization_id = p_organization_id and x.status = 'ACTIVE'
      and not exists (
        select 1 from public.consumption_effects(p_organization_id, x.client_id) e2
        where e2.ad_account_id = x.ad_account_id)
  ),
  f as (
    select p.client_id, c.client_code, p.ad_account_id, a.account_code, p.topups,
      exists (select 1 from public.ad_account_assignments x
              where x.client_id = p.client_id and x.ad_account_id = p.ad_account_id
                and x.status = 'ACTIVE') as active,
      (a.meta_currency = 'USD' and a.meta_spend_cap is not null) as readable,
      a.current_limit_usd, a.meta_spend_cap, a.meta_amount_spent, a.meta_refreshed_at
    from pairs p
    join public.clients c on c.id = p.client_id
    join public.ad_accounts a on a.id = p.ad_account_id
  ),
  g as (
    select f.*,
      case when f.active and f.readable
        then round(greatest(0, least(f.current_limit_usd, f.meta_spend_cap) - coalesce(f.meta_amount_spent, 0)), 2)
        else 0 end as unused,
      case when f.active and f.readable
        then round(greatest(0, coalesce(f.meta_amount_spent, 0) - f.current_limit_usd), 2)
        else 0 end as over_limit,
      case when f.active
        then coalesce((select round(d.spend, 2) from public.meta_daily_spend d, today t
                       where d.ad_account_id = f.ad_account_id and d.spend_date = t.d), 0)
        else 0 end as spend_today
    from f
  )
  select g.client_id, g.client_code, g.ad_account_id, g.account_code, g.active, g.readable,
    g.topups, g.unused, g.over_limit, g.spend_today,
    greatest(0, g.topups - g.unused + g.over_limit - g.spend_today),
    greatest(0, -(g.topups - g.unused + g.over_limit - g.spend_today)),
    g.current_limit_usd, g.meta_spend_cap, g.meta_amount_spent, g.meta_refreshed_at
  from g;
$$;

-- Applies the switch for one agency. With p_dry_run (the default) it does all
-- of it, reports the resulting figures and rolls everything back.
create or replace function public.consumption_cutover_apply(
  p_organization_id uuid,
  p_actor           uuid,
  p_dry_run         boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_since   date := (now() at time zone 'Asia/Dhaka')::date;
  v_result  jsonb;
  r         record;
  v_rows    integer := 0;
  v_c       uuid;
begin
  perform 1 from public.organizations where id = p_organization_id for update;
  if not found then raise exception 'NOT_FOUND: Agency not found'; end if;
  if public.org_consumption_live(p_organization_id) then
    raise exception 'ALREADY_SWITCHED: This agency is already on consumption billing';
  end if;

  begin
    for r in select * from public.consumption_cutover_compute(p_organization_id) loop
      if r.consumption_usd > 0 then
        insert into public.ledger_entries
          (client_id, type, reference_type, reference_id, usd_amount, bdt_amount, debit_bdt, credit_bdt,
           debit_usd, credit_usd, description, created_by, organization_id, ad_account_id,
           idempotency_key, details)
        values
          (r.client_id, 'CREDIT_CONSUMPTION', 'CUTOVER', v_since::text, r.consumption_usd, 0, 0, 0,
           r.consumption_usd, 0,
           format('Spend on %s up to the switch to consumption billing', r.account_code),
           p_actor, p_organization_id, r.ad_account_id,
           format('cutover:%s:%s:consumption', r.client_id, r.ad_account_id), to_jsonb(r));
        v_rows := v_rows + 1;
      end if;
      if r.credit_usd > 0 then
        insert into public.ledger_entries
          (client_id, type, reference_type, reference_id, usd_amount, bdt_amount, debit_bdt, credit_bdt,
           debit_usd, credit_usd, description, created_by, organization_id, ad_account_id,
           idempotency_key, details)
        values
          (r.client_id, 'CREDIT_ASSIGNMENT', 'CUTOVER', v_since::text, r.credit_usd, 0, 0, 0, 0, 0,
           format('Credit on %s from before this ledger', r.account_code),
           p_actor, p_organization_id, r.ad_account_id,
           format('cutover:%s:%s:credit', r.client_id, r.ad_account_id), to_jsonb(r));
        v_rows := v_rows + 1;
      end if;
    end loop;

    -- A limit-request prepayment pays that request's account.
    for r in
      select l.id, l.client_id, l.credit_usd, lr.ad_account_id, a.account_code, p.payment_number
      from public.ledger_entries l
      join public.payments p on p.id::text = l.reference_id
      join public.limit_requests lr on lr.request_number = p.transaction_reference and lr.client_id = p.client_id
      join public.ad_accounts a on a.id = lr.ad_account_id
      where l.organization_id = p_organization_id and l.type = 'PAYMENT' and l.reference_type = 'PAYMENT'
        and l.ad_account_id is null and p.ad_account_id is null
        and p.payment_method = 'Limit Request Prepayment' and l.credit_usd > 0
    loop
      insert into public.ledger_entries
        (client_id, type, reference_type, reference_id, usd_amount, bdt_amount, debit_bdt, credit_bdt,
         debit_usd, credit_usd, description, created_by, organization_id, ad_account_id, idempotency_key)
      values
        (r.client_id, 'PAYMENT_ALLOCATION', 'CUTOVER', r.id::text, r.credit_usd, 0, 0, 0, 0, r.credit_usd,
         format('Prepayment %s applied to %s', r.payment_number, r.account_code),
         p_actor, p_organization_id, r.ad_account_id, 'cutover:prepay:' || r.id);
      v_rows := v_rows + 1;
    end loop;

    update public.organizations set consumption_since = v_since where id = p_organization_id;

    for v_c in select id from public.clients where organization_id = p_organization_id order by client_code loop
      perform public.auto_allocate_client(v_c, p_actor);
    end loop;

    select jsonb_build_object(
      'organization_id', p_organization_id,
      'since', v_since,
      'opening_rows', v_rows,
      'clients', coalesce((
        select jsonb_agg(to_jsonb(cb) || jsonb_build_object('client_code', c.client_code)
                         order by c.client_code)
        from public.consumption_client_balances(p_organization_id, null) cb
        join public.clients c on c.id = cb.client_id), '[]'::jsonb),
      'accounts', coalesce((
        select jsonb_agg(to_jsonb(b) || jsonb_build_object('client_code', c.client_code,
                                                           'account_code', a.account_code)
                         order by c.client_code, a.account_code nulls first)
        from public.consumption_balances(p_organization_id, null) b
        join public.clients c on c.id = b.client_id
        left join public.ad_accounts a on a.id = b.ad_account_id), '[]'::jsonb),
      'totals', (select to_jsonb(t) from public.consumption_org_totals(p_organization_id) t)
    ) into v_result;

    if p_dry_run then
      raise exception 'CUTOVER_DRY_RUN';
    end if;
  exception
    when raise_exception then
      if sqlerrm = 'CUTOVER_DRY_RUN' then
        return v_result || jsonb_build_object('dry_run', true);
      end if;
      raise;
  end;

  insert into public.audit_logs
    (actor_user_id, action, entity_type, entity_id, new_values, organization_id)
  values
    (p_actor, 'CONSUMPTION_BILLING_STARTED', 'ORGANIZATION', p_organization_id::text,
     jsonb_build_object('since', v_since, 'opening_rows', v_rows, 'totals', v_result -> 'totals'),
     p_organization_id);
  return v_result || jsonb_build_object('dry_run', false);
end;
$$;

-- ---------------------------------------------------------------------------
-- 14. Existing functions, patched
-- ---------------------------------------------------------------------------

-- approve_payment: unchanged, except a switched agency applies unallocated
-- money to the oldest due (the ledger row takes payments.ad_account_id via trigger).
create or replace function public.approve_payment(
  p_payment_id      uuid,
  p_actor           uuid,
  p_organization_id uuid,
  p_amount_bdt      numeric default null,
  p_usd_rate        numeric default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_pay      public.payments;
  v_req      public.payment_requests;
  v_ledger_id uuid;
  v_total_approved numeric(18, 2);
  v_final_amount numeric(18, 2);
  v_rate     numeric(12, 4);
  v_usd      numeric(18, 2);
begin
  select * into v_pay from public.payments where id = p_payment_id for update;
  if not found then raise exception 'Payment not found'; end if;
  if v_pay.organization_id <> p_organization_id then
    raise exception 'Payment not found';
  end if;
  if v_pay.status <> 'PENDING' then
    raise exception 'Payment is not pending (current status: %)', v_pay.status;
  end if;

  if p_amount_bdt is not null and p_amount_bdt <= 0 then
    raise exception 'Amount must be greater than zero';
  end if;
  if p_usd_rate is not null and p_usd_rate <= 0 then
    raise exception 'NO_RATE: The USD rate must be greater than zero';
  end if;

  v_final_amount := coalesce(p_amount_bdt, v_pay.amount_bdt);
  v_rate := coalesce(p_usd_rate, public.client_fallback_usd_rate(v_pay.client_id));
  if v_rate is null or v_rate <= 0 then
    raise exception 'NO_RATE: Set a USD rate for this client before approving the payment';
  end if;
  v_usd := round(v_final_amount / v_rate, 2);

  if p_amount_bdt is not null and p_amount_bdt <> v_pay.amount_bdt then
    update public.payments set amount_bdt = p_amount_bdt where id = p_payment_id;
  end if;

  update public.payments
  set status = 'APPROVED', reviewed_by = p_actor, reviewed_at = now(),
      usd_rate = v_rate, amount_usd = v_usd
  where id = p_payment_id;

  insert into public.ledger_entries
  (client_id, type, reference_type, reference_id, usd_amount, usd_rate,
   bdt_amount, debit_bdt, credit_bdt, debit_usd, credit_usd, description, created_by, organization_id)
  values
  (v_pay.client_id, 'PAYMENT', 'PAYMENT', p_payment_id::text, v_usd, v_rate,
    v_final_amount, 0, v_final_amount, 0, v_usd, 'Payment ' || v_pay.payment_number, p_actor, v_pay.organization_id)
  returning id into v_ledger_id;

  -- Advance the linked payment request's status if applicable (spec §47).
  if v_pay.payment_request_id is not null then
    select * into v_req from public.payment_requests
      where id = v_pay.payment_request_id for update;
    if found then
      select coalesce(sum(amount_bdt), 0) into v_total_approved
        from public.payments
        where payment_request_id = v_req.id and status = 'APPROVED';
      update public.payment_requests
        set status = case
          when v_total_approved >= v_req.requested_amount_bdt then 'PAID'
          else 'PARTIALLY_PAID'
        end
        where id = v_req.id;
    end if;
  end if;

  -- Consumption billing: money not tied to an account pays the oldest due.
  if public.org_consumption_live(v_pay.organization_id) then
    perform public.auto_allocate_client(v_pay.client_id, p_actor);
  end if;

  insert into public.audit_logs
  (actor_user_id, action, entity_type, entity_id, old_values, new_values, organization_id)
  values
  (p_actor, 'PAYMENT_APPROVED', 'PAYMENT', p_payment_id::text,
    case when p_amount_bdt is not null and p_amount_bdt <> v_pay.amount_bdt
      then jsonb_build_object('amount_bdt', v_pay.amount_bdt) else null end,
    jsonb_build_object('amount_bdt', v_final_amount, 'usd_rate', v_rate, 'amount_usd', v_usd,
                       'ledger_id', v_ledger_id),
    v_pay.organization_id);

  return v_ledger_id;
end;
$$;

-- submit_payment: a switched agency takes payments beyond the due as advance.
create or replace function public.submit_payment(
  p_client_id             uuid,
  p_amount_bdt            numeric,
  p_payment_method        text,
  p_transaction_reference text,
  p_payment_request_id    uuid,
  p_actor                 uuid,
  p_organization_id       uuid
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_org        uuid;
  v_rate       numeric;
  v_due_usd    numeric(18, 2);
  v_pending    numeric(18, 2);
  v_cap_bdt    numeric(18, 2);
  v_payment_id uuid;
begin
  if p_amount_bdt is null or p_amount_bdt <= 0 then
    raise exception 'Amount must be greater than zero';
  end if;

  -- Lock the client row so concurrent submissions for one client queue up
  -- and can't both pass the guard on the same snapshot.
  select organization_id, usd_rate into v_org, v_rate
    from public.clients where id = p_client_id for update;
  if not found then raise exception 'Client not found'; end if;
  if v_org <> p_organization_id then raise exception 'Client not found'; end if;

  -- Consumption billing: paying ahead is allowed (it becomes advance).
  if not public.org_consumption_live(p_organization_id) then
    select coalesce(sum(debit_usd), 0) - coalesce(sum(credit_usd), 0)
      into v_due_usd
      from public.ledger_entries
      where client_id = p_client_id;
    if v_due_usd <= 0 then
      raise exception 'OVERPAYMENT: you have no outstanding due to pay right now';
    end if;

    if v_rate is not null and v_rate > 0 then
      select coalesce(sum(amount_bdt), 0)
        into v_pending
        from public.payments
        where client_id = p_client_id and status = 'PENDING';
      v_cap_bdt := round(v_due_usd * v_rate, 2) - v_pending;
      if v_cap_bdt <= 0 then
        raise exception 'OVERPAYMENT: payments awaiting approval already cover what you owe';
      end if;
      if p_amount_bdt > v_cap_bdt then
        raise exception 'OVERPAYMENT: the most you can pay now is ৳% ($% at ৳% per $1, less payments awaiting approval)',
          v_cap_bdt, v_due_usd, rtrim(rtrim((v_rate::numeric(12, 4))::text, '0'), '.');
      end if;
    end if;
  end if;

  if p_payment_request_id is not null then
    if not exists (
      select 1 from public.payment_requests
      where id = p_payment_request_id and client_id = p_client_id
    ) then
      raise exception 'Payment request not found';
    end if;
  end if;

  insert into public.payments
    (client_id, payment_request_id, amount_bdt, payment_method,
     transaction_reference, submitted_by, status, organization_id)
  values
    (p_client_id, p_payment_request_id, p_amount_bdt, p_payment_method,
     p_transaction_reference, p_actor, 'PENDING', v_org)
  returning id into v_payment_id;

  return v_payment_id;
end;
$$;

-- release_ad_account_with_balance: a switched agency can't credit unused credit
-- back (it was never billed); the assignment trigger returns it instead.
create or replace function public.release_ad_account_with_balance(
  p_account_id      uuid,
  p_actor           uuid,
  p_organization_id uuid,
  p_notes           text,
  p_balance_action  text,
  p_unused_usd      numeric,
  p_refund_usd      numeric,
  p_usd_rate        numeric
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_account      public.ad_accounts;
  v_assignment   public.ad_account_assignments;
  v_limit_after  numeric(18, 2);
  v_refund       numeric(18, 2) := 0;
  v_refund_bdt   numeric(18, 2) := 0;
  v_adjustment   uuid;
begin
  if p_balance_action is null or p_balance_action not in ('NONE', 'KEEP', 'REFUND') then
    raise exception 'INVALID_ACTION: Choose what happens to the unused balance';
  end if;
  if p_balance_action = 'REFUND' and public.org_consumption_live(p_organization_id) then
    raise exception 'CONSUMPTION_BILLING: Unused credit is never billed, so there is nothing to credit back';
  end if;

  select * into v_account from public.ad_accounts where id = p_account_id for update;
  if not found or not public.org_can_use_ad_account(p_account_id, p_organization_id) then
    raise exception 'NOT_FOUND: Ad account not found';
  end if;

  select * into v_assignment
    from public.ad_account_assignments
    where ad_account_id = p_account_id and status = 'ACTIVE'
    for update;
  if not found then raise exception 'NOT_ASSIGNED: No active assignment to release'; end if;

  v_limit_after := v_account.current_limit_usd;

  if p_balance_action = 'REFUND' then
    v_refund := round(coalesce(p_refund_usd, 0), 2);
    if v_refund <= 0 then
      raise exception 'INVALID_AMOUNT: Nothing to credit back';
    end if;
    if p_usd_rate is null or p_usd_rate <= 0 then
      raise exception 'NO_RATE: Set a USD rate for this client before crediting the balance back';
    end if;
    if v_refund > v_account.current_limit_usd then
      raise exception 'INVALID_AMOUNT: The account''s limit is only % USD', v_account.current_limit_usd;
    end if;
    -- A pending request or transfer was priced against the current limit;
    -- lowering it underneath one would break its opening balance.
    if exists (
      select 1 from public.limit_requests
      where ad_account_id = p_account_id
        and status in ('PENDING', 'PENDING_PLATFORM_REVIEW')
    ) then
      raise exception 'PENDING_LIMIT_REQUEST: Resolve the pending limit request on this account first';
    end if;
    if exists (
      select 1 from public.credit_transfers
      where status = 'PENDING_PLATFORM_REVIEW'
        and (source_account_id = p_account_id or destination_account_id = p_account_id)
    ) then
      raise exception 'PENDING_TRANSFER: This account has a credit move awaiting the platform';
    end if;

    v_refund_bdt := round(v_refund * p_usd_rate, 2);
    v_adjustment := public.create_adjustment(
      v_assignment.client_id,
      'REDUCE_DUE',
      v_refund_bdt,
      format('Unused balance on %s returned when the account was released ($%s at ৳%s/USD)',
             v_account.account_code, to_char(v_refund, 'FM999999990.00'),
             to_char(p_usd_rate, 'FM999999990.00')),
      format('Release of %s: limit %s → %s USD', v_account.account_code,
             v_account.current_limit_usd, v_account.current_limit_usd - v_refund),
      p_actor,
      p_organization_id,
      v_refund,      -- exact dollars: the ledger credit is the unused balance itself
      p_usd_rate
    );

    v_limit_after := v_account.current_limit_usd - v_refund;
    update public.ad_accounts set current_limit_usd = v_limit_after where id = p_account_id;
  end if;

  update public.ad_account_assignments
    set status = 'RELEASED',
        released_at = now(),
        released_by = p_actor,
        closing_limit_usd = v_limit_after,
        notes = coalesce(p_notes, notes)
    where id = v_assignment.id;

  update public.ad_accounts set status = 'AVAILABLE' where id = p_account_id;

  insert into public.audit_logs
    (actor_user_id, action, entity_type, entity_id, old_values, new_values, metadata, organization_id)
  values
    (p_actor, 'ACCOUNT_RELEASED', 'AD_ACCOUNT', p_account_id::text,
     jsonb_build_object('client_id', v_assignment.client_id,
                        'current_limit_usd', v_account.current_limit_usd),
     jsonb_build_object('assignment_id', v_assignment.id,
                        'closing_limit_usd', v_limit_after,
                        'current_limit_usd', v_limit_after),
     jsonb_build_object('balance_action', p_balance_action,
                        'unused_usd', p_unused_usd,
                        'refund_usd', nullif(v_refund, 0),
                        'refund_bdt', nullif(v_refund_bdt, 0),
                        'usd_rate', case when p_balance_action = 'REFUND' then p_usd_rate end,
                        'adjustment_id', v_adjustment),
     p_organization_id);

  return jsonb_build_object(
    'assignment_id', v_assignment.id,
    'client_id', v_assignment.client_id,
    'adjustment_id', v_adjustment,
    'refund_usd', v_refund,
    'refund_bdt', v_refund_bdt,
    'limit_after', v_limit_after
  );
end;
$$;

-- close_client: a switched agency settles nothing per account.
create or replace function public.close_client(
  p_client_id       uuid,
  p_organization_id uuid,
  p_actor           uuid,
  p_accounts        jsonb,    -- [{account_id, unused_usd, over_usd, usd_rate}], one per active account
  p_charge_over     boolean,
  p_payback         jsonb,    -- null, or {amount_usd, usd_rate, method, reference, note}
  p_deactivate      boolean,
  p_notes           text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_client    public.clients;
  v_active    uuid[];
  v_given     uuid[];
  e           jsonb;
  v_acc_id    uuid;
  v_unused    numeric(18, 2);
  v_over      numeric(18, 2);
  v_rate      numeric;
  v_account   public.ad_accounts;
  v_release   jsonb;
  v_adj       uuid;
  v_charged   numeric(18, 2);
  v_results   jsonb := '[]'::jsonb;
  v_credited  numeric(18, 2) := 0;
  v_total_chg numeric(18, 2) := 0;
  v_payback   jsonb;
  v_fin       record;
  v_notes     text := coalesce(nullif(trim(coalesce(p_notes, '')), ''), 'Client closed');
begin
  select * into v_client
    from public.clients
    where id = p_client_id and organization_id = p_organization_id
    for update;
  if not found then raise exception 'NOT_FOUND: Client not found'; end if;

  if p_accounts is null or jsonb_typeof(p_accounts) <> 'array' then
    raise exception 'INVALID_ACCOUNTS: The account list is missing';
  end if;

  -- The server read these accounts from Meta a moment ago; if the client's
  -- accounts changed since, those figures are for the wrong set.
  select coalesce(array_agg(ad_account_id order by ad_account_id), '{}')
    into v_active
    from public.ad_account_assignments
    where client_id = p_client_id and status = 'ACTIVE';
  select coalesce(array_agg((x ->> 'account_id')::uuid order by (x ->> 'account_id')::uuid), '{}')
    into v_given
    from jsonb_array_elements(p_accounts) x;
  if v_active is distinct from v_given then
    raise exception 'ACCOUNTS_CHANGED: %''s ad accounts changed since you opened this — close it and open it again',
      v_client.name;
  end if;

  -- Money still in flight would change the balance after the close.
  if exists (select 1 from public.limit_requests
             where client_id = p_client_id and status in ('PENDING', 'PENDING_PLATFORM_REVIEW')) then
    raise exception 'PENDING_LIMIT_REQUEST: Approve or reject %''s pending limit requests first', v_client.name;
  end if;
  if exists (select 1 from public.payments where client_id = p_client_id and status = 'PENDING') then
    raise exception 'PENDING_PAYMENT: Approve or reject %''s pending payment first', v_client.name;
  end if;

  for e in select * from jsonb_array_elements(p_accounts) loop
    v_acc_id := (e ->> 'account_id')::uuid;
    v_unused := round(coalesce((e ->> 'unused_usd')::numeric, 0), 2);
    v_over   := round(coalesce((e ->> 'over_usd')::numeric, 0), 2);
    v_rate   := nullif((e ->> 'usd_rate')::numeric, 0);
    v_charged := 0;
    v_adj := null;
    if public.org_consumption_live(p_organization_id) and (v_unused > 0 or v_over > 0) then
      raise exception 'CONSUMPTION_BILLING: Unused credit isn''t billed and spend is already charged, so there is nothing to settle per account';
    end if;
    if v_unused < 0 or v_over < 0 or (v_unused > 0 and v_over > 0) then
      raise exception 'INVALID_ACCOUNTS: Impossible figures for an account';
    end if;
    if (v_unused > 0 or (v_over > 0 and p_charge_over)) and (v_rate is null or v_rate < 0) then
      raise exception 'NO_RATE: Set a USD rate for % first', v_client.name;
    end if;

    select * into v_account from public.ad_accounts where id = v_acc_id;

    if v_unused > 0 then
      v_release := public.release_ad_account_with_balance(
        v_acc_id, p_actor, p_organization_id, v_notes, 'REFUND', v_unused, v_unused, v_rate);
      v_credited := v_credited + v_unused;
    else
      v_release := public.release_ad_account_with_balance(
        v_acc_id, p_actor, p_organization_id, v_notes, 'NONE', 0, null, null);
    end if;

    if v_over > 0 and p_charge_over then
      v_adj := public.create_adjustment(
        p_client_id,
        'ADD_DUE',
        null,
        format('Spend past the billed limit on %s, charged when the client was closed ($%s at ৳%s/USD)',
               v_account.account_code, to_char(v_over, 'FM999999990.00'),
               to_char(v_rate, 'FM999999990.00')),
        format('Close client: limit %s → %s USD', v_account.current_limit_usd,
               v_account.current_limit_usd + v_over),
        p_actor,
        p_organization_id,
        v_over,
        v_rate
      );
      -- Billed now up to what was spent: the next holder starts from there.
      update public.ad_accounts
        set current_limit_usd = current_limit_usd + v_over
        where id = v_acc_id;
      update public.ad_account_assignments
        set closing_limit_usd = closing_limit_usd + v_over
        where id = (v_release ->> 'assignment_id')::uuid;
      v_charged := v_over;
      v_total_chg := v_total_chg + v_over;
    end if;

    v_results := v_results || jsonb_build_object(
      'account_id', v_acc_id,
      'account_code', v_account.account_code,
      'refund_usd', v_unused,
      'charged_usd', v_charged,
      'charge_adjustment_id', v_adj,
      'limit_after', (select current_limit_usd from public.ad_accounts where id = v_acc_id)
    );
  end loop;

  -- Belt and braces: nothing may still be assigned once the close is done.
  if exists (select 1 from public.ad_account_assignments
             where client_id = p_client_id and status = 'ACTIVE') then
    raise exception 'ACCOUNTS_CHANGED: %''s ad accounts changed while closing — try again', v_client.name;
  end if;

  if p_payback is not null and jsonb_typeof(p_payback) = 'object' then
    v_payback := public.record_client_payback(
      p_client_id, p_organization_id, p_actor,
      (p_payback ->> 'amount_usd')::numeric,
      (p_payback ->> 'usd_rate')::numeric,
      p_payback ->> 'method',
      p_payback ->> 'reference',
      p_payback ->> 'note');
  end if;

  if p_deactivate then
    update public.clients set status = 'INACTIVE' where id = p_client_id;
  end if;

  if public.org_consumption_live(p_organization_id) then
    select coalesce(sum(due_usd - advance_usd), 0) as current_due_usd into v_fin
      from public.consumption_client_balances(p_organization_id, p_client_id);
  else
    select * into v_fin from public.client_financials_usd(p_client_id);
  end if;

  if jsonb_array_length(v_results) = 0 and v_payback is null and not coalesce(p_deactivate, false) then
    raise exception 'NOTHING_TO_DO: % has no ad accounts, nothing to pay back and stays active', v_client.name;
  end if;

  insert into public.audit_logs
    (actor_user_id, action, entity_type, entity_id, old_values, new_values, organization_id)
  values
    (p_actor, 'CLIENT_CLOSED', 'CLIENT', p_client_id::text,
     jsonb_build_object('status', v_client.status),
     jsonb_build_object('accounts', v_results, 'credited_usd', v_credited, 'charged_usd', v_total_chg,
                        'charge_over', coalesce(p_charge_over, false), 'payback', v_payback,
                        'deactivated', coalesce(p_deactivate, false),
                        'due_usd_after', v_fin.current_due_usd),
     p_organization_id);

  return jsonb_build_object(
    'accounts', v_results,
    'credited_usd', v_credited,
    'charged_usd', v_total_chg,
    'payback', v_payback,
    'deactivated', coalesce(p_deactivate, false),
    'due_usd_after', v_fin.current_due_usd
  );
end;
$$;

-- reset_all_data: also clears advance adjustment requests.
create or replace function public.reset_all_data(p_organization_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  -- 1) Delete this organization's rows only, children before parents.
  --    exchange_rates is preserved so the configured USD rate (needed for
  --    billing + USD display) survives, matching the original behavior.
  delete from public.notifications where organization_id = p_organization_id;
  delete from public.audit_logs where organization_id = p_organization_id;
  delete from public.advance_adjustment_requests where organization_id = p_organization_id;
  delete from public.adjustments where organization_id = p_organization_id;
  delete from public.payments where organization_id = p_organization_id;
  delete from public.payment_requests where organization_id = p_organization_id;
  delete from public.ledger_entries where organization_id = p_organization_id;
  delete from public.attachments where organization_id = p_organization_id;
  delete from public.limit_requests where organization_id = p_organization_id;
  delete from public.credit_transfers where organization_id = p_organization_id;
  delete from public.ad_account_assignments where organization_id = p_organization_id;
  delete from public.ad_accounts where organization_id = p_organization_id;
  delete from public.client_employees where organization_id = p_organization_id;
  delete from public.employees where organization_id = p_organization_id;
  delete from public.client_memberships where organization_id = p_organization_id;
  delete from public.clients where organization_id = p_organization_id;

  -- 2) Delete every CLIENT login belonging to THIS organization (cascades
  --    their profile + any remaining memberships).
  delete from auth.users
  where id in (
    select p.user_id
    from public.user_profiles p
    join public.roles r on r.id = p.role_id
    where r.key = 'CLIENT' and p.organization_id = p_organization_id
  );

  -- NOTE: the document-code sequences are shared across ALL organizations and
  -- are deliberately NOT reset here — see 000032's header note.
end;
$$;

-- ---------------------------------------------------------------------------
-- 15. Service role only (000050–52)
-- ---------------------------------------------------------------------------

do $$
declare
  f text;
begin
  foreach f in array array[
    'public.org_consumption_live(uuid)',
    'public.is_org_owner(uuid, uuid)',
    'public.consumption_effects(uuid, uuid)',
    'public.consumption_balances(uuid, uuid)',
    'public.consumption_client_balances(uuid, uuid)',
    'public.consumption_org_totals(uuid)',
    'public.consumption_bucket(uuid, uuid, uuid)',
    'public.trg_payments_prepayment_account()',
    'public.trg_ledger_entry_account()',
    'public.trg_assignment_credit()',
    'public.trg_credit_transfer_ledger()',
    'public.auto_allocate_client(uuid, uuid)',
    'public.allocate_unallocated_payment(uuid, uuid, uuid, numeric, uuid, text)',
    'public.sync_consumption(uuid)',
    'public.advance_reserved(uuid, uuid, text, uuid)',
    'public.advance_adjustment_check(uuid, uuid, uuid, uuid, numeric, uuid)',
    'public.request_advance_adjustment(uuid, uuid, uuid, uuid, numeric, uuid, text, text)',
    'public.approve_advance_adjustment(uuid, uuid, uuid)',
    'public.close_advance_adjustment(uuid, uuid, uuid, text, text)',
    'public.post_credit_adjustment(uuid, uuid, uuid, numeric, text, uuid)',
    'public.create_billing_adjustment(uuid, uuid, uuid, text, numeric, text, text, uuid)',
    'public.reverse_financial_transaction(uuid, text, uuid, uuid)',
    'public.record_client_payback(uuid, uuid, uuid, numeric, numeric, text, text, text)',
    'public.consumption_cutover_compute(uuid)',
    'public.consumption_cutover_apply(uuid, uuid, boolean)',
    'public.approve_payment(uuid, uuid, uuid, numeric, numeric)',
    'public.submit_payment(uuid, numeric, text, text, uuid, uuid, uuid)',
    'public.release_ad_account_with_balance(uuid, uuid, uuid, text, text, numeric, numeric, numeric)',
    'public.close_client(uuid, uuid, uuid, jsonb, boolean, jsonb, boolean, text)',
    'public.reset_all_data(uuid)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;
