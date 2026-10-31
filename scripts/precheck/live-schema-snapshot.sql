-- READ ONLY. The pre-migration reconciliation of the LIVE database: one query, one JSON document, nothing written, no row data (only
-- structure, one function body hash and aggregate counts). Run it against the live database, save the output as live-snapshot.json and
-- compare it with scripts/precheck/expected-live-schema.json using scripts/precheck/compare.mjs (the comparison is also unit-tested).
-- It is safe to run inside "begin read only; ... rollback;" (the local test does exactly that).

with touched(name) as (
  values ('business_subscriptions'), ('billing_transactions'), ('billing_payment_methods'), ('business_registrations'), ('business_events_log'), ('billing_events')
),
cols as (
  select table_name as t, jsonb_agg(jsonb_build_object('column', column_name, 'type', data_type, 'nullable', is_nullable) order by column_name) as v
    from information_schema.columns
   where table_schema = 'public' and table_name in (select name from touched)
   group by table_name
),
cons as (
  select conrelid::regclass::text as t, jsonb_agg(jsonb_build_object('name', conname, 'def', pg_get_constraintdef(oid)) order by conname) as v
    from pg_constraint
   where connamespace = 'public'::regnamespace and contype <> 'n' and conrelid::regclass::text in (select name from touched) -- not-null markers exist as constraints only from PG 18; the columns already say nullable or not
   group by 1
),
idx as (
  select tablename::text as t, jsonb_agg(jsonb_build_object('name', indexname, 'def', indexdef) order by indexname) as v
    from pg_indexes
   where schemaname = 'public' and tablename in (select name from touched)
   group by 1
),
trg as (
  select tgrelid::regclass::text as t, jsonb_agg(tgname order by tgname) as v
    from pg_trigger
   where not tgisinternal and tgrelid::regclass::text in (select name from touched)
   group by 1
),
rls as (
  select relname::text as t, relrowsecurity as v
    from pg_class
   where relnamespace = 'public'::regnamespace and relkind = 'r' and relname in (select name from touched)
),
fns as (
  -- the ONE function the package replaces: its body hash must be the one the rollback restores
  select proname::text as t, jsonb_build_object('bodyMd5', md5(prosrc), 'securityDefiner', prosecdef, 'config', coalesce(proconfig::text, '')) as v
    from pg_proc
   where pronamespace = 'public'::regnamespace and proname = 'expire_due_trials'
)
select jsonb_build_object(
  'postgresMajor', (current_setting('server_version_num')::int / 10000),
  'tables', (select coalesce(jsonb_object_agg(t, v), '{}'::jsonb) from cols),
  'constraints', (select coalesce(jsonb_object_agg(t, v), '{}'::jsonb) from cons),
  'indexes', (select coalesce(jsonb_object_agg(t, v), '{}'::jsonb) from idx),
  'triggers', (select coalesce(jsonb_object_agg(t, v), '{}'::jsonb) from trg),
  'rowLevelSecurity', (select coalesce(jsonb_object_agg(t, v), '{}'::jsonb) from rls),
  'functions', (select coalesce(jsonb_object_agg(t, v), '{}'::jsonb) from fns),
  'allPublicTables', (select coalesce(jsonb_agg(relname order by relname), '[]'::jsonb) from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r'),
  'allPublicFunctions', (select coalesce(jsonb_agg(distinct proname order by proname), '[]'::jsonb) from pg_proc where pronamespace = 'public'::regnamespace),
  -- aggregates only: which subscriptions exist per provider and status (no ids, no names)
  'subscriptionCounts', (select coalesce(jsonb_agg(jsonb_build_object('provider', payment_provider, 'status', status, 'count', n) order by payment_provider nulls first, status), '[]'::jsonb)
                           from (select payment_provider, status, count(*) as n from public.business_subscriptions group by 1, 2) x),
  -- the rows the guarded back-fill is about to fill (launch snapshots with a start): the number the back-fill must be told
  'launchRowsWithStart', (select count(*) from public.business_subscriptions where is_launch_price is true and trial_started_at is not null)
) as snapshot;
