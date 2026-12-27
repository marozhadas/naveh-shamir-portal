-- SUMIT Stage 2C-2: the database foundation of automatic billing.  *** NOT APPLIED - prepared and tested on an isolated local database only. ***
--
-- What it adds (everything is ADDITIVE and OFF by default):
--   1. billing_settings            the kill switch (automatic billing OFF by default) and the caps
--   2. launch_price_ends_at        written ONCE per subscription (an insert trigger fills it; an update trigger keeps it immutable)
--   3. billing_charge_attempts     the ledger of charge attempts, written BEFORE any request to SUMIT; its unique indexes are what
--                                  make a double charge impossible (one open attempt per subscription, one paid attempt per cycle)
--   4. claim_charge_attempt()      the only way to open an attempt; re-validates every load-bearing rule UNDER A ROW LOCK
--      finish_charge_attempt(), abandon_charge_attempt(), sweep_stale_claims()   the attempt state machine
--   5. expire_due_trials()         REPLACED: identical to today while billing is off (and for every non-SUMIT subscription); while
--                                  billing is on it leaves a SUMIT trial that the charge runner owns alone for a short window
--   6. billing_transactions        three nullable columns (attempt, document id, document number)
-- Nothing here charges anything, calls anything or changes existing rows. Existing subscriptions keep their behaviour:
-- launch_price_ends_at is back-filled by the separate, guarded data-fix file (20261026010000_...MANUAL-DATA-FIX.sql).
-- Access: like the other billing tables, only service_role (no anon / authenticated, no PUBLIC).

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. billing_settings
-- ---------------------------------------------------------------------------------------------------------------------------------
create table public.billing_settings (
  id boolean primary key default true,
  automatic_billing_enabled boolean not null default false,
  pilot_only boolean not null default true,
  customer_failure_notices_ready boolean not null default false,
  max_charges_per_run integer not null default 10,
  max_amount_agorot integer not null default 200000,
  updated_at timestamptz not null default now(),
  constraint billing_settings_singleton check (id),
  constraint billing_settings_run_cap check (max_charges_per_run between 1 and 500),
  constraint billing_settings_amount_cap check (max_amount_agorot between 100 and 1000000)
);
comment on table public.billing_settings is 'Single row. automatic_billing_enabled is the kill switch (default false); a missing row means OFF. Production billing additionally requires customer_failure_notices_ready (policy H).';
insert into public.billing_settings default values;
create trigger billing_settings_set_updated_at before update on public.billing_settings for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. launch_price_ends_at: one calendar year after the trial started (Israel wall clock), written once, never changed
-- ---------------------------------------------------------------------------------------------------------------------------------
alter table public.business_subscriptions add column launch_price_ends_at timestamptz;

create function public.business_subscriptions_launch_end() returns trigger
language plpgsql
set search_path to 'public'
as $function$
begin
  if tg_op = 'INSERT' then
    if new.launch_price_ends_at is null and new.is_launch_price is true and new.trial_started_at is not null then
      new.launch_price_ends_at := ((new.trial_started_at at time zone 'Asia/Jerusalem') + interval '1 year') at time zone 'Asia/Jerusalem';
    end if;
  elsif old.launch_price_ends_at is not null and new.launch_price_ends_at is distinct from old.launch_price_ends_at then
    raise exception 'launch_price_ends_at is written once and cannot change' using errcode = 'check_violation';
  end if;
  return new;
end;
$function$;

create trigger business_subscriptions_launch_end
  before insert or update on public.business_subscriptions
  for each row execute function public.business_subscriptions_launch_end();

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. billing_charge_attempts
-- ---------------------------------------------------------------------------------------------------------------------------------
create table public.billing_charge_attempts (
  id uuid primary key default gen_random_uuid(),
  subscription_id uuid not null references public.business_subscriptions(id) on delete cascade,
  business_registration_id uuid not null references public.business_registrations(id) on delete cascade,
  provider text not null default 'sumit',
  environment text not null,
  run_id uuid not null,
  cycle_index integer not null,
  cycle_key text not null,
  attempt_no integer not null default 1,
  kind text not null,
  mode text not null default 'capture',
  amount_agorot integer not null,
  due_at timestamptz not null,
  period_start timestamptz not null,
  period_end timestamptz not null,
  after_customer_confirmation boolean not null default false,
  status text not null default 'claimed',
  claimed_at timestamptz not null default now(),
  finished_at timestamptz,
  provider_payment_id text,
  provider_document_id text,
  provider_status text,
  error text,
  resolved_by uuid,
  resolution_note text,
  created_at timestamptz not null default now(),
  constraint billing_charge_attempts_provider_check check (provider = 'sumit'),
  constraint billing_charge_attempts_environment_check check (environment in ('test', 'production')),
  constraint billing_charge_attempts_cycle_check check (cycle_index >= 0 and cycle_key = 'cycle-' || cycle_index::text),
  constraint billing_charge_attempts_attempt_no_check check (attempt_no >= 1),
  constraint billing_charge_attempts_kind_check check (kind in ('charge', 'renewal')),
  constraint billing_charge_attempts_mode_check check (mode in ('capture', 'authorise-only')),
  constraint billing_charge_attempts_amount_check check (amount_agorot > 0),
  constraint billing_charge_attempts_period_check check (period_end > period_start and due_at = period_start),
  constraint billing_charge_attempts_status_check check (status in ('claimed', 'succeeded', 'failed', 'uncertain', 'abandoned')),
  constraint billing_charge_attempts_finished_check check ((status = 'claimed') = (finished_at is null)),
  constraint billing_charge_attempts_paid_check check (status <> 'succeeded' or provider_payment_id is not null),
  constraint billing_charge_attempts_abandoned_check check (status <> 'abandoned' or (resolved_by is not null and char_length(btrim(coalesce(resolution_note, ''))) >= 10))
);
comment on table public.billing_charge_attempts is 'One row per charge attempt, inserted BEFORE the request to the provider. A claimed or uncertain attempt blocks its subscription until a person resolves it; nothing re-runs it automatically.';

create unique index billing_charge_attempts_cycle_attempt_uidx on public.billing_charge_attempts (subscription_id, cycle_key, attempt_no);
-- at most ONE open attempt per subscription: a claimed or an uncertain attempt blocks every further attempt
create unique index billing_charge_attempts_one_open_uidx on public.billing_charge_attempts (subscription_id) where status in ('claimed', 'uncertain');
-- a cycle can be paid only ONCE, whatever any code does
create unique index billing_charge_attempts_one_paid_cycle_uidx on public.billing_charge_attempts (subscription_id, cycle_key) where status = 'succeeded' and mode = 'capture';
create unique index billing_charge_attempts_payment_uidx on public.billing_charge_attempts (provider, provider_payment_id) where provider_payment_id is not null;
create index billing_charge_attempts_open_idx on public.billing_charge_attempts (claimed_at) where status in ('claimed', 'uncertain');
create index billing_charge_attempts_run_idx on public.billing_charge_attempts (run_id);

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 6. billing_transactions: the attempt it came from, and the document SUMIT issued (the id and number only - never the download link)
-- ---------------------------------------------------------------------------------------------------------------------------------
alter table public.billing_transactions
  add column attempt_id uuid references public.billing_charge_attempts(id) on delete set null,
  add column provider_document_id text,
  add column provider_document_number text;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 4. the attempt functions (service_role only; SECURITY DEFINER with a fixed search_path)
-- ---------------------------------------------------------------------------------------------------------------------------------

-- Opens a charge attempt for ONE subscription and ONE cycle, or refuses with a reason. The caller (the application) has already decided
-- with its own pure logic; this function re-checks everything that protects money while the subscription row is LOCKED, so two runs
-- (or two servers) can never both get an attempt for the same subscription.
create function public.claim_charge_attempt(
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

-- Records what happened to an attempt: claimed -> succeeded / failed / uncertain. An UNCERTAIN attempt is NOT resolved here: it is
-- resolved only by apply_charge_outcome (paid, with proof and a documented resolver) or abandon_charge_attempt (nothing was charged,
-- documented). Repeating the same final result is harmless. A paid result needs the provider's payment id.
create function public.finish_charge_attempt(
  p_attempt_id uuid,
  p_status text,
  p_provider_payment_id text default null,
  p_provider_document_id text default null,
  p_provider_status text default null,
  p_error text default null
) returns public.billing_charge_attempts
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_attempt public.billing_charge_attempts;
begin
  if p_status is null or p_status not in ('succeeded', 'failed', 'uncertain') then raise exception 'invalid final status' using errcode = '22023'; end if;
  if p_status = 'succeeded' and (p_provider_payment_id is null or btrim(p_provider_payment_id) = '') then raise exception 'a paid result needs the provider payment id' using errcode = '22023'; end if;

  select * into v_attempt from public.billing_charge_attempts where id = p_attempt_id for update;
  if not found then raise exception 'attempt not found' using errcode = 'no_data_found'; end if;

  if v_attempt.status = p_status and (p_status <> 'succeeded' or v_attempt.provider_payment_id is not distinct from p_provider_payment_id) then
    return v_attempt; -- the same result again
  end if;
  if v_attempt.status <> 'claimed' then
    raise exception 'invalid transition from % to %', v_attempt.status, p_status using errcode = 'check_violation';
  end if;

  update public.billing_charge_attempts
     set status = p_status,
         finished_at = coalesce(finished_at, now()),
         provider_payment_id = coalesce(p_provider_payment_id, provider_payment_id),
         provider_document_id = coalesce(p_provider_document_id, provider_document_id),
         provider_status = left(coalesce(p_provider_status, provider_status), 120),
         error = left(coalesce(p_error, error), 300)
   where id = p_attempt_id
   returning * into v_attempt;
  return v_attempt;
end;
$function$;

-- A PERSON confirms (after looking at SUMIT) that nothing was charged: only this releases a claimed / uncertain attempt.
create function public.abandon_charge_attempt(p_attempt_id uuid, p_resolved_by uuid, p_note text)
returns public.billing_charge_attempts
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_attempt public.billing_charge_attempts;
begin
  if p_resolved_by is null then raise exception 'who resolved it is required' using errcode = '22023'; end if;
  if char_length(btrim(coalesce(p_note, ''))) < 10 then raise exception 'a resolution note of at least 10 characters is required' using errcode = '22023'; end if;
  select * into v_attempt from public.billing_charge_attempts where id = p_attempt_id for update;
  if not found then raise exception 'attempt not found' using errcode = 'no_data_found'; end if;
  if v_attempt.status = 'abandoned' then return v_attempt; end if;
  if v_attempt.status not in ('claimed', 'uncertain') then raise exception 'only a claimed or uncertain attempt can be abandoned' using errcode = 'check_violation'; end if;
  update public.billing_charge_attempts
     set status = 'abandoned', finished_at = coalesce(finished_at, now()), resolved_by = p_resolved_by, resolution_note = left(btrim(p_note), 500)
   where id = p_attempt_id
   returning * into v_attempt;
  return v_attempt;
end;
$function$;

-- A claim that never finished (the run died) may have sent a request: it becomes UNCERTAIN - never free, never re-run.
create function public.sweep_stale_claims(p_lease interval)
returns integer
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_count integer;
begin
  if p_lease is null or p_lease < interval '1 minute' then raise exception 'the lease must be at least one minute' using errcode = '22023'; end if;
  update public.billing_charge_attempts
     set status = 'uncertain', finished_at = now(), error = 'stale claim: the run did not finish; a request may have been sent'
   where status = 'claimed' and claimed_at <= now() - p_lease;
  get diagnostics v_count = row_count;
  return v_count;
end;
$function$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 5. expire_due_trials(): REPLACED. Today's rule is kept exactly:
--      a trialing subscription expires at trial_ends_at (+3 days when it has a provider subscription id).
--    New, only while automatic billing is ON: a SUMIT trial that the charge runner is responsible for is NOT expired by this job for
--    3 days after its trial ends (the runner is about to charge it), or at all while one of its attempts is open (claimed / uncertain -
--    we may have been paid). "Responsible" = approved business, not cancelled, a saved SUMIT card, and inside the pilot when the pilot
--    is on. Anything else (and EVERYTHING while billing is off) expires exactly as before, so no subscription is left without handling.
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
begin
  select automatic_billing_enabled, pilot_only into v_on, v_pilot_only from public.billing_settings limit 1;
  v_on := coalesce(v_on, false);
  v_pilot_only := coalesce(v_pilot_only, true);

  with updated as (
    update public.business_subscriptions s
    set status = 'expired'
    where s.status = 'trialing' and s.trial_ends_at is not null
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
          s.trial_ends_at + interval '3 days' > now()
          or exists (select 1 from public.billing_charge_attempts a where a.subscription_id = s.id and a.status in ('claimed', 'uncertain'))
        ),
        false
      )
    returning s.business_registration_id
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
-- Access: like the other billing tables - service_role only.
-- ---------------------------------------------------------------------------------------------------------------------------------
alter table public.billing_settings enable row level security;
alter table public.billing_charge_attempts enable row level security;
revoke all on table public.billing_settings from public, anon, authenticated;
revoke all on table public.billing_charge_attempts from public, anon, authenticated;
grant select, insert, update on table public.billing_settings to service_role;
grant select, insert, update on table public.billing_charge_attempts to service_role;

revoke all on function public.claim_charge_attempt(uuid, uuid, text, integer, text, integer, timestamptz, timestamptz, timestamptz, text, boolean) from public, anon, authenticated;
revoke all on function public.finish_charge_attempt(uuid, text, text, text, text, text) from public, anon, authenticated;
revoke all on function public.abandon_charge_attempt(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.sweep_stale_claims(interval) from public, anon, authenticated;
revoke all on function public.business_subscriptions_launch_end() from public, anon, authenticated;
grant execute on function public.claim_charge_attempt(uuid, uuid, text, integer, text, integer, timestamptz, timestamptz, timestamptz, text, boolean) to service_role;
grant execute on function public.finish_charge_attempt(uuid, text, text, text, text, text) to service_role;
grant execute on function public.abandon_charge_attempt(uuid, uuid, text) to service_role;
grant execute on function public.sweep_stale_claims(interval) to service_role;
