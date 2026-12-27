-- ROLLBACK of 20261026000000_billing_automation_foundation.sql + 20261027000000_billing_runner_foundation.sql (run BOTH as one unit).
-- *** NOT APPLIED. Kept outside the migrations folder on purpose, so it can never be applied by accident. ***
--
-- It puts the database back to its state before Stage 2C: the previous expire_due_trials() (the function that was live before, byte for
-- byte), no new triggers, functions, tables or columns. DATA LOSS by design: the attempt ledger, the settings row, the
-- launch_price_ends_at values and the document columns of billing_transactions disappear. Take a backup of these first if anything has
-- been recorded:  select * from billing_charge_attempts; select * from billing_settings;  and the three new billing_transactions columns.
-- Tested against a fresh local database: after UP and DOWN the schema equals the baseline (scripts/billing-db-test, "the rollback").

-- the job as it was before Stage 2C
create or replace function public.expire_due_trials() returns integer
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

drop trigger if exists billing_transactions_no_dry_run on public.billing_transactions;
drop function if exists public.billing_transactions_no_dry_run();

drop function if exists public.apply_charge_outcome(uuid, text, text, text, text, text, text, jsonb, jsonb, text, boolean, text, uuid, text, boolean);
drop function if exists public.get_charge_attempt(uuid);
drop function if exists public.record_reconciliation(uuid, text, text, text);
drop function if exists public.escalate_uncertain_attempts();
drop function if exists public.list_open_attempts();
drop function if exists public.record_attention_event(text, text, uuid, uuid, text, jsonb);
drop function if exists public.list_charge_candidates(integer);
drop function if exists public.record_provider_answer(uuid, text, text, text, boolean, integer);
drop function if exists public.mark_request_sent(uuid);
drop function if exists public.sweep_stale_claims(interval);
drop function if exists public.abandon_charge_attempt(uuid, uuid, text);
drop function if exists public.finish_charge_attempt(uuid, text, text, text, text, text);
drop function if exists public.claim_charge_attempt(uuid, uuid, text, integer, text, integer, timestamptz, timestamptz, timestamptz, text, boolean);

alter table public.billing_transactions drop column if exists attempt_id, drop column if exists provider_document_id, drop column if exists provider_document_number;
drop table if exists public.billing_charge_attempts;

drop trigger if exists business_subscriptions_launch_end on public.business_subscriptions;
drop function if exists public.business_subscriptions_launch_end();
alter table public.business_subscriptions drop column if exists launch_price_ends_at;

drop trigger if exists billing_settings_set_updated_at on public.billing_settings;
drop table if exists public.billing_settings;
