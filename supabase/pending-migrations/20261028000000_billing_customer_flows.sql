-- SUMIT Stage 2C-4: the customer-facing flows of automatic billing.  *** NOT APPLIED - prepared and tested on an isolated local database only. ***
--
-- Apply AFTER 20261026000000_billing_automation_foundation.sql and 20261027000000_billing_runner_foundation.sql (it replaces two of their functions).
--
-- What it adds (additive; nothing changes while automatic billing is off, and nothing here charges anything or calls anything):
--   1. billing_payment_methods.card_updated_at      when the customer last REPLACED the card (a card change is the first half of a recovery)
--   2. billing_customer_confirmations               the customer's explicit confirmation of an amount (the second half): single use, 24 hours
--   3. billing_notices                              the outbox of customer notices (failed charge, end of grace, cancellation). A notice is
--                                                   "sent" only when an email provider confirmed it; with no provider it stays pending
--   4. replace_payment_method / record_customer_confirmation / get_resume_context / cancel_sumit_subscription
--      enqueue_due_notices / claim_pending_notices / finish_notice / resolve_notice
--   5. claim_charge_attempt()    REPLACED: a charge after a failure now needs a STORED, fresh, matching confirmation, consumed with the claim
--      apply_charge_outcome()    REPLACED: a failed charge queues the customer's failure notice in the same transaction
-- Access: like the other billing objects, only service_role (no anon / authenticated, no PUBLIC).

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. card_updated_at
-- ---------------------------------------------------------------------------------------------------------------------------------
alter table public.billing_payment_methods add column card_updated_at timestamptz;
comment on column public.billing_payment_methods.card_updated_at is 'Set only by replace_payment_method(): the moment the customer replaced the card. The first save (registration) leaves it null.';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. billing_customer_confirmations
-- ---------------------------------------------------------------------------------------------------------------------------------
create table public.billing_customer_confirmations (
  id uuid primary key default gen_random_uuid(),
  subscription_id uuid not null references public.business_subscriptions(id) on delete cascade,
  business_registration_id uuid not null references public.business_registrations(id) on delete cascade,
  owner_id uuid not null,
  amount_agorot integer not null,
  confirmed_at timestamptz not null default now(),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  consumed_reason text,
  attempt_id uuid references public.billing_charge_attempts(id),
  constraint billing_customer_confirmations_amount check (amount_agorot > 0),
  constraint billing_customer_confirmations_expiry check (expires_at > confirmed_at),
  constraint billing_customer_confirmations_reason check (consumed_reason is null or consumed_reason in ('attempt', 'superseded', 'canceled'))
);
create unique index billing_customer_confirmations_one_open_uidx on public.billing_customer_confirmations (subscription_id) where consumed_at is null;
alter table public.billing_customer_confirmations enable row level security;
revoke all on table public.billing_customer_confirmations from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. billing_notices (the outbox)
-- ---------------------------------------------------------------------------------------------------------------------------------
create table public.billing_notices (
  id uuid primary key default gen_random_uuid(),
  kind text not null,
  subscription_id uuid not null references public.business_subscriptions(id) on delete cascade,
  business_registration_id uuid not null references public.business_registrations(id) on delete cascade,
  owner_id uuid not null,
  dedupe_key text not null,
  payload jsonb not null default '{}'::jsonb,
  status text not null default 'pending',
  attempts integer not null default 0,
  last_result text,
  last_error text,
  -- the provider's idempotency key covers a repeat for 24 hours only: request_epoch is part of the key a sender uses, and a person raises it
  -- (resolve_notice 'resend') when they knowingly accept the risk of a second copy; first_request_at is the first hand-out to a sender
  request_epoch integer not null default 0,
  first_request_at timestamptz,
  delivery_uncertain_at timestamptz,
  resolved_by uuid,
  resolution_note text,
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  claimed_at timestamptz,
  sent_at timestamptz,
  constraint billing_notices_kind check (kind in ('charge_failed', 'grace_ended', 'subscription_canceled')),
  constraint billing_notices_status check (status in ('pending', 'sending', 'sent', 'failed', 'uncertain', 'abandoned')),
  constraint billing_notices_sent_has_time check (status <> 'sent' or sent_at is not null),
  constraint billing_notices_resolution_documented check (resolved_by is null or char_length(btrim(coalesce(resolution_note, ''))) >= 10),
  constraint billing_notices_dedupe unique (kind, dedupe_key)
);
create index billing_notices_open_idx on public.billing_notices (status, created_at) where status in ('pending', 'sending', 'failed', 'uncertain');
alter table public.billing_notices enable row level security;
revoke all on table public.billing_notices from public, anon, authenticated;
comment on table public.billing_notices is 'Outbox of customer notices. status sent = an email provider CONFIRMED it (or a person verified it). pending with last_result skipped = no provider is connected (nothing was sent). uncertain = the provider may have accepted it but we do not know, and the provider can no longer deduplicate a repeat: only a person resolves it (resolve_notice).';

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4a. replace_payment_method: the customer replaced the card (the provider call happened in the application; this records it)
-- ---------------------------------------------------------------------------------------------------------------------------------
create function public.replace_payment_method(p_registration_id uuid, p_owner_id uuid, p_customer_id text, p_payment_method_id text, p_card_mask text)
returns timestamptz
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_sub public.business_subscriptions;
  v_pm public.billing_payment_methods;
  v_now timestamptz := now();
begin
  if p_customer_id is null or p_customer_id !~ '^[0-9]{1,15}$' then raise exception 'invalid customer id' using errcode = '22023'; end if;
  if p_payment_method_id is not null and p_payment_method_id !~ '^[0-9]{1,15}$' then raise exception 'invalid payment method id' using errcode = '22023'; end if;

  select * into v_sub from public.business_subscriptions where business_registration_id = p_registration_id for update;
  if not found or v_sub.owner_id is distinct from p_owner_id then raise exception 'subscription not found' using errcode = 'no_data_found'; end if;
  if v_sub.payment_provider is distinct from 'sumit' then raise exception 'not a SUMIT subscription' using errcode = 'check_violation'; end if;
  if v_sub.status not in ('trialing', 'active', 'grace-period', 'past-due') then raise exception 'the card of an ended subscription cannot be replaced' using errcode = 'check_violation'; end if;

  select * into v_pm from public.billing_payment_methods where business_registration_id = p_registration_id for update;
  if not found or v_pm.provider is distinct from 'sumit' then raise exception 'no SUMIT card to replace' using errcode = 'no_data_found'; end if;

  update public.billing_payment_methods
     set provider_customer_id = p_customer_id,
         provider_payment_method_id = p_payment_method_id,
         card_mask = left(p_card_mask, 40),
         card_updated_at = v_now,
         updated_at = v_now
   where id = v_pm.id;

  insert into public.business_events_log (business_registration_id, event_type, actor_id, metadata)
  values (p_registration_id, 'payment_method_added', p_owner_id, jsonb_build_object('provider', 'sumit', 'stage', 'replacement'));
  return v_now;
end;
$function$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4b. get_resume_context: everything the customer's page and the recovery action need, for ONE owner's subscription (read only)
-- ---------------------------------------------------------------------------------------------------------------------------------
create function public.get_resume_context(p_registration_id uuid, p_owner_id uuid)
returns table (
  subscription_id uuid, business_registration_id uuid, business_name text, registration_status text, status text, plan_id text, billing_interval text,
  trial_ends_at timestamptz, current_period_ends_at timestamptz, paid_cycles integer, cancel_at_period_end boolean,
  payment_failed_at timestamptz, last_payment_failed_at timestamptz, grace_period_ends_at timestamptz,
  price_amount_ils integer, price_version text, is_launch_price boolean, launch_price_ends_at timestamptz,
  provider_customer_id text, card_mask text, card_updated_at timestamptz, pilot_allowed boolean, has_open_attempt boolean,
  confirmation_confirmed_at timestamptz, confirmation_amount_agorot integer, confirmation_expires_at timestamptz
)
language sql
security definer
set search_path to 'public'
stable
as $function$
  select s.id, s.business_registration_id, r.business_name, r.status, s.status, s.plan_id, s.billing_interval,
         s.trial_ends_at, s.current_period_ends_at,
         (select count(*)::integer from public.billing_charge_attempts a where a.subscription_id = s.id and a.status = 'succeeded' and a.mode = 'capture'),
         s.cancel_at_period_end, s.payment_failed_at, s.last_payment_failed_at, s.grace_period_ends_at,
         s.price_amount_ils, s.price_version, s.is_launch_price, s.launch_price_ends_at,
         (select m.provider_customer_id from public.billing_payment_methods m where m.business_registration_id = s.business_registration_id and m.provider = 'sumit' and m.provider_customer_id ~ '^[0-9]{1,15}$'),
         (select m.card_mask from public.billing_payment_methods m where m.business_registration_id = s.business_registration_id and m.provider = 'sumit'),
         (select m.card_updated_at from public.billing_payment_methods m where m.business_registration_id = s.business_registration_id and m.provider = 'sumit'),
         coalesce(r.billing_test_enabled, false),
         exists (select 1 from public.billing_charge_attempts a where a.subscription_id = s.id and a.status in ('claimed', 'uncertain')),
         c.confirmed_at, c.amount_agorot, c.expires_at
    from public.business_subscriptions s
    join public.business_registrations r on r.id = s.business_registration_id
    left join public.billing_customer_confirmations c on c.subscription_id = s.id and c.consumed_at is null
   where s.business_registration_id = p_registration_id and s.owner_id = p_owner_id and s.payment_provider = 'sumit';
$function$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4c. record_customer_confirmation: "yes, charge me this amount to resume" - stored, single use, 24 hours
-- ---------------------------------------------------------------------------------------------------------------------------------
create function public.record_customer_confirmation(p_registration_id uuid, p_owner_id uuid, p_amount_agorot integer)
returns table (confirmation_id uuid, confirmed_at timestamptz, expires_at timestamptz, refused_reason text)
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_settings public.billing_settings;
  v_sub public.business_subscriptions;
  v_pilot boolean;
  v_reg_status text;
  v_card_updated timestamptz;
  v_failure_ref timestamptz;
  v_now timestamptz := now();
  v_new uuid;
begin
  if p_amount_agorot is null or p_amount_agorot <= 0 then raise exception 'invalid amount' using errcode = '22023'; end if;

  select * into v_settings from public.billing_settings limit 1;
  if not found or not v_settings.automatic_billing_enabled then
    return query select null::uuid, null::timestamptz, null::timestamptz, 'billing-disabled'::text;
    return;
  end if;

  select * into v_sub from public.business_subscriptions where business_registration_id = p_registration_id and owner_id = p_owner_id for update;
  if not found then return query select null::uuid, null::timestamptz, null::timestamptz, 'not-found'::text; return; end if;
  if v_sub.payment_provider is distinct from 'sumit' then return query select null::uuid, null::timestamptz, null::timestamptz, 'not-sumit'::text; return; end if;
  if v_sub.status not in ('grace-period', 'past-due') then return query select null::uuid, null::timestamptz, null::timestamptz, 'not-in-trouble'::text; return; end if;
  if v_sub.cancel_at_period_end then return query select null::uuid, null::timestamptz, null::timestamptz, 'cancel-scheduled'::text; return; end if;

  select r.billing_test_enabled, r.status into v_pilot, v_reg_status from public.business_registrations r where r.id = v_sub.business_registration_id;
  if v_reg_status is distinct from 'approved' then return query select null::uuid, null::timestamptz, null::timestamptz, 'business-not-approved'::text; return; end if;
  if v_settings.pilot_only and not coalesce(v_pilot, false) then return query select null::uuid, null::timestamptz, null::timestamptz, 'not-in-pilot'::text; return; end if;

  if exists (select 1 from public.billing_charge_attempts a where a.subscription_id = v_sub.id and a.status in ('claimed', 'uncertain')) then
    return query select null::uuid, null::timestamptz, null::timestamptz, 'open-attempt'::text;
    return;
  end if;

  select m.card_updated_at into v_card_updated from public.billing_payment_methods m
   where m.business_registration_id = v_sub.business_registration_id and m.provider = 'sumit' and m.provider_customer_id ~ '^[0-9]{1,15}$';
  if not found then return query select null::uuid, null::timestamptz, null::timestamptz, 'no-card'::text; return; end if;
  v_failure_ref := greatest(v_sub.payment_failed_at, v_sub.last_payment_failed_at);
  if v_card_updated is null or v_failure_ref is null or v_card_updated <= v_failure_ref then
    return query select null::uuid, null::timestamptz, null::timestamptz, 'card-not-updated-after-failure'::text;
    return;
  end if;

  if v_sub.price_amount_ils is null or p_amount_agorot <> v_sub.price_amount_ils * 100 then return query select null::uuid, null::timestamptz, null::timestamptz, 'price-mismatch'::text; return; end if;

  -- one open confirmation per subscription: a new one replaces the old
  update public.billing_customer_confirmations set consumed_at = v_now, consumed_reason = 'superseded' where subscription_id = v_sub.id and consumed_at is null;
  insert into public.billing_customer_confirmations (subscription_id, business_registration_id, owner_id, amount_agorot, confirmed_at, expires_at)
  values (v_sub.id, v_sub.business_registration_id, p_owner_id, p_amount_agorot, v_now, v_now + interval '24 hours')
  returning id into v_new;
  return query select v_new, v_now, v_now + interval '24 hours', null::text;
end;
$function$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4d. cancel_sumit_subscription: the customer cancels (policy E: access to the end of what was paid, nothing deleted, no refund)
-- The patch comes from the application's pure decision; the status it was computed for is re-checked under the lock.
-- ---------------------------------------------------------------------------------------------------------------------------------
create function public.cancel_sumit_subscription(p_registration_id uuid, p_owner_id uuid, p_expected_status text, p_patch jsonb)
returns table (canceled boolean, refused_reason text, open_attempt_remains boolean)
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_sub public.business_subscriptions;
  v_key text;
  v_open boolean;
begin
  for v_key in select jsonb_object_keys(coalesce(p_patch, '{}'::jsonb)) loop
    if v_key not in ('status', 'cancel_at_period_end', 'canceled_at', 'current_period_ends_at', 'next_billing_at') then
      raise exception 'column % may not be written by a cancellation', v_key using errcode = '22023';
    end if;
  end loop;
  if p_patch->>'status' is distinct from 'canceled' or (p_patch->>'cancel_at_period_end') is distinct from 'true' or (p_patch->>'next_billing_at') is not null then
    raise exception 'a cancellation must set status canceled, cancel_at_period_end and clear next_billing_at' using errcode = '22023';
  end if;

  select * into v_sub from public.business_subscriptions where business_registration_id = p_registration_id for update;
  if not found or v_sub.owner_id is distinct from p_owner_id then return query select false, 'not-found'::text, false; return; end if;
  if v_sub.payment_provider is distinct from 'sumit' then return query select false, 'not-sumit'::text, false; return; end if;
  if v_sub.status in ('canceled', 'expired') then return query select false, 'already-ended'::text, false; return; end if;
  if v_sub.status is distinct from p_expected_status then return query select false, 'stale'::text, false; return; end if;

  update public.business_subscriptions s set
    status = 'canceled',
    cancel_at_period_end = true,
    canceled_at = (p_patch->>'canceled_at')::timestamptz,
    current_period_ends_at = case when p_patch ? 'current_period_ends_at' then (p_patch->>'current_period_ends_at')::timestamptz else s.current_period_ends_at end,
    next_billing_at = null
  where s.id = v_sub.id;

  update public.billing_customer_confirmations set consumed_at = now(), consumed_reason = 'canceled' where subscription_id = v_sub.id and consumed_at is null;

  insert into public.business_events_log (business_registration_id, event_type, actor_id, metadata)
  values (v_sub.business_registration_id, 'subscription_canceled', p_owner_id, jsonb_build_object('provider', 'sumit', 'source', 'owner'));

  insert into public.billing_notices (kind, subscription_id, business_registration_id, owner_id, dedupe_key, payload)
  values ('subscription_canceled', v_sub.id, v_sub.business_registration_id, v_sub.owner_id, 'sub:' || v_sub.id::text,
          jsonb_build_object('accessUntil', (select s.current_period_ends_at from public.business_subscriptions s where s.id = v_sub.id)))
  on conflict (kind, dedupe_key) do nothing;

  v_open := exists (select 1 from public.billing_charge_attempts a where a.subscription_id = v_sub.id and a.status in ('claimed', 'uncertain'));
  return query select true, null::text, v_open;
end;
$function$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4e. the notice outbox
-- ---------------------------------------------------------------------------------------------------------------------------------
-- A subscription whose 7 grace days ended (past-due) gets ONE notice, whatever job moved it there. Idempotent.
create function public.enqueue_due_notices() returns integer
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_count integer;
begin
  insert into public.billing_notices (kind, subscription_id, business_registration_id, owner_id, dedupe_key, payload)
  select 'grace_ended', s.id, s.business_registration_id, s.owner_id, 'sub:' || s.id::text || ':' || floor(extract(epoch from s.payment_failed_at))::bigint::text,
         jsonb_build_object('failedAt', s.payment_failed_at)
    from public.business_subscriptions s
   where s.payment_provider = 'sumit' and s.status = 'past-due' and s.payment_failed_at is not null
  on conflict (kind, dedupe_key) do nothing;
  get diagnostics v_count = row_count;
  return v_count;
end;
$function$;

-- Hands out pending notices to ONE sender at a time (SKIP LOCKED + a lease).
-- A notice left "sending" by a crashed sender may or may not have been accepted by the provider: it is marked last_result 'uncertain'.
-- The provider forgets an idempotency key after 24 HOURS, so a repeat of an UNCERTAIN notice is safe only inside that window. An uncertain
-- notice whose first hand-out is 23 hours old (an hour of margin) is therefore NEVER handed out again by itself: it becomes status
-- 'uncertain' and waits for a person (resolve_notice). A notice whose last result was a definite refusal is not uncertain and keeps being retried.
create function public.claim_pending_notices(p_limit integer, p_lease interval default interval '15 minutes')
returns table (id uuid, kind text, subscription_id uuid, business_registration_id uuid, owner_id uuid, business_name text, payload jsonb, attempts integer, request_epoch integer)
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  if p_limit is null or p_limit < 1 or p_limit > 200 then raise exception 'invalid limit' using errcode = '22023'; end if;
  update public.billing_notices n set status = 'pending', last_result = 'uncertain', last_error = 'the sender stopped before the provider answered' where n.status = 'sending' and n.claimed_at < now() - p_lease;
  update public.billing_notices n set status = 'uncertain', delivery_uncertain_at = now()
   where n.status = 'pending' and n.last_result = 'uncertain' and n.first_request_at is not null and n.first_request_at < now() - interval '23 hours';
  return query
  with picked as (
    -- only notices of businesses in scope: while the pilot switch is on, a notice of a business that is not flagged for billing tests is never handed out
    select n.id from public.billing_notices n
      join public.business_registrations r on r.id = n.business_registration_id
     where n.status = 'pending'
       and (not coalesce((select st.pilot_only from public.billing_settings st limit 1), true) or coalesce(r.billing_test_enabled, false))
     order by n.created_at asc limit p_limit for update of n skip locked
  ), marked as (
    update public.billing_notices n set status = 'sending', claimed_at = now(), first_request_at = coalesce(n.first_request_at, now()) from picked where n.id = picked.id returning n.*
  )
  select m.id, m.kind, m.subscription_id, m.business_registration_id, m.owner_id,
         (select r.business_name from public.business_registrations r where r.id = m.business_registration_id), m.payload, m.attempts, m.request_epoch
    from marked m order by m.created_at asc;
end;
$function$;

-- sent: an email provider CONFIRMED it.
-- failed: the provider refused THIS message for good (a 4xx that repeating cannot fix, for example an invalid address): the notice stops at once (failed)
--         and a person fixes the cause - a repeat would only repeat the refusal.
-- uncertain: no answer, or a server error (the provider may have accepted it): back to pending - safe to repeat inside 24 hours - and after 5 it stops (uncertain, a person decides).
-- skipped: nothing was sent and nothing is held against the notice (no transport, a switch off, a recipient not allowed, a configuration problem or a
--          rate limit that stopped the run) - it stays pending and is not counted as an attempt. If no request was made at all, the hand-out is forgotten.
create function public.finish_notice(p_id uuid, p_result text, p_error text default null) returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_notice public.billing_notices;
begin
  if p_result is null or p_result not in ('sent', 'failed', 'uncertain', 'skipped') then raise exception 'invalid result' using errcode = '22023'; end if;
  select * into v_notice from public.billing_notices where id = p_id for update;
  if not found then raise exception 'notice not found' using errcode = 'no_data_found'; end if;
  if v_notice.status = 'sent' and p_result = 'sent' then return; end if;
  if v_notice.status <> 'sending' then raise exception 'notice is not being sent' using errcode = 'check_violation'; end if;
  if p_result = 'sent' then
    update public.billing_notices set status = 'sent', sent_at = now(), attempts = attempts + 1, last_result = 'sent', last_error = null where id = p_id;
  elsif p_result = 'failed' then
    update public.billing_notices set status = 'failed', attempts = attempts + 1, last_result = 'failed', last_error = left(p_error, 300) where id = p_id;
  elsif p_result = 'uncertain' then
    update public.billing_notices
       set status = case when attempts + 1 >= 5 then 'uncertain' else 'pending' end,
           delivery_uncertain_at = case when attempts + 1 >= 5 then now() else delivery_uncertain_at end,
           attempts = attempts + 1, last_result = 'uncertain', last_error = left(p_error, 300)
     where id = p_id;
  else
    update public.billing_notices set status = 'pending', last_result = 'skipped', last_error = left(p_error, 300),
           first_request_at = case when last_result = 'uncertain' then first_request_at else null end
     where id = p_id;
  end if;
end;
$function$;

-- A PERSON resolves a notice that stopped (uncertain, or failed after five refusals), with their id and a note of at least 10 characters:
--   'sent'    - they verified (for example in the provider's dashboard) that the customer got it;
--   'resend'  - they accept the risk of a second copy: the notice starts again with a NEW idempotency key (request_epoch + 1);
--   'abandon' - nothing more is sent for this notice.
create function public.resolve_notice(p_id uuid, p_action text, p_resolved_by uuid, p_note text) returns public.billing_notices
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_notice public.billing_notices;
begin
  if p_action is null or p_action not in ('sent', 'resend', 'abandon') then raise exception 'invalid action' using errcode = '22023'; end if;
  if p_resolved_by is null then raise exception 'who resolved it is required' using errcode = '22023'; end if;
  if char_length(btrim(coalesce(p_note, ''))) < 10 then raise exception 'a resolution note of at least 10 characters is required' using errcode = '22023'; end if;
  select * into v_notice from public.billing_notices where id = p_id for update;
  if not found then raise exception 'notice not found' using errcode = 'no_data_found'; end if;
  if (p_action = 'sent' and v_notice.status = 'sent' and v_notice.resolved_by is not null) or (p_action = 'abandon' and v_notice.status = 'abandoned') then return v_notice; end if;
  if v_notice.status not in ('uncertain', 'failed') then raise exception 'only a notice waiting for a person can be resolved' using errcode = 'check_violation'; end if;
  if p_action = 'sent' then
    update public.billing_notices set status = 'sent', sent_at = now(), last_result = 'sent-confirmed-by-person', resolved_by = p_resolved_by, resolution_note = left(btrim(p_note), 500), resolved_at = now() where id = p_id returning * into v_notice;
  elsif p_action = 'resend' then
    update public.billing_notices
       set status = 'pending', request_epoch = request_epoch + 1, first_request_at = null, attempts = 0, last_result = null, last_error = null, delivery_uncertain_at = null,
           resolved_by = p_resolved_by, resolution_note = left(btrim(p_note), 500), resolved_at = now()
     where id = p_id returning * into v_notice;
  else
    update public.billing_notices set status = 'abandoned', resolved_by = p_resolved_by, resolution_note = left(btrim(p_note), 500), resolved_at = now() where id = p_id returning * into v_notice;
  end if;
  return v_notice;
end;
$function$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 5. REPLACED functions (same signatures as in the two earlier files)
-- ---------------------------------------------------------------------------------------------------------------------------------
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
  v_conf public.billing_customer_confirmations;
  v_card_updated timestamptz;
  v_failure_ref timestamptz;
  v_after_failure boolean;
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

  v_after_failure := v_sub.status in ('grace-period', 'past-due');
  if v_after_failure then
    -- never automatic: a charge after a failure needs the customer's explicit confirmation, STORED by record_customer_confirmation
    -- (single use, 24 hours, for exactly this amount, newer than the card update, which is newer than the last failure)
    if not p_after_customer_confirmation then
      return query select null::uuid, 'needs-customer-confirmation'::text;
      return;
    end if;
    select c.* into v_conf from public.billing_customer_confirmations c where c.subscription_id = v_sub.id and c.consumed_at is null order by c.confirmed_at desc limit 1 for update;
    if not found then return query select null::uuid, 'confirmation-missing'::text; return; end if;
    if now() > v_conf.expires_at then return query select null::uuid, 'confirmation-stale'::text; return; end if;
    if v_conf.amount_agorot <> p_amount_agorot then return query select null::uuid, 'confirmation-amount-mismatch'::text; return; end if;
    select m.card_updated_at into v_card_updated from public.billing_payment_methods m where m.business_registration_id = v_sub.business_registration_id;
    v_failure_ref := greatest(v_sub.payment_failed_at, v_sub.last_payment_failed_at);
    if v_card_updated is null or v_failure_ref is null or v_card_updated <= v_failure_ref then return query select null::uuid, 'card-not-updated-after-failure'::text; return; end if;
    if v_conf.confirmed_at <= v_card_updated then return query select null::uuid, 'confirmation-before-card-update'::text; return; end if;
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
      p_amount_agorot, p_due_at, p_period_start, p_period_end, v_after_failure
    ) returning id into v_new;
  exception when unique_violation then
    return query select null::uuid, 'open-attempt'::text;
    return;
  end;

  if v_after_failure then
    update public.billing_customer_confirmations set consumed_at = now(), consumed_reason = 'attempt', attempt_id = v_new where id = v_conf.id;
  end if;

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
  v_canceled boolean;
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
  -- The customer's cancellation stands: an outcome that arrives after it (the charge was already in flight) is recorded as a transaction and flagged,
  -- but never reactivates the subscription, moves its dates, activates a plan, opens a grace period or queues a failure notice.
  v_canceled := v_sub.status = 'canceled';
  if v_canceled and v_final = 'succeeded' then p_attention := 'charged-after-cancel'; end if;

  if v_final in ('succeeded', 'failed') then
    -- the subscription: whitelisted columns only
    for v_key in select jsonb_object_keys(coalesce(p_patch, '{}'::jsonb)) loop
      if v_key not in ('status', 'payment_failed_at', 'grace_period_ends_at', 'payment_failure_reason', 'last_payment_succeeded_at', 'last_payment_failed_at', 'provider_last_transaction_id', 'current_period_started_at', 'current_period_ends_at', 'next_billing_at') then
        raise exception 'column % may not be written by an outcome', v_key using errcode = '22023';
      end if;
    end loop;
    if p_patch ? 'status' and (p_patch->>'status') not in ('active', 'grace-period') then raise exception 'an outcome can only make a subscription active or grace-period' using errcode = '22023'; end if;
    if not v_canceled then
    update public.business_subscriptions s set
      status = case when p_patch ? 'status' then p_patch->>'status' else s.status end,
      -- the moment of a failure is taken from the database clock (the same clock as card_updated_at and the customer's confirmation)
      payment_failed_at = case when p_patch ? 'payment_failed_at' then (case when p_patch->>'payment_failed_at' is null then null else now() end) else s.payment_failed_at end,
      grace_period_ends_at = case when p_patch ? 'grace_period_ends_at' then (p_patch->>'grace_period_ends_at')::timestamptz else s.grace_period_ends_at end,
      payment_failure_reason = case when p_patch ? 'payment_failure_reason' then p_patch->>'payment_failure_reason' else s.payment_failure_reason end,
      last_payment_succeeded_at = case when p_patch ? 'last_payment_succeeded_at' then (p_patch->>'last_payment_succeeded_at')::timestamptz else s.last_payment_succeeded_at end,
      last_payment_failed_at = case when p_patch ? 'last_payment_failed_at' then (case when p_patch->>'last_payment_failed_at' is null then null else now() end) else s.last_payment_failed_at end,
      provider_last_transaction_id = case when p_patch ? 'provider_last_transaction_id' then p_patch->>'provider_last_transaction_id' else s.provider_last_transaction_id end,
      current_period_started_at = case when p_patch ? 'current_period_started_at' then (p_patch->>'current_period_started_at')::timestamptz else s.current_period_started_at end,
      current_period_ends_at = case when p_patch ? 'current_period_ends_at' then (p_patch->>'current_period_ends_at')::timestamptz else s.current_period_ends_at end,
      next_billing_at = case when p_patch ? 'next_billing_at' then (p_patch->>'next_billing_at')::timestamptz else s.next_billing_at end
    where s.id = v_sub.id;
    end if;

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

    if p_business_event is not null and not v_canceled then
      if p_business_event not in ('subscription_activated', 'payment_recovered', 'payment_failed') then raise exception 'event % is not allowed here', p_business_event using errcode = '22023'; end if;
      insert into public.business_events_log (business_registration_id, event_type, actor_id, metadata)
      values (v_sub.business_registration_id, p_business_event, null, jsonb_build_object('provider', 'sumit', 'attemptId', v_attempt.id, 'cycle', v_attempt.cycle_key, 'amountAgorot', v_attempt.amount_agorot));
    end if;

    if v_final = 'succeeded' and p_activate_plan and not v_canceled and v_sub.plan_id in ('plus', 'premium') then
      update public.business_registrations set active_plan_id = v_sub.plan_id where id = v_sub.business_registration_id;
    end if;
  end if;

  -- the customer's failure notice is queued in the SAME transaction as the failure itself: there is never a failed charge without one
  if v_final = 'failed' and not v_canceled then
    insert into public.billing_notices (kind, subscription_id, business_registration_id, owner_id, dedupe_key, payload)
    values (
      'charge_failed', v_sub.id, v_sub.business_registration_id, v_sub.owner_id, 'attempt:' || v_attempt.id::text,
      jsonb_build_object(
        'amountAgorot', v_attempt.amount_agorot,
        'afterConfirmation', v_attempt.after_customer_confirmation,
        'graceEndsAt', (select s.grace_period_ends_at from public.business_subscriptions s where s.id = v_sub.id)
      )
    )
    on conflict (kind, dedupe_key) do nothing;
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

-- ---------------------------------------------------------------------------------------------------------------------------------
-- Access: service_role only
-- ---------------------------------------------------------------------------------------------------------------------------------
revoke all on function public.replace_payment_method(uuid, uuid, text, text, text) from public, anon, authenticated;
revoke all on function public.get_resume_context(uuid, uuid) from public, anon, authenticated;
revoke all on function public.record_customer_confirmation(uuid, uuid, integer) from public, anon, authenticated;
revoke all on function public.cancel_sumit_subscription(uuid, uuid, text, jsonb) from public, anon, authenticated;
revoke all on function public.enqueue_due_notices() from public, anon, authenticated;
revoke all on function public.claim_pending_notices(integer, interval) from public, anon, authenticated;
revoke all on function public.finish_notice(uuid, text, text) from public, anon, authenticated;
revoke all on function public.resolve_notice(uuid, text, uuid, text) from public, anon, authenticated;
revoke all on function public.claim_charge_attempt(uuid, uuid, text, integer, text, integer, timestamptz, timestamptz, timestamptz, text, boolean) from public, anon, authenticated;
revoke all on function public.apply_charge_outcome(uuid, text, text, text, text, text, text, jsonb, jsonb, text, boolean, text, uuid, text, boolean) from public, anon, authenticated;
grant execute on function public.replace_payment_method(uuid, uuid, text, text, text) to service_role;
grant execute on function public.get_resume_context(uuid, uuid) to service_role;
grant execute on function public.record_customer_confirmation(uuid, uuid, integer) to service_role;
grant execute on function public.cancel_sumit_subscription(uuid, uuid, text, jsonb) to service_role;
grant execute on function public.enqueue_due_notices() to service_role;
grant execute on function public.claim_pending_notices(integer, interval) to service_role;
grant execute on function public.finish_notice(uuid, text, text) to service_role;
grant execute on function public.resolve_notice(uuid, text, uuid, text) to service_role;
grant execute on function public.claim_charge_attempt(uuid, uuid, text, integer, text, integer, timestamptz, timestamptz, timestamptz, text, boolean) to service_role;
grant execute on function public.apply_charge_outcome(uuid, text, text, text, text, text, text, jsonb, jsonb, text, boolean, text, uuid, text, boolean) to service_role;
