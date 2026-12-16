-- Release an ad account and decide what happens to its unused balance.
--
-- Found on 2026-12-16 (owner, DF IT Solutions CL-0003): releasing an account
-- closed the assignment and nothing else. Whatever the client had paid for
-- and not spent stayed on the account silently — neither credited back nor
-- moved — and the next holder of the account could spend it unbilled.
--
-- The release dialog now shows the unused balance (min(limit, Meta cap) −
-- Meta spent, read live) and asks for a choice:
--   REFUND — credit it back to the client: a REDUCE_DUE adjustment (BDT at
--            the account's effective USD rate) and the account's limit lowered
--            by the same amount, so the headroom can't be spent again. The
--            server pushes the lower limit to Meta after this commits.
--   KEEP   — leave it on the account (recorded, nothing changes).
--   NONE   — nothing unused, or Meta couldn't be read.
-- (Moving it to another of the client's accounts is the existing Move credit
-- flow, done before releasing.)
--
-- One locked step, so the credit, the limit change and the release can't
-- half-happen. The adjustment goes through create_adjustment() itself (same
-- ledger + adjustment rows as a manual one, client-org check included).
--
-- Additive only: release_ad_account() is unchanged and still used by the old
-- code until the new code is deployed.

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
      p_organization_id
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

revoke all on function public.release_ad_account_with_balance(uuid, uuid, uuid, text, text, numeric, numeric, numeric)
  from public, anon, authenticated;
grant execute on function public.release_ad_account_with_balance(uuid, uuid, uuid, text, text, numeric, numeric, numeric)
  to service_role;
