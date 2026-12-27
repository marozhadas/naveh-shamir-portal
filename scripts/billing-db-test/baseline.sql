-- A SUBSET of the live schema, for the ISOLATED local test database only. Never applied anywhere else.
-- It reproduces what the 2C-2 migration touches (columns, constraints, indexes, grants and the functions as they are TODAY, read from the
-- live database read-only), plus the Supabase conventions the migration relies on (the roles, auth.users, and default privileges that
-- hand every new table and function to anon / authenticated / service_role - which the migration must then revoke).

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
end $$;

grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;

create schema if not exists auth;
create table auth.users (id uuid primary key default gen_random_uuid());

create function public.set_updated_at() returns trigger
language plpgsql
set search_path to 'public'
as $function$
begin
  new.updated_at = now();
  return new;
end;
$function$;

create table public.business_registrations (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid references auth.users(id),
  slug text not null unique,
  business_name text not null default 'test business',
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  plan_tier text not null default 'plus',
  active_plan_id text not null default 'basic',
  billing_test_enabled boolean not null default false,
  created_at timestamptz not null default now()
);
alter table public.business_registrations enable row level security;

create table public.business_subscriptions (
  id uuid primary key default gen_random_uuid(),
  business_registration_id uuid not null references public.business_registrations(id) on delete cascade,
  owner_id uuid not null references auth.users(id),
  plan_id text not null,
  status text not null,
  trial_started_at timestamptz,
  trial_ends_at timestamptz,
  current_period_started_at timestamptz,
  current_period_ends_at timestamptz,
  cancel_at_period_end boolean not null default false,
  canceled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  billing_interval text,
  price_amount_ils integer,
  price_version text,
  is_launch_price boolean,
  payment_failed_at timestamptz,
  grace_period_ends_at timestamptz,
  offer_code text,
  trial_days integer,
  payment_provider text,
  provider_subscription_id text,
  provider_last_transaction_id text,
  last_payment_succeeded_at timestamptz,
  last_payment_failed_at timestamptz,
  next_billing_at timestamptz,
  payment_failure_reason text,
  constraint business_subscriptions_billing_interval_check check (billing_interval = any (array['monthly', 'yearly'])),
  constraint business_subscriptions_business_registration_id_key unique (business_registration_id),
  constraint business_subscriptions_offer_code_check check (offer_code is null or offer_code = any (array['launch_standard', 'pilot_2026'])),
  constraint business_subscriptions_payment_provider_check check (payment_provider is null or payment_provider = any (array['payme', 'sumit'])),
  constraint business_subscriptions_price_amount_ils_check check (price_amount_ils is null or price_amount_ils >= 0),
  constraint business_subscriptions_status_check check (status = any (array['trialing', 'active', 'past-due', 'grace-period', 'canceled', 'expired', 'paused'])),
  constraint business_subscriptions_trial_days_check check (trial_days is null or trial_days > 0)
);
create unique index business_subscriptions_provider_subscription_uidx on public.business_subscriptions (payment_provider, provider_subscription_id) where provider_subscription_id is not null;
create index business_subscriptions_status_idx on public.business_subscriptions (status);
alter table public.business_subscriptions enable row level security;
create trigger business_subscriptions_set_updated_at before update on public.business_subscriptions for each row execute function public.set_updated_at();

create table public.billing_payment_methods (
  id uuid primary key default gen_random_uuid(),
  business_registration_id uuid not null unique references public.business_registrations(id) on delete cascade,
  owner_id uuid not null, -- NOT NULL in the live database (found by the read-only reconciliation on 2026-11-06)
  provider text not null check (provider in ('payme', 'sumit')),
  provider_token text,
  card_mask text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  provider_customer_id text,
  provider_payment_method_id text
);
alter table public.billing_payment_methods enable row level security;
revoke all on table public.billing_payment_methods from anon, authenticated;

create table public.billing_transactions (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  provider_transaction_id text not null,
  business_registration_id uuid,
  business_name text,
  subscription_id uuid,
  kind text not null,
  status text not null,
  amount_agorot integer not null,
  currency text not null default 'ILS',
  plan_id text,
  billing_interval text,
  offer_code text,
  occurred_at timestamptz not null,
  failure_reason text,
  provider_status text,
  created_at timestamptz not null default now(),
  provider_payment_id text,
  constraint billing_transactions_amount_agorot_check check (amount_agorot >= 0),
  constraint billing_transactions_billing_interval_check check (billing_interval is null or billing_interval = any (array['monthly', 'yearly'])),
  constraint billing_transactions_kind_check check (kind = any (array['charge', 'renewal', 'failed', 'refund'])),
  constraint billing_transactions_provider_check check (provider = any (array['payme', 'sumit'])),
  constraint billing_transactions_provider_payment_key unique (provider, provider_payment_id),
  constraint billing_transactions_provider_provider_transaction_id_key unique (provider, provider_transaction_id),
  constraint billing_transactions_status_check check (status = any (array['succeeded', 'failed', 'pending', 'refunded']))
);
alter table public.billing_transactions enable row level security;
revoke all on table public.billing_transactions from anon, authenticated;

create table public.billing_events (
  id uuid primary key default gen_random_uuid(),
  provider text not null check (provider in ('payme', 'sumit')),
  provider_event_id text not null,
  event_type text not null,
  business_registration_id uuid,
  subscription_id uuid,
  provider_subscription_id text,
  status text not null check (status in ('received', 'processed', 'failed', 'ignored')),
  error text,
  summary jsonb not null default '{}'::jsonb,
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  unique (provider, provider_event_id)
);
alter table public.billing_events enable row level security;
revoke all on table public.billing_events from anon, authenticated;

create table public.business_events_log (
  id uuid primary key default gen_random_uuid(),
  business_registration_id uuid references public.business_registrations(id) on delete cascade, -- nullable in the live database (found by the same reconciliation)
  event_type text not null,
  actor_id uuid,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint business_events_log_event_type_check check (event_type = any (array['ownership_claimed', 'trial_started', 'trial_expiring_soon', 'trial_expired', 'subscription_activated', 'payment_method_added', 'payment_failed', 'payment_recovered', 'grace_period_ended', 'subscription_canceled']))
);
alter table public.business_events_log enable row level security;

-- the job as it is in the live database TODAY ...
create function public.expire_due_trials() returns integer
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  expired_count integer;
begin
  with updated as (
    update public.business_subscriptions
    set status = 'expired'
    where status = 'trialing' and trial_ends_at is not null
      and trial_ends_at + (case when provider_subscription_id is not null then interval '3 days' else interval '0' end) <= now()
    returning business_registration_id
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
revoke all on function public.expire_due_trials() from public, anon, authenticated;
grant execute on function public.expire_due_trials() to service_role;

-- ... and a frozen copy of it, so the tests can prove the replacement behaves identically where it must
create function public.expire_due_trials_before_2c() returns integer
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  expired_count integer;
begin
  with updated as (
    update public.business_subscriptions
    set status = 'expired'
    where status = 'trialing' and trial_ends_at is not null
      and trial_ends_at + (case when provider_subscription_id is not null then interval '3 days' else interval '0' end) <= now()
    returning business_registration_id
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
