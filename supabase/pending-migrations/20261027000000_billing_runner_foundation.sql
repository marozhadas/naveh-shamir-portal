-- SUMIT Stage 2C-3: what the charge runner needs on top of 20261026000000_billing_automation_foundation.sql.
-- *** NOT APPLIED - prepared and tested on an isolated local database only. It must be applied AFTER the 2C-2 file. ***
--
-- Additive, off by default, service_role only. It adds:
--   1. three settings that make two time rules EXPLICIT (and replaces the literal 3 days in expire_due_trials):
--        first_charge_window_days   how long after the end of a trial the charge runner has to START the first charge before the
--                                   hourly job expires the trial as it always did. It is NOT the grace period. (default 3)
--        uncertain_hold_days        how long an unresolved (claimed / uncertain) attempt keeps a TRIALING subscription from expiring;
--                                   after that the trial expires like any other, but the attempt STAYS open and visible. (default 7)
--        uncertain_escalation_hours when an uncertain attempt is marked "escalated" and raised as urgent. (default 72)
--      The 7-day GRACE PERIOD is unrelated to both: it starts only after a CONFIRMED failed charge (status grace-period, which this
--      job never touches) and is ended by expire_ended_grace_periods().
--   2. evidence columns on billing_charge_attempts, so that a crash at any moment leaves what a reconciliation needs:
--        request_sent_at (set BEFORE the request, once: an attempt's request can never be sent twice), correlation_ref and
--        provider_customer_id (what was sent), answered_at + the provider's payment id / document id / validity / amount (written
--        the moment SUMIT answers, before the outcome is applied), reconciliation_* (what a reconciliation found), escalated_at
--   3. a new attempt status "authorised" for dry runs, and constraints that make it IMPOSSIBLE for an authorise-only attempt to be
--      "succeeded", to own a billing_transactions row (no revenue), and for any dry run to exist in production
--   4. mark_request_sent / record_provider_answer / apply_charge_outcome (the whole outcome in ONE transaction) /
--      list_charge_candidates / list_open_attempts / record_attention_event / escalate_uncertain_attempts / record_reconciliation
--   5. expire_due_trials(): replaced again, with the explicit windows above
-- Nothing here charges anything or changes an existing row.

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. settings
-- ---------------------------------------------------------------------------------------------------------------------------------
alter table public.billing_settings
  add column first_charge_window_days integer not null default 3,
  add column uncertain_hold_days integer not null default 7,
  add column uncertain_escalation_hours integer not null default 72,
  add constraint billing_settings_first_charge_window_check check (first_charge_window_days between 1 and 14),
  add constraint billing_settings_uncertain_hold_check check (uncertain_hold_days between 1 and 30),
  add constraint billing_settings_uncertain_escalation_check check (uncertain_escalation_hours between 1 and 720);

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2./3. billing_charge_attempts
-- ---------------------------------------------------------------------------------------------------------------------------------
alter table public.billing_charge_attempts
  add column request_sent_at timestamptz,
  add column provider_customer_id text,
  add column correlation_ref text,
  add column answered_at timestamptz,
  add column provider_valid boolean,
  add column provider_amount_agorot integer,
  add column escalated_at timestamptz,
  add column reconciled_at timestamptz,
  add column reconciliation_result text,
  add column reconciliation_payment_id text,
  add column reconciliation_note text,
  add column resolution_evidence text;

alter table public.billing_charge_attempts drop constraint billing_charge_attempts_status_check;
alter table public.billing_charge_attempts
  add constraint billing_charge_attempts_status_check check (status in ('claimed', 'succeeded', 'failed', 'uncertain', 'abandoned', 'authorised')),
  -- a dry run can never be a paid attempt, and "authorised" belongs to dry runs only
  add constraint billing_charge_attempts_mode_status_check check ((status <> 'succeeded' or mode = 'capture') and (status <> 'authorised' or mode = 'authorise-only')),
  -- a dry run authorises real cards: not in production, whatever any code does
  add constraint billing_charge_attempts_production_capture_check check (environment <> 'production' or mode = 'capture'),
  add constraint billing_charge_attempts_reconciliation_check check (reconciliation_result is null or reconciliation_result in ('payment-found', 'payment-not-found', 'ambiguous', 'inconclusive')),
  add constraint billing_charge_attempts_answer_check check (answered_at is null or request_sent_at is not null),
  add constraint billing_charge_attempts_evidence_check check (resolution_evidence is null or resolution_evidence in ('reconciliation', 'manual'));

-- no billing_transactions row (revenue) may belong to a dry-run attempt
create function public.billing_transactions_no_dry_run() returns trigger
language plpgsql
set search_path to 'public'
as $function$
begin
  if new.attempt_id is not null and exists (select 1 from public.billing_charge_attempts a where a.id = new.attempt_id and a.mode = 'authorise-only') then
    raise exception 'an authorise-only attempt can never own a transaction (no revenue from a dry run)' using errcode = 'check_violation';
  end if;
  return new;
end;
$function$;
create trigger billing_transactions_no_dry_run before insert or update on public.billing_transactions for each row execute function public.billing_transactions_no_dry_run();

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4. the runner's functions
-- ---------------------------------------------------------------------------------------------------------------------------------

-- Called IMMEDIATELY BEFORE the request to the provider, once per attempt. It records that the request is about to be sent (what
-- a reconciliation needs after a crash) and returns what to send. A second call for the same attempt is REFUSED: the request of an
-- attempt can never be sent twice, whatever the application does.
create function public.mark_request_sent(p_attempt_id uuid)
returns table (out_customer_id text, out_correlation_ref text, out_request_sent_at timestamptz)
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_attempt public.billing_charge_attempts;
  v_customer text;
  v_ref text;
  v_now timestamptz := now();
begin
  select * into v_attempt from public.billing_charge_attempts where id = p_attempt_id for update;
  if not found then raise exception 'attempt not found' using errcode = 'no_data_found'; end if;
  if v_attempt.status <> 'claimed' then raise exception 'the attempt is not open (status %)', v_attempt.status using errcode = 'check_violation'; end if;
  if v_attempt.request_sent_at is not null then raise exception 'the request of this attempt was already sent: it is never sent twice' using errcode = 'check_violation'; end if;

  select m.provider_customer_id into v_customer
    from public.billing_payment_methods m
   where m.business_registration_id = v_attempt.business_registration_id and m.provider = 'sumit' and m.provider_customer_id ~ '^[0-9]{1,15}$';
  if v_customer is null then raise exception 'no usable saved card for this business' using errcode = 'check_violation'; end if;
  v_ref := 'NS-' || substr(replace(v_attempt.id::text, '-', ''), 1, 16);

  update public.billing_charge_attempts set request_sent_at = v_now, provider_customer_id = v_customer, correlation_ref = v_ref where id = p_attempt_id;
  return query select v_customer, v_ref, v_now;
end;
$function$;

-- Called the moment the provider ANSWERS, before anything is decided or applied: if the process dies after this, the attempt still
-- knows the provider's payment id, so a reconciliation can read that payment back instead of searching for it.
create function public.record_provider_answer(
  p_attempt_id uuid,
  p_provider_payment_id text,
  p_provider_document_id text,
  p_provider_status text,
  p_provider_valid boolean,
  p_provider_amount_agorot integer
) returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_attempt public.billing_charge_attempts;
begin
  if p_provider_payment_id is null or btrim(p_provider_payment_id) = '' then raise exception 'the provider payment id is required' using errcode = '22023'; end if;
  select * into v_attempt from public.billing_charge_attempts where id = p_attempt_id for update;
  if not found then raise exception 'attempt not found' using errcode = 'no_data_found'; end if;
  if v_attempt.answered_at is not null then
    if v_attempt.provider_payment_id is not distinct from p_provider_payment_id then return; end if;
    raise exception 'the attempt already recorded another provider answer' using errcode = 'check_violation';
  end if;
  if v_attempt.status <> 'claimed' or v_attempt.request_sent_at is null then raise exception 'an answer can only be recorded for a claimed attempt whose request was sent' using errcode = 'check_violation'; end if;
  update public.billing_charge_attempts
     set answered_at = now(), provider_payment_id = p_provider_payment_id, provider_document_id = p_provider_document_id,
         provider_status = left(p_provider_status, 120), provider_valid = p_provider_valid, provider_amount_agorot = p_provider_amount_agorot
   where id = p_attempt_id;
end;
$function$;

-- THE ATOMIC RECORD OF AN OUTCOME: the attempt, the subscription, the transaction (revenue), the event, the plan and the attention item
-- all change in ONE transaction, or none does. The decision itself comes from the application's pure logic; this function re-checks
-- what protects money:
--   * an authorise-only attempt can only become authorised / failed / uncertain, and then ONLY the attempt row changes: no
--     subscription change, no transaction (no revenue), no paid cycle, no event, no activation - whatever the caller passes;
--   * a capture attempt can never become "authorised"; "succeeded" needs the provider payment id and an amount equal to the one asked;
--   * claimed -> any final status. An UNCERTAIN attempt can be resolved here ONLY as paid, and only with (a) the person who resolved it
--     and a note, and (b) proof: the reconciliation found that very payment ("payment-found" with the same provider payment id), or the
--     person states that they verified it in SUMIT (p_manual_evidence) and the note names the payment id. Nothing is renewed and no
--     revenue is recorded without that. "Nothing was charged" is not resolved here but by abandon_charge_attempt;
--   * repeating the same result changes nothing (no second transaction row, no second event);
--   * only whitelisted subscription columns are written, and the status can only become active or grace-period.
create function public.apply_charge_outcome(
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

-- The subscriptions that MAY be due (coarse, from the stored planned date; the application's pure logic decides the rest).
-- Empty while billing is off. Subscriptions with an open attempt are not listed (they are for reconciliation, not for charging).
create function public.list_charge_candidates(p_limit integer)
returns table (
  subscription_id uuid, business_registration_id uuid, status text, plan_id text, billing_interval text, trial_ends_at timestamptz,
  next_billing_at timestamptz, paid_cycles integer, cancel_at_period_end boolean, payment_failed_at timestamptz,
  price_amount_ils integer, price_version text, is_launch_price boolean, launch_price_ends_at timestamptz,
  provider_customer_id text, pilot_allowed boolean
)
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_settings public.billing_settings;
begin
  if p_limit is null or p_limit < 1 or p_limit > 500 then raise exception 'invalid limit' using errcode = '22023'; end if;
  select * into v_settings from public.billing_settings limit 1;
  if not found or not v_settings.automatic_billing_enabled then return; end if;

  return query
  select s.id, s.business_registration_id, s.status, s.plan_id, s.billing_interval, s.trial_ends_at, s.next_billing_at,
         (select count(*)::integer from public.billing_charge_attempts a where a.subscription_id = s.id and a.status = 'succeeded' and a.mode = 'capture'),
         s.cancel_at_period_end, s.payment_failed_at, s.price_amount_ils, s.price_version, s.is_launch_price, s.launch_price_ends_at,
         (select m.provider_customer_id from public.billing_payment_methods m where m.business_registration_id = s.business_registration_id and m.provider = 'sumit' and m.provider_customer_id ~ '^[0-9]{1,15}$'),
         coalesce(r.billing_test_enabled, false)
    from public.business_subscriptions s
    join public.business_registrations r on r.id = s.business_registration_id
   where s.payment_provider = 'sumit'
     and s.status in ('trialing', 'active')
     and s.next_billing_at is not null and s.next_billing_at <= now()
     and r.status = 'approved'
     and (not v_settings.pilot_only or r.billing_test_enabled)
     and not exists (select 1 from public.billing_charge_attempts a where a.subscription_id = s.id and a.status in ('claimed', 'uncertain'))
     -- a dry run does not pay, so the subscription stays due; do not re-authorise the same card on every run (once a day at most)
     and not exists (select 1 from public.billing_charge_attempts a where a.subscription_id = s.id and a.status = 'authorised' and a.finished_at > now() - interval '24 hours')
   order by s.next_billing_at asc
   limit least(p_limit, v_settings.max_charges_per_run * 5);
end;
$function$;

-- An idempotent item for the admin's "needs attention" list (the same billing_events list the admin already reads): for example a
-- subscription held because the price after the launch year is not defined. The same event id is written once.
create function public.record_attention_event(p_provider_event_id text, p_event_type text, p_registration_id uuid, p_subscription_id uuid, p_message text, p_summary jsonb)
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  if p_provider_event_id is null or btrim(p_provider_event_id) = '' or p_event_type is null or btrim(p_event_type) = '' then raise exception 'an attention event needs an id and a type' using errcode = '22023'; end if;
  insert into public.billing_events (provider, provider_event_id, event_type, business_registration_id, subscription_id, status, error, summary)
  values ('sumit', left(p_provider_event_id, 200), left(p_event_type, 80), p_registration_id, p_subscription_id, 'failed', left(coalesce(p_message, p_event_type), 300), coalesce(p_summary, '{}'::jsonb))
  on conflict (provider, provider_event_id) do nothing;
end;
$function$;

-- One attempt with the state of its subscription (what a person needs to resolve it).
create function public.get_charge_attempt(p_attempt_id uuid)
returns jsonb
language sql
security definer
set search_path to 'public'
as $function$
  select to_jsonb(a) || jsonb_build_object('subscription_status', s.status, 'subscription_payment_failed_at', s.payment_failed_at, 'subscription_grace_period_ends_at', s.grace_period_ends_at, 'business_name', r.business_name)
    from public.billing_charge_attempts a
    join public.business_subscriptions s on s.id = a.subscription_id
    join public.business_registrations r on r.id = a.business_registration_id
   where a.id = p_attempt_id;
$function$;

-- The attempts that are still open (claimed or uncertain), with the evidence each one holds: the input of the reconciliation.
create function public.list_open_attempts()
returns setof public.billing_charge_attempts
language sql
security definer
set search_path to 'public'
as $function$
  select * from public.billing_charge_attempts where status in ('claimed', 'uncertain') order by claimed_at asc;
$function$;

-- An uncertain attempt that stays unresolved is NOT left invisible: after uncertain_escalation_hours it is marked escalated and raised
-- as an urgent item in the same list the admin already reads (billing_events, status failed). It is NEVER released automatically.
create function public.escalate_uncertain_attempts()
returns integer
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_hours integer;
  v_count integer;
begin
  select uncertain_escalation_hours into v_hours from public.billing_settings limit 1;
  v_hours := coalesce(v_hours, 72);
  with escalated as (
    update public.billing_charge_attempts
       set escalated_at = now()
     where status = 'uncertain' and escalated_at is null and claimed_at <= now() - make_interval(hours => v_hours)
    returning id, subscription_id, business_registration_id, cycle_key, amount_agorot
  )
  insert into public.billing_events (provider, provider_event_id, event_type, business_registration_id, subscription_id, status, error, summary)
  select 'sumit', 'attempt:' || e.id::text || ':escalated', 'uncertain-escalated', e.business_registration_id, e.subscription_id, 'failed',
         'an uncertain charge has been unresolved for ' || v_hours || ' hours: reconcile it in SUMIT',
         jsonb_build_object('attemptId', e.id, 'cycle', e.cycle_key, 'amountAgorot', e.amount_agorot, 'attention', 'uncertain-escalated')
    from escalated e
  on conflict (provider, provider_event_id) do nothing;
  get diagnostics v_count = row_count;
  return v_count;
end;
$function$;

-- What a reconciliation found. It changes NO status: finding a payment does not release or pay anything by itself.
create function public.record_reconciliation(p_attempt_id uuid, p_result text, p_payment_id text, p_note text)
returns public.billing_charge_attempts
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_attempt public.billing_charge_attempts;
begin
  if p_result is null or p_result not in ('payment-found', 'payment-not-found', 'ambiguous', 'inconclusive') then raise exception 'invalid reconciliation result' using errcode = '22023'; end if;
  select * into v_attempt from public.billing_charge_attempts where id = p_attempt_id for update;
  if not found then raise exception 'attempt not found' using errcode = 'no_data_found'; end if;
  if v_attempt.status <> 'uncertain' then raise exception 'only an uncertain attempt is reconciled' using errcode = 'check_violation'; end if;
  update public.billing_charge_attempts
     set reconciled_at = now(), reconciliation_result = p_result, reconciliation_payment_id = p_payment_id, reconciliation_note = left(p_note, 500)
   where id = p_attempt_id
   returning * into v_attempt;
  return v_attempt;
end;
$function$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 5. expire_due_trials(): the same rule as always, with the windows made explicit and an open attempt no longer exempting a trial forever
-- ---------------------------------------------------------------------------------------------------------------------------------
create or replace function public.expire_due_trials()
returns integer
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  expired_count integer;
  v_on boolean;
  v_pilot_only boolean;
  v_window integer;
  v_hold integer;
begin
  select automatic_billing_enabled, pilot_only, first_charge_window_days, uncertain_hold_days into v_on, v_pilot_only, v_window, v_hold from public.billing_settings limit 1;
  v_on := coalesce(v_on, false);
  v_pilot_only := coalesce(v_pilot_only, true);
  v_window := coalesce(v_window, 3);
  v_hold := coalesce(v_hold, 7);

  with updated as (
    update public.business_subscriptions s
    set status = 'expired'
    where s.status = 'trialing' and s.trial_ends_at is not null
      -- the rule that always existed: a PayMe-managed trial gets a 3-day sync window after its end (unrelated to the 7-day grace period)
      and s.trial_ends_at + (case when s.provider_subscription_id is not null then interval '3 days' else interval '0' end) <= now()
      and not coalesce( -- NULL (a card-less trial has no provider) must mean "not handled by the runner", never "skip the row"
        v_on
        and s.payment_provider is not distinct from 'sumit'
        and s.cancel_at_period_end is not true
        and exists (
          select 1 from public.business_registrations r
          where r.id = s.business_registration_id and r.status = 'approved' and (not v_pilot_only or r.billing_test_enabled)
        )
        and exists (
          select 1 from public.billing_payment_methods m
          where m.business_registration_id = s.business_registration_id and m.provider = 'sumit' and m.provider_customer_id ~ '^[0-9]{1,15}$'
        )
        and (
          -- the runner owns the first charge for first_charge_window_days after the trial ends ...
          s.trial_ends_at + make_interval(days => v_window) > now()
          -- ... or while an attempt is unresolved (we may have been paid) - but only for uncertain_hold_days: after that the trial
          -- expires like any other, and the attempt stays open and escalated until a person resolves it
          or exists (
            select 1 from public.billing_charge_attempts a
            where a.subscription_id = s.id and a.status in ('claimed', 'uncertain') and a.claimed_at + make_interval(days => v_hold) > now()
          )
        ),
        false
      )
    returning s.id as subscription_id, s.business_registration_id,
      -- was this trial in the charge runner's hands (billing on, SUMIT, not canceling, approved, in scope, a card)? Then its window just ran out.
      (v_on
        and s.payment_provider is not distinct from 'sumit'
        and s.cancel_at_period_end is not true
        and exists (select 1 from public.business_registrations r where r.id = s.business_registration_id and r.status = 'approved' and (not v_pilot_only or r.billing_test_enabled))
        and exists (select 1 from public.billing_payment_methods m where m.business_registration_id = s.business_registration_id and m.provider = 'sumit' and m.provider_customer_id ~ '^[0-9]{1,15}$')
      ) as runner_owned
  ), alert as (
    -- the admin is told, once per subscription, when a trial the runner owned expired and NO charge request was ever sent for it
    insert into public.billing_events (provider, provider_event_id, event_type, business_registration_id, subscription_id, status, error, summary)
    select 'sumit', 'trial-expired-no-charge:' || u.subscription_id::text, 'trial-expired-without-charge', u.business_registration_id, u.subscription_id, 'failed',
           'The first-charge window ended: the trial expired and no charge request was ever sent for it.',
           jsonb_build_object('windowDays', v_window)
      from updated u
     where u.runner_owned
       and not exists (select 1 from public.billing_charge_attempts a where a.subscription_id = u.subscription_id and a.request_sent_at is not null)
    on conflict (provider, provider_event_id) do nothing
    returning 1
  ), reset_active_plan as (
    update public.business_registrations
    set active_plan_id = 'basic'
    where id in (select business_registration_id from updated)
    returning id
  )
  insert into public.business_events_log (business_registration_id, event_type, actor_id, metadata)
  select business_registration_id, 'trial_expired', null, '{}'::jsonb
  from updated;

  get diagnostics expired_count = row_count;
  return expired_count;
end;
$function$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- Access: service_role only
-- ---------------------------------------------------------------------------------------------------------------------------------
revoke all on function public.billing_transactions_no_dry_run() from public, anon, authenticated;
revoke all on function public.mark_request_sent(uuid) from public, anon, authenticated;
revoke all on function public.record_provider_answer(uuid, text, text, text, boolean, integer) from public, anon, authenticated;
revoke all on function public.apply_charge_outcome(uuid, text, text, text, text, text, text, jsonb, jsonb, text, boolean, text, uuid, text, boolean) from public, anon, authenticated;
revoke all on function public.get_charge_attempt(uuid) from public, anon, authenticated;
revoke all on function public.list_charge_candidates(integer) from public, anon, authenticated;
revoke all on function public.escalate_uncertain_attempts() from public, anon, authenticated;
revoke all on function public.record_attention_event(text, text, uuid, uuid, text, jsonb) from public, anon, authenticated;
revoke all on function public.list_open_attempts() from public, anon, authenticated;
revoke all on function public.record_reconciliation(uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.mark_request_sent(uuid) to service_role;
grant execute on function public.record_provider_answer(uuid, text, text, text, boolean, integer) to service_role;
grant execute on function public.apply_charge_outcome(uuid, text, text, text, text, text, text, jsonb, jsonb, text, boolean, text, uuid, text, boolean) to service_role;
grant execute on function public.get_charge_attempt(uuid) to service_role;
grant execute on function public.list_charge_candidates(integer) to service_role;
grant execute on function public.escalate_uncertain_attempts() to service_role;
grant execute on function public.record_attention_event(text, text, uuid, uuid, text, jsonb) to service_role;
grant execute on function public.list_open_attempts() to service_role;
grant execute on function public.record_reconciliation(uuid, text, text, text) to service_role;
