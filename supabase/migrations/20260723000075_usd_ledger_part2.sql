-- Dollar ledger, part 2: the screens switch to dollars (owner, 2026-12-24;
-- docs/USD_SWITCH.md).
--
-- Every ledger row has had its dollars since the cutover (applied on
-- production 2026-12-22). From here on the app reads them, so:
--   1. ledger_entries.debit_usd / credit_usd become NOT NULL (and ≥ 0). The
--      migration refuses if any row still lacks dollars — it never fills
--      them in itself.
--   2. client_dues_usd(org) — every client's dollar billed / paid / due, the
--      dollar counterpart of all_client_dues().
--   3. payment_requests get the dollars asked for (+ the rate the taka was
--      shown at); old rows keep only their taka.
--   4. submit_payment's overpayment guard reads the dollar due.
--   5. The usd_cutover_* functions are dropped: history was converted once,
--      and they must never run again.
--
-- Backward compatible: old app code keeps calling client_financials() /
-- all_client_dues() (left in place), and every ledger writer already writes
-- dollars (000072, 000074).

do $$
declare
  v_missing bigint;
begin
  select count(*) into v_missing
  from public.ledger_entries
  where debit_usd is null or credit_usd is null;
  if v_missing > 0 then
    raise exception 'UNCONVERTED: % ledger rows have no dollars yet — convert them before 000075', v_missing;
  end if;
end;
$$;

alter table public.ledger_entries
  alter column debit_usd set not null,
  alter column credit_usd set not null,
  add constraint ledger_entries_usd_non_negative check (debit_usd >= 0 and credit_usd >= 0);

comment on column public.ledger_entries.debit_usd is
  'Dollars this entry adds to the client''s due — authoritative (000072, NOT NULL since 000075).';
comment on column public.ledger_entries.credit_usd is
  'Dollars this entry takes off the client''s due — authoritative (000072, NOT NULL since 000075).';
comment on column public.ledger_entries.debit_bdt is
  'Taka billed at the time, as recorded — display and audit only since 000075; the due is in dollars.';
comment on column public.ledger_entries.credit_bdt is
  'Taka received at the time, as recorded — display and audit only since 000075; the due is in dollars.';

-- ---------------------------------------------------------------------------
alter table public.payment_requests
  add column if not exists requested_amount_usd numeric(18, 2)
    check (requested_amount_usd is null or requested_amount_usd > 0),
  add column if not exists usd_rate numeric(12, 4)
    check (usd_rate is null or usd_rate > 0);
comment on column public.payment_requests.requested_amount_usd is
  'Dollars the agency asked for (000075). NULL on requests made in taka before it.';
comment on column public.payment_requests.usd_rate is
  'Client rate when the request was made; requested_amount_bdt = requested_amount_usd × this (000075).';

-- ---------------------------------------------------------------------------
create or replace function public.client_dues_usd(p_organization_id uuid)
returns table (
  client_id        uuid,
  client_code      text,
  name             text,
  status           public.client_status,
  usd_rate         numeric,
  total_billed_usd numeric,
  total_paid_usd   numeric,
  current_due_usd  numeric
)
language sql
stable
security definer
set search_path = public
as $$
  select
    c.id,
    c.client_code,
    c.name,
    c.status,
    c.usd_rate,
    coalesce(sum(l.debit_usd), 0),
    coalesce(sum(l.credit_usd), 0),
    coalesce(sum(l.debit_usd), 0) - coalesce(sum(l.credit_usd), 0)
  from public.clients c
  left join public.ledger_entries l on l.client_id = c.id
  where c.organization_id = p_organization_id
  group by c.id, c.client_code, c.name, c.status, c.usd_rate
  order by c.client_code;
$$;

-- ---------------------------------------------------------------------------
-- submit_payment: the overpayment guard reads the DOLLAR due. A client pays
-- in taka, so the most it can submit is dollars owed × its rate, less taka
-- already awaiting approval (a guard only — the due itself is never taka).
-- Without a usable rate there's no taka cap, only "something must be owed".
-- Same signature, so grants are kept.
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

-- ---------------------------------------------------------------------------
drop function if exists public.usd_cutover_apply(jsonb);
drop function if exists public.usd_cutover_preview();
drop function if exists public.usd_cutover_compute(uuid);

-- ---------------------------------------------------------------------------
-- Service role only.
do $$
begin
  execute 'revoke all on function public.client_dues_usd(uuid) from public, anon, authenticated';
  execute 'grant execute on function public.client_dues_usd(uuid) to service_role';
end;
$$;
