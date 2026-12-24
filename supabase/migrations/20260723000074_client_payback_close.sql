-- Pay back and Close client (owner, 2026-12-22).
--
-- record_client_payback: the agency hands money back to a client that holds a
--   credit balance (its dollar due is below zero). Recorded in dollars — the
--   client's ledger is in dollars since 000072 — with the taka actually paid
--   and the rate. Never more than the credit: a payback can bring the balance
--   to zero, not past it.
--
-- close_client: a client stops. In ONE transaction —
--   1. every active ad account is released; an unused balance (from a fresh
--      Meta read the server passes in) is credited back through
--      release_ad_account_with_balance (000071/000072);
--   2. spend past an account's billed limit is charged (if the admin says so)
--      as an adjustment, and the account's limit is raised to match, so the
--      next holder doesn't inherit spend nobody paid for;
--   3. optionally the payback is recorded (record_client_payback);
--   4. optionally the client is marked INACTIVE.
--   Anything refused rolls the whole close back. Meta spend caps are pushed by
--   the server afterwards (a Meta failure never rolls back money).
--
-- Both are service_role only (000050–52 rule); the server fn authorizes first.

-- ---------------------------------------------------------------------------
-- Pay back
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
begin
  -- One payback at a time per client: the credit check below must see the
  -- previous one.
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

  select * into v_fin from public.client_financials_usd(p_client_id);
  if v_fin.unconverted_rows > 0 then
    raise exception 'NOT_CONVERTED: This client''s ledger isn''t fully in dollars yet';
  end if;
  v_credit := -v_fin.current_due_usd;
  if v_credit <= 0 then
    raise exception 'NO_CREDIT: % doesn''t hold a credit balance, so there''s nothing to pay back',
      v_client.name;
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

  insert into public.ledger_entries
    (client_id, type, reference_type, usd_amount, usd_rate, bdt_amount, debit_bdt, credit_bdt,
     debit_usd, credit_usd, description, created_by, organization_id)
  values
    (p_client_id, 'PAYBACK', 'PAYBACK', v_usd, v_rate, v_bdt, v_bdt, 0,
     v_usd, 0, v_desc, p_actor, p_organization_id)
  returning * into v_ledger;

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
    'due_usd_after', v_fin.current_due_usd + v_usd
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Close client
-- ---------------------------------------------------------------------------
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

  select * into v_fin from public.client_financials_usd(p_client_id);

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

-- ---------------------------------------------------------------------------
-- Service role only.
do $$
declare
  f text;
begin
  foreach f in array array[
    'public.record_client_payback(uuid, uuid, uuid, numeric, numeric, text, text, text)',
    'public.close_client(uuid, uuid, uuid, jsonb, boolean, jsonb, boolean, text)'
  ] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end;
$$;
