-- DATA FIX, not a schema migration. *** NOT APPLIED. Run it ONCE, by hand, only AFTER 20261026000000_billing_automation_foundation.sql. ***
--
-- Purpose: give the subscriptions that already exist a launch_price_ends_at, computed from their ORIGINAL trial_started_at - one calendar
-- year later, same Israel wall-clock time (the same rule the insert trigger uses for new subscriptions). It never uses today's date, so
-- nobody's launch price is restarted; a subscription whose launch year already ended simply gets a date in the past (its next charge would
-- then be held as "price after the launch year not defined", see docs/sumit-stage-2c-plan.md).
--
-- Safety:
--   * only rows with is_launch_price = true, a trial_started_at and NO launch_price_ends_at are touched; a value that exists is NEVER
--     overwritten (and the table's trigger refuses any change of a non-null value anyway);
--   * trial_started_at, the price snapshot, the status and every other column are untouched (the existing updated_at trigger will move
--     updated_at on those rows - expected);
--   * the block aborts (nothing is written) unless the number of rows equals the count you read in STEP 1;
--   * one transaction (a DO block): any failed check undoes everything.
--
-- STEP 1 - read-only preview. Run it, read the rows and the count, and look at the column "launch_year_already_over":
select
  id,
  business_registration_id,
  payment_provider,
  status,
  trial_started_at,
  ((trial_started_at at time zone 'Asia/Jerusalem') + interval '1 year') at time zone 'Asia/Jerusalem' as would_end,
  (((trial_started_at at time zone 'Asia/Jerusalem') + interval '1 year') at time zone 'Asia/Jerusalem') <= now() as launch_year_already_over
from public.business_subscriptions
where is_launch_price is true and trial_started_at is not null and launch_price_ends_at is null
order by trial_started_at;

-- STEP 2 - the guarded update. Replace the -1 after the marker with the exact row count from step 1, then run the block.
do $$
declare
  v_expected integer := /*EXPECTED_COUNT*/ -1;
  n integer;
  v_bad integer;
begin
  if v_expected < 0 then raise exception 'ABORT: set v_expected to the row count of the preview'; end if;

  select count(*) into n from public.business_subscriptions where is_launch_price is true and trial_started_at is not null and launch_price_ends_at is null;
  if n <> v_expected then raise exception 'ABORT: the preview said % rows, found %', v_expected, n; end if;

  with updated as (
    update public.business_subscriptions
       set launch_price_ends_at = ((trial_started_at at time zone 'Asia/Jerusalem') + interval '1 year') at time zone 'Asia/Jerusalem'
     where is_launch_price is true and trial_started_at is not null and launch_price_ends_at is null
    returning trial_started_at, launch_price_ends_at
  )
  select count(*), count(*) filter (where launch_price_ends_at is distinct from (((trial_started_at at time zone 'Asia/Jerusalem') + interval '1 year') at time zone 'Asia/Jerusalem'))
    into n, v_bad
    from updated;
  if n <> v_expected then raise exception 'ABORT: updated % rows, expected %', n, v_expected; end if;
  -- every row that was just written holds exactly the date derived from its own original start (existing values are not part of this check)
  if v_bad <> 0 then raise exception 'ABORT: % rows do not match the rule', v_bad; end if;
end $$;

-- STEP 3 - read-only check afterwards (no row should be left without a date, and none may be older than its own start + 1 year):
select count(*) filter (where launch_price_ends_at is null and is_launch_price is true and trial_started_at is not null) as still_missing,
       count(*) filter (where launch_price_ends_at is not null) as with_date
from public.business_subscriptions;
