-- Dollar ledger, part 1: dollars beside taka (owner decision, 2026-12-17).
--
-- The client's due moves from taka (BDT) to dollars (USD): rate changes
-- (130 → 134 …) made every BDT↔USD conversion a hassle — Net Credit, refunds
-- on release, per-account rates. Decisions (owner, 2026-12-17):
--   * the client owes DOLLARS. A top-up adds $X; a taka payment is converted
--     once, when approved, at the client's rate (the admin may change it) and
--     records taka received + rate + dollars credited;
--   * history gets dollar values too, rebuilt oldest-first (FIFO): each taka
--     payment pays the oldest unpaid top-ups at THEIR billed rates. Old taka
--     adjustment debits convert at the rate of the top-up just before them.
--
-- This migration is additive and changes nothing anyone sees:
--   1. nullable dollar columns on ledger_entries, payments, adjustments;
--   2. every money function now ALSO writes dollars (approve_limit_request,
--      approve_payment [+ optional p_usd_rate], create_adjustment [+ optional
--      p_amount_usd / p_usd_rate], reverse_financial_transaction,
--      release_ad_account_with_balance — which now credits the exact dollars);
--   3. client_financials_usd() — the dollar due (used once the screens switch);
--   4. usd_cutover_preview() / usd_cutover_apply(expected) — fill dollars into
--      existing history. apply() runs only with the per-client dollar dues the
--      owner signed off, and refuses if anything moved since (CUTOVER_CHANGED).
-- The taka columns are never changed. Old app code keeps working: new
-- parameters have defaults and no return type changes.

alter table public.ledger_entries
  add column if not exists debit_usd  numeric(18, 2),
  add column if not exists credit_usd numeric(18, 2);
comment on column public.ledger_entries.debit_usd is
  'Dollars this entry adds to the client''s due (000072). NULL only on history not yet converted by usd_cutover_apply().';
comment on column public.ledger_entries.credit_usd is
  'Dollars this entry takes off the client''s due (000072). NULL only on history not yet converted by usd_cutover_apply().';

alter table public.payments
  add column if not exists usd_rate   numeric(12, 4),
  add column if not exists amount_usd numeric(18, 2);
comment on column public.payments.usd_rate is
  'BDT per USD used to convert this payment when approved (000072); for converted history, the effective rate of the top-ups it paid.';
comment on column public.payments.amount_usd is 'Dollars credited for this payment (000072). NULL while pending.';

alter table public.adjustments
  add column if not exists usd_rate   numeric(12, 4),
  add column if not exists amount_usd numeric(18, 2);
comment on column public.adjustments.amount_usd is 'Dollar amount of this adjustment (000072).';

-- ---------------------------------------------------------------------------
-- The rate to convert a client's taka when none was given: the client's own
-- rate, else the rate of its latest top-up. NULL when neither exists.
create or replace function public.client_fallback_usd_rate(p_client_id uuid)
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(
    (select nullif(usd_rate, 0) from public.clients where id = p_client_id),
    (select usd_rate from public.ledger_entries
      where client_id = p_client_id and type = 'LIMIT_APPROVAL' and usd_rate > 0
      order by created_at desc, transaction_number desc
      limit 1)
  );
$$;

-- ---------------------------------------------------------------------------
create or replace function public.approve_limit_request(
  p_request_id      uuid,
  p_approved_amount numeric,
  p_approved_rate   numeric,
  p_actor           uuid,
  p_organization_id uuid,
  p_admin_note      text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_req        public.limit_requests;
  v_account    public.ad_accounts;
  v_assignment public.ad_account_assignments;
  v_new_limit  numeric(18, 2);
  v_charge     numeric(18, 2);
  v_ledger_id  uuid;
  v_payment_id uuid;
  v_payment_ledger_id uuid;
  v_paid_usd   numeric(18, 2);
begin
  if p_approved_amount is null or p_approved_amount <= 0 then
    raise exception 'Approved amount must be greater than zero';
  end if;
  if p_approved_rate is null or p_approved_rate <= 0 then
    raise exception 'USD rate must be greater than zero';
  end if;

  -- Lock the request and verify it is still pending (blocks double approval).
  select * into v_req from public.limit_requests where id = p_request_id for update;
  if not found then raise exception 'Limit request not found'; end if;
  if v_req.organization_id <> p_organization_id then
    raise exception 'Limit request not found';
  end if;
  if v_req.status not in ('PENDING', 'PENDING_PLATFORM_REVIEW') then
    raise exception 'Request is not pending (current status: %)', v_req.status;
  end if;

  -- Lock the ad account and its active assignment.
  select * into v_account from public.ad_accounts where id = v_req.ad_account_id for update;
  if not found then raise exception 'Ad account not found'; end if;

  select * into v_assignment
    from public.ad_account_assignments
    where id = v_req.assignment_id
    for update;
  if not found then raise exception 'Assignment not found'; end if;
  if v_assignment.status <> 'ACTIVE' or v_assignment.client_id <> v_req.client_id then
    raise exception 'The account is no longer actively assigned to this client';
  end if;
  if v_account.status = 'INACTIVE' or v_account.status = 'SUSPENDED' then
    raise exception 'Account is % and cannot receive limit approvals', v_account.status;
  end if;

  -- Stale opening balance protection (spec §30): the baseline must still match.
  if v_req.opening_balance_usd <> v_account.current_limit_usd then
    raise exception 'STALE_BASELINE: request opening balance is %, but the account current limit is now %. Rebase before approving.',
      v_req.opening_balance_usd, v_account.current_limit_usd;
  end if;

  -- Authoritative, decimal-safe calculation (spec §28).
  v_new_limit := v_req.opening_balance_usd + p_approved_amount;
  v_charge := round(p_approved_amount * p_approved_rate, 2);

  update public.limit_requests
    set approved_amount_usd    = p_approved_amount,
        approved_usd_rate      = p_approved_rate,
        approved_new_limit_usd = v_new_limit,
        bdt_charge             = v_charge,
        status                 = 'APPROVED',
        reviewed_by            = p_actor,
        reviewed_at            = now(),
        approved_at            = now(),
        admin_note             = p_admin_note
    where id = p_request_id;

  update public.ad_accounts
    set current_limit_usd = v_new_limit
    where id = v_req.ad_account_id;

  -- 000072: the dollars owed are the approved amount itself.
  insert into public.ledger_entries
    (client_id, type, reference_type, reference_id,
     usd_amount, usd_rate, bdt_amount, debit_bdt, credit_bdt, debit_usd, credit_usd,
     description, created_by, organization_id)
  values
    (v_req.client_id, 'LIMIT_APPROVAL', 'LIMIT_REQUEST', p_request_id::text,
     p_approved_amount, p_approved_rate, v_charge, v_charge, 0, p_approved_amount, 0,
     'Limit approval ' || v_req.request_number, p_actor, v_req.organization_id)
  returning id into v_ledger_id;

  -- Prepaid AND partial: the client already paid amount_paid_bdt up front
  -- (proof attached at submission) — record it as an APPROVED payment +
  -- matching PAYMENT ledger credit. Postpaid requests never have a positive
  -- amount_paid_bdt, so this naturally no-ops for them. 000072: converted at
  -- the approved rate, like the charge it pays.
  if v_req.segment <> 'postpaid' and coalesce(v_req.amount_paid_bdt, 0) > 0 then
    v_paid_usd := round(v_req.amount_paid_bdt / p_approved_rate, 2);

    insert into public.payments
      (client_id, amount_bdt, usd_rate, amount_usd, payment_method, transaction_reference, status,
       submitted_by, reviewed_by, reviewed_at, organization_id)
    values
      (v_req.client_id, v_req.amount_paid_bdt, p_approved_rate, v_paid_usd, 'Limit Request Prepayment',
       v_req.request_number, 'APPROVED', v_req.requested_by, p_actor, now(), v_req.organization_id)
    returning id into v_payment_id;

    insert into public.ledger_entries
      (client_id, type, reference_type, reference_id, usd_amount, usd_rate,
       bdt_amount, debit_bdt, credit_bdt, debit_usd, credit_usd, description, created_by, organization_id)
    values
      (v_req.client_id, 'PAYMENT', 'PAYMENT', v_payment_id::text, v_paid_usd, p_approved_rate,
       v_req.amount_paid_bdt, 0, v_req.amount_paid_bdt, 0, v_paid_usd,
       'Prepayment for ' || v_req.request_number, p_actor, v_req.organization_id)
    returning id into v_payment_ledger_id;

    insert into public.audit_logs
      (actor_user_id, action, entity_type, entity_id, new_values, organization_id)
    values
      (p_actor, 'PAYMENT_APPROVED', 'PAYMENT', v_payment_id::text,
       jsonb_build_object(
         'amount_bdt', v_req.amount_paid_bdt,
         'usd_rate', p_approved_rate,
         'amount_usd', v_paid_usd,
         'ledger_id', v_payment_ledger_id,
         'source', 'LIMIT_REQUEST_AUTO_PAYMENT',
         'limit_request_id', p_request_id
       ), v_req.organization_id);
  end if;

  insert into public.audit_logs
    (actor_user_id, action, entity_type, entity_id, old_values, new_values, organization_id)
  values
    (p_actor, 'LIMIT_REQUEST_APPROVED', 'LIMIT_REQUEST', p_request_id::text,
     jsonb_build_object(
       'requested_amount_usd', v_req.requested_amount_usd,
       'opening_balance_usd', v_req.opening_balance_usd,
       'default_usd_rate', v_req.default_usd_rate
     ),
     jsonb_build_object(
       'approved_amount_usd', p_approved_amount,
       'approved_usd_rate', p_approved_rate,
       'approved_new_limit_usd', v_new_limit,
       'bdt_charge', v_charge,
       'amount_changed', p_approved_amount <> v_req.requested_amount_usd,
       'rate_changed', p_approved_rate <> v_req.default_usd_rate,
       'ledger_id', v_ledger_id,
       'payment_id', v_payment_id
     ), v_req.organization_id);

  return jsonb_build_object(
    'ledger_id', v_ledger_id,
    'payment_id', v_payment_id,
    'payment_ledger_id', v_payment_ledger_id
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- + p_usd_rate (optional): the rate that turns this taka payment into dollars.
-- Default: the client's rate (client_fallback_usd_rate).
drop function if exists public.approve_payment(uuid, uuid, uuid, numeric);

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

-- ---------------------------------------------------------------------------
-- + p_amount_usd / p_usd_rate (optional). Give dollars and the taka follows
-- at the rate (p_amount may then be NULL); give taka and the dollars follow.
-- The rate defaults to the client's (client_fallback_usd_rate).
drop function if exists public.create_adjustment(uuid, text, numeric, text, text, uuid, uuid);

create or replace function public.create_adjustment(
  p_client_id       uuid,
  p_type            text,
  p_amount          numeric,
  p_reason          text,
  p_internal_note   text,
  p_actor           uuid,
  p_organization_id uuid,
  p_amount_usd      numeric default null,
  p_usd_rate        numeric default null
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_led_type   public.ledger_entry_type;
  v_bdt        numeric(18, 2);
  v_usd        numeric(18, 2);
  v_rate       numeric(12, 4);
  v_ledger_id  uuid;
  v_adj_id     uuid;
  v_client_org uuid;
begin
  if p_amount_usd is not null then
    if p_amount_usd <= 0 then raise exception 'Amount must be greater than zero'; end if;
  elsif p_amount is null or p_amount <= 0 then
    raise exception 'Amount must be greater than zero';
  end if;
  if p_amount is not null and p_amount <= 0 then
    raise exception 'Amount must be greater than zero';
  end if;
  if p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'A reason is required';
  end if;
  if p_usd_rate is not null and p_usd_rate <= 0 then
    raise exception 'NO_RATE: The USD rate must be greater than zero';
  end if;

  select organization_id into v_client_org from public.clients where id = p_client_id;
  if not found then raise exception 'Client not found'; end if;
  if v_client_org <> p_organization_id then raise exception 'Client not found'; end if;

  if p_type = 'ADD_DUE' then
    v_led_type := 'ADJUSTMENT_DEBIT';
  elsif p_type = 'REDUCE_DUE' then
    v_led_type := 'ADJUSTMENT_CREDIT';
  else
    raise exception 'Invalid adjustment type: %', p_type;
  end if;

  v_rate := coalesce(p_usd_rate, public.client_fallback_usd_rate(p_client_id));
  if v_rate is null or v_rate <= 0 then
    raise exception 'NO_RATE: Set a USD rate for this client first';
  end if;
  if p_amount_usd is not null then
    v_usd := round(p_amount_usd, 2);
    v_bdt := coalesce(p_amount, round(v_usd * v_rate, 2));
  else
    v_bdt := p_amount;
    v_usd := round(p_amount / v_rate, 2);
  end if;
  if v_usd <= 0 or v_bdt <= 0 then
    raise exception 'Amount is too small';
  end if;

  insert into public.ledger_entries
    (client_id, type, reference_type, usd_amount, usd_rate, bdt_amount, debit_bdt, credit_bdt,
     debit_usd, credit_usd, description, created_by, organization_id)
  values
    (p_client_id, v_led_type, 'ADJUSTMENT', v_usd, v_rate, v_bdt,
     case when v_led_type = 'ADJUSTMENT_DEBIT' then v_bdt else 0 end,
     case when v_led_type = 'ADJUSTMENT_CREDIT' then v_bdt else 0 end,
     case when v_led_type = 'ADJUSTMENT_DEBIT' then v_usd else 0 end,
     case when v_led_type = 'ADJUSTMENT_CREDIT' then v_usd else 0 end,
     p_reason, p_actor, p_organization_id)
  returning id into v_ledger_id;

  insert into public.adjustments
    (client_id, type, amount_bdt, usd_rate, amount_usd, reference_type, reference_id, ledger_entry_id,
     reason, internal_note, created_by, organization_id)
  values
    (p_client_id, p_type::public.adjustment_type, v_bdt, v_rate, v_usd, 'LEDGER_ENTRY',
     v_ledger_id::text, v_ledger_id, p_reason, p_internal_note, p_actor, p_organization_id)
  returning id into v_adj_id;

  update public.ledger_entries
    set reference_id = v_adj_id::text
    where id = v_ledger_id;

  insert into public.audit_logs
    (actor_user_id, action, entity_type, entity_id, new_values, organization_id)
  values
    (p_actor, 'ADJUSTMENT_CREATED', 'ADJUSTMENT', v_adj_id::text,
     jsonb_build_object('client_id', p_client_id, 'type', p_type, 'amount_bdt', v_bdt,
                        'amount_usd', v_usd, 'usd_rate', v_rate), p_organization_id);

  return v_adj_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- A reversal mirrors the original's dollars as well as its taka. History that
-- hasn't been converted yet can't be reversed until usd_cutover_apply() ran.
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
  v_orig      public.ledger_entries;
  v_amount    numeric(18, 2);
  v_amount_usd numeric(18, 2);
  v_new_id    uuid;
begin
  if p_reason is null or length(trim(p_reason)) = 0 then
    raise exception 'A reason is required';
  end if;

  select * into v_orig from public.ledger_entries where id = p_ledger_id for update;
  if not found then raise exception 'Ledger entry not found'; end if;
  if v_orig.organization_id <> p_organization_id then
    raise exception 'Ledger entry not found';
  end if;
  if v_orig.type = 'REVERSAL' then
    raise exception 'A reversal cannot itself be reversed';
  end if;
  if v_orig.debit_usd is null or v_orig.credit_usd is null then
    raise exception 'NOT_CONVERTED: This entry predates the dollar ledger and has no dollar value yet';
  end if;

  if exists (
    select 1 from public.ledger_entries
    where type = 'REVERSAL'
      and reference_type = 'LEDGER_ENTRY'
      and reference_id = p_ledger_id::text
  ) then
    raise exception 'This transaction has already been reversed';
  end if;

  v_amount := greatest(v_orig.debit_bdt, v_orig.credit_bdt);
  v_amount_usd := greatest(v_orig.debit_usd, v_orig.credit_usd);

  -- Opposite effect: swap debit/credit, in taka and in dollars.
  insert into public.ledger_entries
    (client_id, type, reference_type, reference_id, usd_amount, usd_rate,
     bdt_amount, debit_bdt, credit_bdt, debit_usd, credit_usd, description, created_by, organization_id)
  values
    (v_orig.client_id, 'REVERSAL', 'LEDGER_ENTRY', p_ledger_id::text,
     v_orig.usd_amount, v_orig.usd_rate, v_amount,
     v_orig.credit_bdt, v_orig.debit_bdt, v_orig.credit_usd, v_orig.debit_usd,
     'Reversal of ' || v_orig.transaction_number || ': ' || p_reason, p_actor, v_orig.organization_id)
  returning id into v_new_id;

  insert into public.adjustments
    (client_id, type, amount_bdt, amount_usd, reference_type, reference_id, ledger_entry_id,
     reason, created_by, organization_id)
  values
    (v_orig.client_id, 'REVERSAL', v_amount, v_amount_usd, 'LEDGER_ENTRY', p_ledger_id::text,
     v_new_id, p_reason, p_actor, v_orig.organization_id);

  insert into public.audit_logs
    (actor_user_id, action, entity_type, entity_id, old_values, new_values, organization_id)
  values
    (p_actor, 'REVERSAL_CREATED', 'LEDGER_ENTRY', p_ledger_id::text,
     jsonb_build_object(
       'original_transaction', v_orig.transaction_number,
       'original_type', v_orig.type
     ),
     jsonb_build_object('reversal_ledger_id', v_new_id, 'amount_bdt', v_amount,
                        'amount_usd', v_amount_usd, 'reason', p_reason),
     v_orig.organization_id);

  return v_new_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Release with balance (000071), now crediting the exact unused dollars.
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

-- ---------------------------------------------------------------------------
-- The client's due in dollars. unconverted_rows > 0 means history hasn't been
-- through usd_cutover_apply() yet, so the figure isn't complete.
create or replace function public.client_financials_usd(p_client_id uuid)
returns table (
  total_debit_usd  numeric,
  total_credit_usd numeric,
  current_due_usd  numeric,
  unconverted_rows bigint
)
language sql
stable
security definer
set search_path = public
as $$
  select
    coalesce(sum(debit_usd), 0),
    coalesce(sum(credit_usd), 0),
    coalesce(sum(debit_usd), 0) - coalesce(sum(credit_usd), 0),
    count(*) filter (where debit_usd is null or credit_usd is null)
  from public.ledger_entries
  where client_id = p_client_id;
$$;

-- ---------------------------------------------------------------------------
-- Cutover: dollar values for one client's history (rows with no dollars yet),
-- oldest first. Nothing is written here.
--   * top-up (LIMIT_APPROVAL): its own dollars, usd_amount;
--   * ADJUSTMENT_DEBIT: taka ÷ the rate of the top-up just before it (else the
--     client's rate);
--   * PAYMENT / ADJUSTMENT_CREDIT: pays the oldest unpaid debits first, each
--     at its own taka-per-dollar; taka beyond everything owed waits as an
--     advance and pays the next debit; an advance never used converts at the
--     client's rate;
--   * REVERSAL in history isn't supported (none in production on
--     2026-12-17): raises UNSUPPORTED_HISTORY.
-- Rows are rounded to cents on the running total, so the client's dollar due
-- is the exact figure rounded once and no row is off by more than a cent.
create or replace function public.usd_cutover_compute(p_client_id uuid)
returns table (ledger_id uuid, debit_usd numeric, credit_usd numeric)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  e            record;
  v_client_rate numeric;
  v_last_rate  numeric;
  v_rate       numeric;
  lot_usd      numeric[] := '{}';
  lot_bdt      numeric[] := '{}';
  h            int := 1;      -- oldest unpaid lot
  n            int;
  adv_idx      int[] := '{}'; -- advance pieces: index of the credit row they came from
  adv_bdt      numeric[] := '{}';
  ah           int := 1;      -- oldest unused advance piece
  row_ids      uuid[] := '{}';
  row_net      numeric[] := '{}'; -- exact signed dollars: + debit, − credit
  i            int;
  v_left       numeric;
  v_take       numeric;
  v_frac       numeric;
  v_cum        numeric := 0;
  v_cum_r      numeric := 0;
  v_r          numeric;
  eps constant numeric := 0.0000001;
begin
  select nullif(usd_rate, 0) into v_client_rate from public.clients where id = p_client_id;

  for e in
    select l.id, l.type, l.usd_amount, l.usd_rate, l.debit_bdt, l.credit_bdt, l.transaction_number
      from public.ledger_entries l
      where l.client_id = p_client_id
        and (l.debit_usd is null or l.credit_usd is null)
      order by l.created_at, l.transaction_number
  loop
    row_ids := row_ids || e.id;
    i := array_length(row_ids, 1);

    if e.type in ('LIMIT_APPROVAL', 'ADJUSTMENT_DEBIT') then
      if e.type = 'LIMIT_APPROVAL' then
        if e.usd_amount is null then
          raise exception 'UNSUPPORTED_HISTORY: % has no dollar amount', e.transaction_number;
        end if;
        row_net := row_net || e.usd_amount;
        if e.usd_rate > 0 then v_last_rate := e.usd_rate; end if;
      else
        v_rate := coalesce(v_last_rate, v_client_rate);
        if v_rate is null then
          raise exception 'NO_RATE: no rate to convert % (client has no rate and no earlier top-up)', e.transaction_number;
        end if;
        row_net := row_net || (e.debit_bdt / v_rate);
      end if;
      lot_usd := lot_usd || row_net[i];
      lot_bdt := lot_bdt || e.debit_bdt;
      n := array_length(lot_usd, 1);

      -- An advance (taka paid beyond what was owed) pays this debit first.
      while ah <= coalesce(array_length(adv_idx, 1), 0) and lot_bdt[n] > eps loop
        v_take := least(adv_bdt[ah], lot_bdt[n]);
        v_frac := lot_usd[n] * v_take / lot_bdt[n];
        row_net[adv_idx[ah]] := row_net[adv_idx[ah]] - v_frac;
        lot_usd[n] := lot_usd[n] - v_frac;
        lot_bdt[n] := lot_bdt[n] - v_take;
        adv_bdt[ah] := adv_bdt[ah] - v_take;
        if adv_bdt[ah] <= eps then ah := ah + 1; end if;
      end loop;
      if lot_bdt[n] <= eps and h = n then h := n + 1; end if;

    elsif e.type in ('PAYMENT', 'ADJUSTMENT_CREDIT') then
      row_net := row_net || 0::numeric;
      v_left := e.credit_bdt;
      while v_left > eps and h <= coalesce(array_length(lot_usd, 1), 0) loop
        if v_left >= lot_bdt[h] - eps then
          row_net[i] := row_net[i] - lot_usd[h];
          v_left := v_left - lot_bdt[h];
          lot_usd[h] := 0;
          lot_bdt[h] := 0;
          h := h + 1;
        else
          v_frac := lot_usd[h] * v_left / lot_bdt[h];
          row_net[i] := row_net[i] - v_frac;
          lot_usd[h] := lot_usd[h] - v_frac;
          lot_bdt[h] := lot_bdt[h] - v_left;
          v_left := 0;
        end if;
      end loop;
      if v_left > eps then
        adv_idx := adv_idx || i;
        adv_bdt := adv_bdt || v_left;
      end if;

    else
      raise exception 'UNSUPPORTED_HISTORY: % is a %, which the cutover can''t convert', e.transaction_number, e.type;
    end if;
  end loop;

  -- An advance never used: the client holds credit, at its own rate.
  while ah <= coalesce(array_length(adv_idx, 1), 0) loop
    if adv_bdt[ah] > eps then
      v_rate := coalesce(v_client_rate, v_last_rate);
      if v_rate is null then
        raise exception 'NO_RATE: no rate to convert an advance payment for this client';
      end if;
      row_net[adv_idx[ah]] := row_net[adv_idx[ah]] - adv_bdt[ah] / v_rate;
    end if;
    ah := ah + 1;
  end loop;

  -- Round on the running total, oldest first.
  for i in 1 .. coalesce(array_length(row_ids, 1), 0) loop
    v_cum := v_cum + row_net[i];
    v_r := round(v_cum, 2) - v_cum_r;
    v_cum_r := v_cum_r + v_r;
    ledger_id := row_ids[i];
    debit_usd := greatest(v_r, 0);
    credit_usd := greatest(-v_r, 0);
    return next;
  end loop;
end;
$$;

-- Every client with history still to convert, with its due before and after.
-- status: OK, or why the cutover can't convert it.
create or replace function public.usd_cutover_preview()
returns table (
  client_id       uuid,
  client_code     text,
  client_name     text,
  organization_id uuid,
  due_bdt         numeric,
  due_usd         numeric,
  rows_to_fill    bigint,
  status          text
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  c record;
begin
  for c in
    select cl.id, cl.client_code, cl.name, cl.organization_id
      from public.clients cl
      where exists (
        select 1 from public.ledger_entries l
        where l.client_id = cl.id and (l.debit_usd is null or l.credit_usd is null)
      )
      order by cl.client_code
  loop
    client_id := c.id;
    client_code := c.client_code;
    client_name := c.name;
    organization_id := c.organization_id;
    select coalesce(sum(l.debit_bdt), 0) - coalesce(sum(l.credit_bdt), 0)
      into due_bdt from public.ledger_entries l where l.client_id = c.id;
    begin
      select
        coalesce(sum(x.debit_usd), 0) - coalesce(sum(x.credit_usd), 0)
          + coalesce((select sum(l.debit_usd) - sum(l.credit_usd) from public.ledger_entries l
                      where l.client_id = c.id and l.debit_usd is not null and l.credit_usd is not null), 0),
        count(*)
        into due_usd, rows_to_fill
        from public.usd_cutover_compute(c.id) x;
      status := 'OK';
    exception when others then
      due_usd := null;
      rows_to_fill := null;
      status := sqlerrm;
    end;
    return next;
  end loop;
end;
$$;

-- Fill dollars into history for exactly the clients in p_expected
-- ({"<client_id>": "<due_usd>", …} — the figures the owner signed off).
-- Refuses (CUTOVER_CHANGED) unless every client's computed dollar due equals
-- its expected figure to the cent; then writes the ledger rows' dollars, the
-- payments' rate + dollars and the adjustments' dollars, and one audit row
-- per client. Taka columns are never touched. Idempotent: a converted row is
-- never recomputed.
create or replace function public.usd_cutover_apply(p_expected jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_key      text;
  v_client   public.clients;
  v_due_usd  numeric;
  v_due_bdt  numeric;
  v_rows     bigint;
  v_bad      text := '';
  v_done     jsonb := '[]'::jsonb;
begin
  if p_expected is null or jsonb_typeof(p_expected) <> 'object' or p_expected = '{}'::jsonb then
    raise exception 'CUTOVER_EMPTY: pass the signed-off dollar due per client';
  end if;

  -- No ledger row may be added while history is being converted.
  lock table public.ledger_entries in share row exclusive mode;

  for v_key in select jsonb_object_keys(p_expected) order by 1 loop
    select * into v_client from public.clients where id = v_key::uuid;
    if not found then
      v_bad := v_bad || format(' %s: no such client;', v_key);
      continue;
    end if;
    select coalesce(sum(x.debit_usd), 0) - coalesce(sum(x.credit_usd), 0), count(*)
      into v_due_usd, v_rows
      from public.usd_cutover_compute(v_client.id) x;
    v_due_usd := v_due_usd + coalesce((
      select sum(l.debit_usd) - sum(l.credit_usd) from public.ledger_entries l
      where l.client_id = v_client.id and l.debit_usd is not null and l.credit_usd is not null), 0);
    if v_rows = 0 then
      v_bad := v_bad || format(' %s: nothing to convert;', v_client.client_code);
    elsif v_due_usd <> round((p_expected ->> v_key)::numeric, 2) then
      v_bad := v_bad || format(' %s: due is now $%s, not $%s;', v_client.client_code,
                               v_due_usd, p_expected ->> v_key);
    end if;
  end loop;
  if v_bad <> '' then
    raise exception 'CUTOVER_CHANGED:%', v_bad;
  end if;

  for v_key in select jsonb_object_keys(p_expected) order by 1 loop
    select * into v_client from public.clients where id = v_key::uuid;
    select coalesce(sum(debit_bdt), 0) - coalesce(sum(credit_bdt), 0)
      into v_due_bdt from public.ledger_entries where client_id = v_client.id;

    create temporary table if not exists _usd_cutover (ledger_id uuid primary key, debit_usd numeric, credit_usd numeric)
      on commit drop;
    truncate _usd_cutover;
    insert into _usd_cutover select * from public.usd_cutover_compute(v_client.id);
    get diagnostics v_rows = row_count;

    update public.ledger_entries l
      set debit_usd = x.debit_usd, credit_usd = x.credit_usd
      from _usd_cutover x
      where l.id = x.ledger_id and (l.debit_usd is null or l.credit_usd is null);

    update public.payments p
      set amount_usd = x.credit_usd,
          usd_rate = case when x.credit_usd > 0 then round(l.credit_bdt / x.credit_usd, 4) end
      from _usd_cutover x
      join public.ledger_entries l on l.id = x.ledger_id
      where l.type = 'PAYMENT' and l.reference_type = 'PAYMENT'
        and p.id::text = l.reference_id and p.amount_usd is null;

    update public.adjustments a
      set amount_usd = greatest(x.debit_usd, x.credit_usd),
          usd_rate = case when greatest(x.debit_usd, x.credit_usd) > 0
                          then round(a.amount_bdt / greatest(x.debit_usd, x.credit_usd), 4) end
      from _usd_cutover x
      where a.ledger_entry_id = x.ledger_id and a.amount_usd is null;

    insert into public.audit_logs
      (actor_user_id, action, entity_type, entity_id, new_values, organization_id)
    values
      (null, 'LEDGER_USD_CUTOVER', 'CLIENT', v_client.id::text,
       jsonb_build_object('client_code', v_client.client_code, 'due_bdt', v_due_bdt,
                          'due_usd', round((p_expected ->> v_key)::numeric, 2), 'rows', v_rows),
       v_client.organization_id);

    v_done := v_done || jsonb_build_object('client_id', v_client.id, 'client_code', v_client.client_code,
                                           'due_bdt', v_due_bdt, 'due_usd', round((p_expected ->> v_key)::numeric, 2),
                                           'rows', v_rows);
  end loop;

  return v_done;
end;
$$;

-- ---------------------------------------------------------------------------
-- Service role only (000050–52 rule). Re-issued for the functions re-created
-- above too: a dropped-and-created function starts with default grants.
do $$
declare
  f text;
begin
  foreach f in array array[
    'public.client_fallback_usd_rate(uuid)',
    'public.approve_limit_request(uuid, numeric, numeric, uuid, uuid, text)',
    'public.approve_payment(uuid, uuid, uuid, numeric, numeric)',
    'public.create_adjustment(uuid, text, numeric, text, text, uuid, uuid, numeric, numeric)',
    'public.reverse_financial_transaction(uuid, text, uuid, uuid)',
    'public.release_ad_account_with_balance(uuid, uuid, uuid, text, text, numeric, numeric, numeric)',
    'public.client_financials_usd(uuid)',
    'public.usd_cutover_compute(uuid)',
    'public.usd_cutover_preview()',
    'public.usd_cutover_apply(jsonb)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;
