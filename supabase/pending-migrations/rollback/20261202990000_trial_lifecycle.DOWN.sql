-- ROLLBACK of 20261202000000_trial_lifecycle.sql ONLY (it leaves the 2C migrations in place; their own rollbacks are the other files here).
-- *** NOT APPLIED. Kept outside the migrations folder on purpose, so it can never be applied by accident. ***
--
-- Removes the lifecycle job, the admin "handled" function and the trial_lifecycle table, and puts the outbox's kind list back.
-- DATA LOSS by design: which lifecycle steps were done, the "to contact" handling notes, and every trial notice in the outbox (they would no longer
-- fit the restored kind list) disappear. Content that was already purged is NOT restored by a rollback (it is gone). Take a backup first:
--   select * from trial_lifecycle; select * from billing_notices where kind like 'trial_%' or kind = 'owner_trial_followup';
-- Tested against a fresh local database (scripts/billing-db-test/trial-lifecycle.dbtest.ts, "the rollback").

drop function if exists public.attach_card_to_trial(uuid, uuid);
drop function if exists public.mark_trial_followup_handled(uuid, uuid, text);
drop function if exists public.run_trial_lifecycle(timestamptz);
drop table if exists public.trial_lifecycle;

delete from public.billing_notices where kind in ('trial_welcome', 'trial_payment_link', 'trial_moved_to_free', 'trial_purge_warning', 'owner_trial_followup');
alter table public.billing_notices drop constraint billing_notices_kind;
alter table public.billing_notices add constraint billing_notices_kind check (kind in ('charge_failed', 'grace_ended', 'subscription_canceled'));
