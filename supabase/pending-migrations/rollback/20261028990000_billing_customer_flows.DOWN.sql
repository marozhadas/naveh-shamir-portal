-- ROLLBACK of 20261028000000_billing_customer_flows.sql ONLY (it leaves 20261026... and 20261027... in place; their own rollback is 20261027990000_...DOWN.sql).
-- *** NOT APPLIED. Kept outside the migrations folder on purpose, so it can never be applied by accident. ***
--
-- Puts claim_charge_attempt() and apply_charge_outcome() back to the versions of the two earlier migrations (byte for byte) and removes the
-- confirmations, the notices outbox, their functions and the card_updated_at column. DATA LOSS by design: pending/sent customer notices, stored
-- confirmations and the card replacement timestamps disappear. Take a backup first if anything has been recorded:
--   select * from billing_notices; select * from billing_customer_confirmations; select id, card_updated_at from billing_payment_methods;
-- Tested against a fresh local database (scripts/billing-db-test, "the rollback").

create or replace function public.claim_charge_attempt(
  p_subscription_id uuid,
  p_run_id uuid,
  p_environment text,
  p_cycle_index integer,
  p_kind text,
  p_amount_agorot integer,
  p_due_at timestamptz,
  p_period_start timestamptz,
  p_period_end timestamptz,
  p_mode text default 'capture',
  p_after_customer_confirmation boolean default false
) returns table (attempt_id uuid, refused_reason text)
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_settings public.billing_settings;
  v_sub public.business_subscriptions;
  v_pilot boolean;
  v_reg_status text;
  v_paid integer;
  v_attempt_no integer;
  v_run_claims integer;
  v_new uuid;
begin
  if p_environment is null or p_environment not in ('test', 'production') then raise exception 'invalid environment' using errcode = '22023'; end if;
  if p_kind is null or p_kind not in ('charge', 'renewal') then raise exception 'invalid kind' using errcode = '22023'; end if;
  if p_mode is null or p_mode not in ('capture', 'authorise-only') then raise exception 'invalid mode' using errcode = '22023'; end if;
  if p_cycle_index is null or p_cycle_index < 0 then raise exception 'invalid cycle' using errcode = '22023'; end if;

  select * into v_settings from public.billing_settings limit 1;
  if not found or not v_settings.automatic_billing_enabled then
    return query select null::uuid, 'billing-disabled'::text;
    return;
  end if;
  if p_environment = 'production' and not v_settings.customer_failure_notices_ready then
    raise exception 'production billing requires customer_failure_notices_ready' using errcode = 'check_violation';
  end if;

  -- one run cannot exceed its cap, even when the same run calls this function from several connections
  perform pg_advisory_xact_lock(hashtextextended(p_run_id::text, 0));
  select count(*) into v_run_claims from public.billing_charge_attempts where run_id = p_run_id;
  if v_run_claims >= v_settings.max_charges_per_run then
    return query select null::uuid, 'run-cap-reached'::text;
    return;
  end if;

  select * into v_sub from public.business_subscriptions where id = p_subscription_id for update skip locked;
  if not found then
    return query select null::uuid, case when exists (select 1 from public.business_subscriptions where id = p_subscription_id) then 'locked' else 'not-found' end;
    return;
  end if;

  if v_sub.payment_provider is distinct from 'sumit' then return query select null::uuid, 'not-sumit'::text; return; end if;

  select r.billing_test_enabled, r.status into v_pilot, v_reg_status from public.business_registrations r where r.id = v_sub.business_registration_id;
  if v_reg_status is distinct from 'approved' then return query select null::uuid, 'business-not-approved'::text; return; end if;
  if v_settings.pilot_only and not coalesce(v_pilot, false) then return query select null::uuid, 'not-in-pilot'::text; return; end if;

  if v_sub.status in ('canceled', 'expired', 'paused') then return query select null::uuid, 'subscription-ended'::text; return; end if;
  if v_sub.cancel_at_period_end then return query select null::uuid, 'cancel-scheduled'::text; return; end if;

  if not exists (select 1 from public.billing_payment_methods m where m.business_registration_id = v_sub.business_registration_id and m.provider = 'sumit' and m.provider_customer_id ~ '^[0-9]{1,15}$') then
    return query select null::uuid, 'no-card'::text;
    return;
  end if;

  if exists (select 1 from public.billing_charge_attempts a where a.subscription_id = v_sub.id and a.status in ('claimed', 'uncertain')) then
    return query select null::uuid, 'open-attempt'::text;
    return;
  end if;

  select count(*) into v_paid from public.billing_charge_attempts a where a.subscription_id = v_sub.id and a.status = 'succeeded' and a.mode = 'capture';
  if p_cycle_index <> v_paid then return query select null::uuid, 'cycle-mismatch'::text; return; end if;
  if (v_sub.status = 'trialing' and p_cycle_index <> 0) or (v_sub.status = 'active' and p_cycle_index = 0) then
    return query select null::uuid, 'status-cycle-mismatch'::text;
    return;
  end if;

  if v_sub.status in ('grace-period', 'past-due') and not p_after_customer_confirmation then
    return query select null::uuid, 'needs-customer-confirmation'::text;
    return;
  end if;
  if p_period_end <= p_period_start or p_due_at <> p_period_start then return query select null::uuid, 'invalid-period'::text; return; end if;
  if v_sub.status not in ('grace-period', 'past-due') and p_due_at > now() then return query select null::uuid, 'not-due'::text; return; end if;

  -- the price: exactly the subscription's own snapshot, and the launch price only for periods that START before its year ends
  if v_sub.price_amount_ils is null or p_amount_agorot <> v_sub.price_amount_ils * 100 then return query select null::uuid, 'price-mismatch'::text; return; end if;
  if v_sub.is_launch_price is true then
    if v_sub.launch_price_ends_at is null then return query select null::uuid, 'launch-end-missing'::text; return; end if;
    if p_period_start >= v_sub.launch_price_ends_at then return query select null::uuid, 'price-hold'::text; return; end if;
  end if;
  if p_amount_agorot > v_settings.max_amount_agorot then return query select null::uuid, 'amount-above-cap'::text; return; end if;

  select coalesce(max(a.attempt_no), 0) + 1 into v_attempt_no from public.billing_charge_attempts a where a.subscription_id = v_sub.id and a.cycle_key = 'cycle-' || p_cycle_index::text;

  begin
    insert into public.billing_charge_attempts (
      subscription_id, business_registration_id, environment, run_id, cycle_index, cycle_key, attempt_no, kind, mode,
      amount_agorot, due_at, period_start, period_end, after_customer_confirmation
    ) values (
      v_sub.id, v_sub.business_registration_id, p_environment, p_run_id, p_cycle_index, 'cycle-' || p_cycle_index::text, v_attempt_no, p_kind, p_mode,
      p_amount_agorot, p_due_at, p_period_start, p_period_end, p_after_customer_confirmation
    ) returning id into v_new;
  exception when unique_violation then
    return query select null::uuid, 'open-attempt'::text;
    return;
  end;

  return query select v_new, null::text;
end;
$function$;

create or replace function public.apply_charge_outcome(
  p_attempt_id uuid,
  p_outcome text,
  p_provider_payment_id text default null,
  p_provider_document_id text default null,
  p_provider_document_number text default null,
  p_provider_status text default null,
  p_error text default null,
  p_patch jsonb default '{}'::jsonb,
  p_transaction jsonb default null,
  p_business_event text default null,
  p_activate_plan boolean default false,
  p_attention text default null,
  p_resolved_by uuid default null,
  p_resolution_note text default null,
  p_manual_evidence boolean default false
) returns public.billing_charge_attempts
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_attempt public.billing_charge_attempts;
  v_sub public.business_subscriptions;
  v_final text;
  v_key text;
  v_name text;
  v_kind text;
  v_evidence text;
begin
  if p_outcome is null or p_outcome not in ('succeeded', 'rejected', 'uncertain', 'authorised') then raise exception 'invalid outcome' using errcode = '22023'; end if;
  v_final := case p_outcome when 'succeeded' then 'succeeded' when 'rejected' then 'failed' when 'uncertain' then 'uncertain' else 'authorised' end;

  select * into v_attempt from public.billing_charge_attempts where id = p_attempt_id for update;
  if not found then raise exception 'attempt not found' using errcode = 'no_data_found'; end if;

  -- the same result again: nothing changes
  if v_attempt.status = v_final and (v_final <> 'succeeded' or v_attempt.provider_payment_id is not distinct from p_provider_payment_id) then
    return v_attempt;
  end if;
  if not (v_attempt.status = 'claimed' or (v_attempt.status = 'uncertain' and v_final = 'succeeded')) then
    raise exception 'invalid transition from % to %', v_attempt.status, v_final using errcode = 'check_violation';
  end if;

  if v_attempt.mode = 'authorise-only' then
    if v_final = 'succeeded' then raise exception 'an authorise-only attempt can never be recorded as paid' using errcode = 'check_violation'; end if;
  elsif v_final = 'authorised' then
    raise exception 'a capture attempt can never be recorded as authorised' using errcode = 'check_violation';
  end if;
  if v_final = 'succeeded' and (p_provider_payment_id is null or btrim(p_provider_payment_id) = '') then raise exception 'a paid result needs the provider payment id' using errcode = '22023'; end if;

  -- resolving an UNCERTAIN attempt as paid: a documented person and proof
  if v_attempt.status = 'uncertain' then
    if p_resolved_by is null or char_length(btrim(coalesce(p_resolution_note, ''))) < 10 then
      raise exception 'resolving an uncertain attempt needs who resolved it and a note of at least 10 characters' using errcode = '22023';
    end if;
    if v_attempt.reconciliation_result = 'payment-found' and v_attempt.reconciliation_payment_id is not distinct from p_provider_payment_id then
      v_evidence := 'reconciliation';
    elsif p_manual_evidence then
      if char_length(btrim(p_resolution_note)) < 30 or position(p_provider_payment_id in p_resolution_note) = 0 then
        raise exception 'manual proof needs a note of at least 30 characters that names the provider payment id' using errcode = '22023';
      end if;
      v_evidence := 'manual';
    else
      raise exception 'proof is required: reconcile the attempt first (the payment must be found in the provider), or state that you verified it in SUMIT and name the payment in the note' using errcode = 'check_violation';
    end if;
  end if;

  -- the attempt
  update public.billing_charge_attempts
     set status = v_final,
         finished_at = coalesce(finished_at, now()),
         provider_payment_id = coalesce(p_provider_payment_id, provider_payment_id),
         provider_document_id = coalesce(p_provider_document_id, provider_document_id),
         provider_status = left(coalesce(p_provider_status, provider_status), 120),
         error = left(coalesce(p_error, error), 300),
         resolved_by = coalesce(p_resolved_by, resolved_by),
         resolution_note = coalesce(left(btrim(p_resolution_note), 500), resolution_note),
         resolution_evidence = coalesce(v_evidence, resolution_evidence)
   where id = p_attempt_id
   returning * into v_attempt;

  -- a dry run stops here: the attempt row is all that changes
  if v_attempt.mode = 'authorise-only' then return v_attempt; end if;

  select * into v_sub from public.business_subscriptions where id = v_attempt.subscription_id for update;
  if not found then raise exception 'subscription not found' using errcode = 'no_data_found'; end if;

  if v_final in ('succeeded', 'failed') then
    -- the subscription: whitelisted columns only
    for v_key in select jsonb_object_keys(coalesce(p_patch, '{}'::jsonb)) loop
      if v_key not in ('status', 'payment_failed_at', 'grace_period_ends_at', 'payment_failure_reason', 'last_payment_succeeded_at', 'last_payment_failed_at', 'provider_last_transaction_id', 'current_period_started_at', 'current_period_ends_at', 'next_billing_at') then
        raise exception 'column % may not be written by an outcome', v_key using errcode = '22023';
      end if;
    end loop;
    if p_patch ? 'status' and (p_patch->>'status') not in ('active', 'grace-period') then raise exception 'an outcome can only make a subscription active or grace-period' using errcode = '22023'; end if;
    update public.business_subscriptions s set
      status = case when p_patch ? 'status' then p_patch->>'status' else s.status end,
      payment_failed_at = case when p_patch ? 'payment_failed_at' then (p_patch->>'payment_failed_at')::timestamptz else s.payment_failed_at end,
      grace_period_ends_at = case when p_patch ? 'grace_period_ends_at' then (p_patch->>'grace_period_ends_at')::timestamptz else s.grace_period_ends_at end,
      payment_failure_reason = case when p_patch ? 'payment_failure_reason' then p_patch->>'payment_failure_reason' else s.payment_failure_reason end,
      last_payment_succeeded_at = case when p_patch ? 'last_payment_succeeded_at' then (p_patch->>'last_payment_succeeded_at')::timestamptz else s.last_payment_succeeded_at end,
      last_payment_failed_at = case when p_patch ? 'last_payment_failed_at' then (p_patch->>'last_payment_failed_at')::timestamptz else s.last_payment_failed_at end,
      provider_last_transaction_id = case when p_patch ? 'provider_last_transaction_id' then p_patch->>'provider_last_transaction_id' else s.provider_last_transaction_id end,
      current_period_started_at = case when p_patch ? 'current_period_started_at' then (p_patch->>'current_period_started_at')::timestamptz else s.current_period_started_at end,
      current_period_ends_at = case when p_patch ? 'current_period_ends_at' then (p_patch->>'current_period_ends_at')::timestamptz else s.current_period_ends_at end,
      next_billing_at = case when p_patch ? 'next_billing_at' then (p_patch->>'next_billing_at')::timestamptz else s.next_billing_at end
    where s.id = v_sub.id;

    -- the transaction (the revenue row): the amount is the one that was asked
    if p_transaction is not null then
      v_kind := p_transaction->>'kind';
      if v_final = 'succeeded' and v_kind not in ('charge', 'renewal') then raise exception 'a paid outcome records a charge or a renewal' using errcode = '22023'; end if;
      if v_final = 'failed' and v_kind <> 'failed' then raise exception 'a failed outcome records a failed row' using errcode = '22023'; end if;
      if (p_transaction->>'amountAgorot')::integer is distinct from v_attempt.amount_agorot then raise exception 'the transaction amount is not the amount that was asked' using errcode = 'check_violation'; end if;
      select r.business_name into v_name from public.business_registrations r where r.id = v_sub.business_registration_id;
      insert into public.billing_transactions (
        provider, provider_transaction_id, provider_payment_id, business_registration_id, business_name, subscription_id, kind, status,
        amount_agorot, currency, plan_id, billing_interval, offer_code, occurred_at, failure_reason, provider_status, attempt_id,
        provider_document_id, provider_document_number
      ) values (
        'sumit', p_transaction->>'providerTransactionId', case when v_final = 'succeeded' then p_provider_payment_id else null end,
        v_sub.business_registration_id, v_name, v_sub.id, v_kind, p_transaction->>'status',
        v_attempt.amount_agorot, 'ILS', v_sub.plan_id, v_sub.billing_interval, v_sub.offer_code, (p_transaction->>'occurredAt')::timestamptz,
        left(p_transaction->>'failureReason', 160), left(p_provider_status, 120), v_attempt.id,
        p_provider_document_id, p_provider_document_number
      ) on conflict do nothing;
    end if;

    if p_business_event is not null then
      if p_business_event not in ('subscription_activated', 'payment_recovered', 'payment_failed') then raise exception 'event % is not allowed here', p_business_event using errcode = '22023'; end if;
      insert into public.business_events_log (business_registration_id, event_type, actor_id, metadata)
      values (v_sub.business_registration_id, p_business_event, null, jsonb_build_object('provider', 'sumit', 'attemptId', v_attempt.id, 'cycle', v_attempt.cycle_key, 'amountAgorot', v_attempt.amount_agorot));
    end if;

    if v_final = 'succeeded' and p_activate_plan and v_sub.plan_id in ('plus', 'premium') then
      update public.business_registrations set active_plan_id = v_sub.plan_id where id = v_sub.business_registration_id;
    end if;
  end if;

  if p_attention is not null then
    if p_attention not in ('failed-unverified', 'uncertain-needs-reconciliation', 'charged-after-cancel') then raise exception 'attention % is not allowed here', p_attention using errcode = '22023'; end if;
    insert into public.billing_events (provider, provider_event_id, event_type, business_registration_id, subscription_id, status, error, summary)
    values ('sumit', 'attempt:' || v_attempt.id::text || ':' || p_attention, p_attention, v_sub.business_registration_id, v_sub.id, 'failed',
            left(coalesce(p_error, p_attention), 300),
            jsonb_build_object('attemptId', v_attempt.id, 'cycle', v_attempt.cycle_key, 'amountAgorot', v_attempt.amount_agorot, 'attention', p_attention))
    on conflict (provider, provider_event_id) do nothing;
  end if;

  return v_attempt;
end;
$function$;

drop function if exists public.resolve_notice(uuid, text, uuid, text);
drop function if exists public.finish_notice(uuid, text, text);
drop function if exists public.claim_pending_notices(integer, interval);
drop function if exists public.enqueue_due_notices();
drop function if exists public.cancel_sumit_subscription(uuid, uuid, text, jsonb);
drop function if exists public.record_customer_confirmation(uuid, uuid, integer);
drop function if exists public.get_resume_context(uuid, uuid);
drop function if exists public.replace_payment_method(uuid, uuid, text, text, text);

drop table if exists public.billing_notices;
drop table if exists public.billing_customer_confirmations;
alter table public.billing_payment_methods drop column if exists card_updated_at;
