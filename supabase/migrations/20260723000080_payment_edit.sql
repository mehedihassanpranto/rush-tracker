-- Edit any payment — pending, approved, rejected or cancelled (owner, 2026-12-26).
--
-- Owner's decisions:
--   * An APPROVED payment's amount / USD rate edit CORRECTS THE LEDGER: the
--     original PAYMENT entry is reversed (reverse_financial_transaction, so the
--     reversal keeps its ad account and shows in Adjustments) and a corrected
--     PAYMENT entry is posted. Nothing already on the ledger is changed or
--     deleted; the history shows what changed, when, by whom and why.
--   * Approved, rejected and cancelled payments can be edited by the agency's
--     Super Admin only, with a reason. Pending ones by anyone who can approve
--     payments (checked by the server fn); the rate is still chosen at approval.
--
-- Editable: amount (৳), USD rate (approved only), Send to, reference, note.
-- Status, client and ad account don't change here.

create or replace function public.edit_payment(
  p_payment_id            uuid,
  p_organization_id       uuid,
  p_actor                 uuid,
  p_amount_bdt            numeric,  -- null = unchanged
  p_usd_rate              numeric,  -- null = unchanged (approved only)
  p_payment_method        text,     -- null = unchanged
  p_transaction_reference text,     -- null = unchanged, '' = clear
  p_admin_note            text,     -- null = unchanged, '' = clear
  p_reason                text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_pay       public.payments;
  v_req       public.payment_requests;
  v_reason    text := nullif(trim(coalesce(p_reason, '')), '');
  v_amount    numeric(18, 2);
  v_rate      numeric(12, 4);
  v_usd       numeric(18, 2);
  v_method    text;
  v_ref       text;
  v_note      text;
  v_money     boolean := false;
  v_entry     uuid;
  v_reversal  uuid;
  v_ledger    uuid;
  v_total     numeric(18, 2);
  v_old       jsonb := '{}'::jsonb;
  v_new       jsonb := '{}'::jsonb;
begin
  select * into v_pay from public.payments where id = p_payment_id for update;
  -- IS DISTINCT FROM: a NULL organization must never pass (000036).
  if not found or v_pay.organization_id is distinct from p_organization_id then
    raise exception 'Payment not found';
  end if;

  if v_pay.status <> 'PENDING' then
    if not public.is_org_owner(p_actor, p_organization_id) then
      raise exception 'OWNER_ONLY: Only the agency owner can edit a payment that is already %',
        lower(v_pay.status::text);
    end if;
    if v_reason is null then
      raise exception 'REASON_REQUIRED: Give a reason for the change';
    end if;
  end if;

  if p_amount_bdt is not null and p_amount_bdt <= 0 then
    raise exception 'INVALID_AMOUNT: The amount must be greater than zero';
  end if;
  if p_usd_rate is not null then
    if v_pay.status <> 'APPROVED' then
      raise exception 'RATE_AT_APPROVAL: The USD rate is set when the payment is approved';
    end if;
    if p_usd_rate <= 0 then
      raise exception 'NO_RATE: The USD rate must be greater than zero';
    end if;
  end if;

  v_amount := coalesce(round(p_amount_bdt, 2), v_pay.amount_bdt);
  v_rate   := coalesce(p_usd_rate, v_pay.usd_rate);
  v_method := coalesce(nullif(trim(coalesce(p_payment_method, '')), ''), v_pay.payment_method);
  v_ref    := case when p_transaction_reference is null then v_pay.transaction_reference
                   else nullif(trim(p_transaction_reference), '') end;
  v_note   := case when p_admin_note is null then v_pay.admin_note
                   else nullif(trim(p_admin_note), '') end;

  if v_amount is distinct from v_pay.amount_bdt then
    v_old := v_old || jsonb_build_object('amount_bdt', v_pay.amount_bdt);
    v_new := v_new || jsonb_build_object('amount_bdt', v_amount);
  end if;
  if v_pay.status = 'APPROVED' and v_rate is distinct from v_pay.usd_rate then
    v_old := v_old || jsonb_build_object('usd_rate', v_pay.usd_rate);
    v_new := v_new || jsonb_build_object('usd_rate', v_rate);
  end if;
  if v_method is distinct from v_pay.payment_method then
    v_old := v_old || jsonb_build_object('payment_method', v_pay.payment_method);
    v_new := v_new || jsonb_build_object('payment_method', v_method);
  end if;
  if v_ref is distinct from v_pay.transaction_reference then
    v_old := v_old || jsonb_build_object('transaction_reference', v_pay.transaction_reference);
    v_new := v_new || jsonb_build_object('transaction_reference', v_ref);
  end if;
  if v_note is distinct from v_pay.admin_note then
    v_old := v_old || jsonb_build_object('admin_note', v_pay.admin_note);
    v_new := v_new || jsonb_build_object('admin_note', v_note);
  end if;
  if v_new = '{}'::jsonb then
    raise exception 'NO_CHANGE: Nothing was changed';
  end if;

  v_money := v_pay.status = 'APPROVED' and (v_new ? 'amount_bdt' or v_new ? 'usd_rate');

  if v_money then
    v_usd := round(v_amount / v_rate, 2);

    -- The payment's live ledger credit: its PAYMENT entry not yet reversed
    -- (an earlier correction reversed the one before it).
    select l.id into v_entry
      from public.ledger_entries l
      where l.organization_id = p_organization_id
        and l.client_id = v_pay.client_id
        and l.type = 'PAYMENT' and l.reference_type = 'PAYMENT'
        and l.reference_id = p_payment_id::text
        and not exists (
          select 1 from public.ledger_entries r
          where r.reverses_entry_id = l.id
             or (r.type = 'REVERSAL' and r.reference_type = 'LEDGER_ENTRY' and r.reference_id = l.id::text))
      order by l.created_at desc
      limit 1;
    if v_entry is null then
      raise exception 'NO_LEDGER: This payment has no ledger credit to correct';
    end if;

    v_reversal := public.reverse_financial_transaction(
      v_entry, 'Payment ' || v_pay.payment_number || ' corrected: ' || v_reason, p_actor, p_organization_id);

    insert into public.ledger_entries
      (client_id, type, reference_type, reference_id, usd_amount, usd_rate,
       bdt_amount, debit_bdt, credit_bdt, debit_usd, credit_usd, description, created_by, organization_id)
    values
      (v_pay.client_id, 'PAYMENT', 'PAYMENT', p_payment_id::text, v_usd, v_rate,
       v_amount, 0, v_amount, 0, v_usd,
       'Payment ' || v_pay.payment_number || ' (corrected)', p_actor, v_pay.organization_id)
    returning id into v_ledger;

    update public.payments
      set amount_bdt = v_amount, usd_rate = v_rate, amount_usd = v_usd
      where id = p_payment_id;
    v_old := v_old || jsonb_build_object('amount_usd', v_pay.amount_usd);
    v_new := v_new || jsonb_build_object('amount_usd', v_usd);
  elsif v_new ? 'amount_bdt' then
    update public.payments set amount_bdt = v_amount where id = p_payment_id;
  end if;

  update public.payments
    set payment_method = v_method, transaction_reference = v_ref, admin_note = v_note
    where id = p_payment_id;

  -- A corrected amount can change its payment request's status (spec §47).
  if v_money and v_pay.payment_request_id is not null then
    select * into v_req from public.payment_requests
      where id = v_pay.payment_request_id for update;
    if found then
      select coalesce(sum(amount_bdt), 0) into v_total
        from public.payments
        where payment_request_id = v_req.id and status = 'APPROVED';
      update public.payment_requests
        set status = case when v_total >= v_req.requested_amount_bdt then 'PAID' else 'PARTIALLY_PAID' end
        where id = v_req.id;
    end if;
  end if;

  -- Consumption billing: a bigger payment's extra money pays the oldest due.
  if v_money and public.org_consumption_live(p_organization_id) then
    perform public.auto_allocate_client(v_pay.client_id, p_actor);
  end if;

  insert into public.audit_logs
    (actor_user_id, action, entity_type, entity_id, old_values, new_values, organization_id)
  values
    (p_actor, 'PAYMENT_EDITED', 'PAYMENT', p_payment_id::text, v_old,
     v_new || jsonb_build_object('status', v_pay.status, 'reason', v_reason,
                                 'reversal_ledger_id', v_reversal, 'ledger_id', v_ledger),
     p_organization_id);

  return jsonb_build_object(
    'status', v_pay.status,
    'money_changed', v_money,
    'old', v_old,
    'new', v_new,
    'reversal_ledger_id', v_reversal,
    'ledger_id', v_ledger);
end;
$$;

-- Service role only (000050–52): the server fn authorises and scopes first.
revoke all on function public.edit_payment(uuid, uuid, uuid, numeric, numeric, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.edit_payment(uuid, uuid, uuid, numeric, numeric, text, text, text, text)
  to service_role;
