# Isolated database tests for the billing foundation (Stage 2C-2)

These tests run `supabase/pending-migrations/20261026000000_billing_automation_foundation.sql` (and the data-fix file) against a
**throw-away database on a Postgres running on this machine**. They never touch the live Supabase project, which is shared with the live
site. `guard.ts` refuses any host that is not `localhost` / `127.0.0.1` / `::1`.

## What is tested
Three files: `billing-foundation.dbtest.ts` (the 2C-2 migration), `billing-runner.dbtest.ts` (2C-3: the runner, the atomic outcome, crashes, dry runs, reconciliation - against a MOCK of SUMIT, never the real one) and `billing-rollback.dbtest.ts` (UP then DOWN equals the baseline).

- the kill switch (off by default, a missing row means off, production needs `customer_failure_notices_ready`);
- the claim function's rules under a row lock, and real parallel runs (25 connections on one subscription, three runners over 30,
  the run cap, re-claim races) - exactly one attempt, never two;
- uncertain / stale claims block until a person abandons them; one paid attempt per cycle; one attempt per provider payment id;
- permissions (`anon`, `authenticated` denied everywhere; `service_role` allowed);
- `expire_due_trials()`: identical to the previous live function while billing is off (24-row matrix), and never leaves a SUMIT trial
  unhandled when billing is on;
- `launch_price_ends_at` (insert trigger, immutability, equality with the application's calendar rule) and the guarded back-fill;
- existing inserts / columns keep working.

`baseline.sql` is a subset of the live schema (read from the live database read-only) plus the Supabase role conventions.

## Run it
1. Start a local Postgres (Docker Desktop must be running):
   ```bash
   docker run --rm -d --name billing-test-pg -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:55432:5432 postgres:17
   ```
2. Point the tests at it (PowerShell) and run:
   ```powershell
   $env:TEST_DATABASE_URL = "postgres://postgres:postgres@127.0.0.1:55432/postgres"
   npm run billing:db-test
   ```
3. Stop it: `docker stop billing-test-pg` (the container and every test database vanish with it).

Without `TEST_DATABASE_URL` the suite is skipped; `npm test` never runs it (only the guard's own unit test).
Cost: none (a local container). A hosted Supabase branch would cost 0.01344 USD per hour and is NOT needed.

## Failure logs (to diagnose flaky runs)
Every run writes a JSON report, and every failed test and every retry or failure of `CREATE DATABASE` is appended as one JSON line to `scripts/billing-db-test/output/diagnostics.log` - together with a snapshot of the sessions connected to the local test server (database, state, wait event, the first 120 characters of the running statement; never a connection string). The `output/` folder is git-ignored and local only. If a run is flaky, read `diagnostics.log` first: `create-database-retry` entries mean another session still held `template1`; `test-failed` entries carry the error and stack.

The test databases are created as UTF8 explicitly (the resolution notes are Hebrew), whatever encoding the local server was initialised with.

## Files
- `billing-foundation.dbtest.ts` - the 2C-2 foundation (claim rules, ledger, triggers, access).
- `billing-runner.dbtest.ts` - the 2C-3 runner, atomic outcome, reconciliation, documented resolution (policies I and J).
- `billing-customer.dbtest.ts` - the 2C-4 customer flows (replace card, confirmed resume, cancel, notice outbox, the scheduler endpoint with its notice step).
- `billing-rollback.dbtest.ts` - UP (all three migrations) then DOWN (customer flows, then the foundation) restores each earlier schema exactly.
- `pg-store.ts`, `pg-customer-store.ts`, `mock-provider.ts` - the stores over a direct connection and the mock of SUMIT.
- Never run two copies of the suite against the same local server at once (they share the server and one run's cleanup breaks the other).

## One database per test FILE, emptied between tests
Creating and dropping a database per test made the whole local server stall (every CREATE / DROP DATABASE forces a checkpoint; on a busy Windows machine the drop sometimes waited on "CheckpointDone" for a minute or more - recorded by the watchdog in `output/diagnostics.log` as "slow-test-snapshot"). Now each test file creates its databases once, a test gets a database that was EMPTIED (every table of the public and auth schemas truncated, sequences restarted, the settings row recreated, other sessions ended), and the databases are dropped once when the file is done. The full suite went from ~2 minutes with a stall to ~25 seconds.
