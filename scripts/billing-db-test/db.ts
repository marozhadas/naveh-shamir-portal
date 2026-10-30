import { Client, Pool } from "pg";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { assertLocalTestDatabase, withDatabaseName } from "./guard";
import { errorSummary, logDiagnostic, snapshotActivity } from "./diagnostics";

export const ROOT = path.resolve(__dirname, "..", "..");
export const BASELINE_SQL = path.join(__dirname, "baseline.sql");
export const FOUNDATION_SQL = path.join(ROOT, "supabase", "pending-migrations", "20261026000000_billing_automation_foundation.sql");
export const RUNNER_SQL = path.join(ROOT, "supabase", "pending-migrations", "20261027000000_billing_runner_foundation.sql");
export const CUSTOMER_FLOWS_SQL = path.join(ROOT, "supabase", "pending-migrations", "20261028000000_billing_customer_flows.sql");
export const DATA_FIX_SQL = path.join(ROOT, "supabase", "pending-migrations", "20261026010000_backfill_launch_price_ends_at.MANUAL-DATA-FIX.sql");

export const read = (file: string) => readFileSync(file, "utf8");

export type Isolated = { url: string; name: string; pool: Pool; connect: () => Promise<Client>; drop: () => Promise<void> };

type Entry = { url: string; name: string; base: URL };
/** Every database this test file created, and the ones that are free to be handed out again. */
const created: Entry[] = [];
const free: Entry[] = [];

/**
 * Empties a database back to the state right after the migrations (every table of the public and auth schemas emptied, the sequences
 * restarted, the settings row recreated with its defaults), after ending every other session on it. A fresh DATABASE per test cost two
 * forced checkpoints each (CREATE and DROP): on this Windows machine they sometimes stalled the whole server for a minute or more
 * (see output/diagnostics.log, "slow-test-snapshot": the drop waiting on CheckpointDone). A reset is a TRUNCATE.
 */
async function resetDatabase(url: string): Promise<void> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("select pg_terminate_backend(pid) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()");
    await client.query(`do $$
      declare tables text;
      begin
        select string_agg(format('%I.%I', schemaname, tablename), ', ') into tables from pg_tables where schemaname in ('public', 'auth');
        if tables is not null then execute 'truncate table ' || tables || ' restart identity cascade'; end if;
      end $$`);
    await client.query("insert into public.billing_settings default values");
  } finally {
    await client.end();
  }
}

/** Drops every database this test file created (called once, when the file is done). */
export async function dropAllIsolatedDatabases(): Promise<void> {
  const entries = created.splice(0, created.length);
  free.length = 0;
  if (entries.length === 0) return;
  const dropper = new Client({ connectionString: entries[0].base.toString() });
  await dropper.connect();
  try {
    for (const entry of entries) await dropper.query(`drop database if exists ${entry.name} with (force)`);
  } finally {
    await dropper.end();
  }
}

function handle(entry: Entry): Isolated {
  const pool = new Pool({ connectionString: entry.url, max: 40 });
  return {
    url: entry.url,
    name: entry.name,
    pool,
    connect: async () => {
      const client = new Client({ connectionString: entry.url });
      await client.connect();
      return client;
    },
    // not dropped: it is emptied and handed out again by the next createIsolatedDatabase of this file
    drop: async () => {
      await pool.end();
      free.push(entry);
    },
  };
}

/** A throw-away database on the LOCAL server, with the baseline subset of the live schema and the three migrations applied, and EMPTY (a fresh one, or a reset one of this file). */
export async function createIsolatedDatabase(adminUrl: string | undefined): Promise<Isolated> {
  const base = assertLocalTestDatabase(adminUrl);
  const reusable = free.pop();
  if (reusable) {
    await resetDatabase(reusable.url);
    return handle(reusable);
  }
  const name = `billing_test_${randomBytes(5).toString("hex")}`;
  const admin = new Client({ connectionString: base.toString() });
  await admin.connect();
  // CREATE DATABASE copies template1 and fails with 55006 while another session (for example the previous test database being dropped) still holds it: wait and try again
  for (let attempt = 1; ; attempt += 1) {
    try {
      // UTF8 explicitly: the notes of a resolution are Hebrew, whatever default encoding the local server was initialised with
      await admin.query(`create database ${name} template template0 encoding 'UTF8' lc_collate 'C' lc_ctype 'C'`);
      if (attempt > 1) logDiagnostic("create-database-recovered", { database: name, attempts: attempt });
      break;
    } catch (error) {
      const retryable = (error as { code?: string }).code === "55006" && attempt < 20;
      logDiagnostic(retryable ? "create-database-retry" : "create-database-failed", { database: name, attempt, ...errorSummary(error), activity: await snapshotActivity(admin) });
      if (!retryable) {
        await admin.end().catch(() => undefined);
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  await admin.end();

  const url = withDatabaseName(base, name);
  assertLocalTestDatabase(url);
  const setup = new Client({ connectionString: url });
  await setup.connect();
  try {
    await setup.query(read(BASELINE_SQL));
    await setup.query(read(FOUNDATION_SQL));
    await setup.query(read(RUNNER_SQL));
    await setup.query(read(CUSTOMER_FLOWS_SQL));
  } catch (error) {
    logDiagnostic("migration-setup-failed", { database: name, ...errorSummary(error) });
    throw error;
  } finally {
    await setup.end();
  }

  const entry: Entry = { url, name, base };
  created.push(entry);
  return handle(entry);
}

export type Queryable = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> };

let counter = 0;
export type SeedOptions = {
  provider?: string | null;
  status?: string;
  /** days from now until the trial ends (negative = already over) */
  endsInDays?: number;
  card?: boolean;
  billingTest?: boolean;
  launch?: boolean;
  priceIls?: number;
  trialStartedAt?: string | null;
  registrationStatus?: string;
};

/** One user + approved registration + (optionally) a saved SUMIT card + a subscription. */
export async function seed(db: Queryable, o: SeedOptions = {}) {
  const { provider = "sumit", status = "trialing", endsInDays = -1, card = true, billingTest = true, launch = true, priceIls = 39, trialStartedAt = null, registrationStatus = "approved" } = o;
  const n = (counter += 1);
  const user = (await db.query("insert into auth.users default values returning id")).rows[0].id as string;
  const reg = (await db.query("insert into public.business_registrations (owner_id, slug, status, billing_test_enabled) values ($1, $2, $3, $4) returning id", [user, `biz-${Date.now()}-${n}`, registrationStatus, billingTest])).rows[0].id as string;
  if (card) await db.query("insert into public.billing_payment_methods (business_registration_id, owner_id, provider, provider_customer_id, card_mask) values ($1, $2, 'sumit', '2503329106', 'XXXXXXXXXXXX0772')", [reg, user]);
  const sub = (
    await db.query(
      `insert into public.business_subscriptions (business_registration_id, owner_id, plan_id, status, trial_started_at, trial_ends_at, next_billing_at, billing_interval, price_amount_ils, price_version, is_launch_price, payment_provider, offer_code, trial_days)
       values ($1, $2, 'plus', $3, coalesce($4::timestamptz, now() - interval '31 days'), now() + ($5 || ' days')::interval, case when $8::text = 'sumit' then now() + ($5 || ' days')::interval else null end, 'monthly', $6, 'launch-2026', $7, $8, 'launch_standard', 30) returning id`,
      [reg, user, status, trialStartedAt, String(endsInDays), priceIls, launch, provider],
    )
  ).rows[0].id as string;
  return { user, reg, sub };
}

export type ClaimOptions = { run?: string; env?: string; cycle?: number; kind?: string; amount?: number; due?: string; start?: string; end?: string; mode?: string; confirm?: boolean };

const iso = (daysFromNow: number) => new Date(Date.now() + daysFromNow * 86_400_000).toISOString();

/** Calls claim_charge_attempt for a charge that is due (by default: due yesterday, period running for the next 29 days). */
export async function claim(db: Queryable, sub: string, o: ClaimOptions = {}): Promise<{ attempt_id: string | null; refused_reason: string | null }> {
  const due = o.due ?? iso(-1);
  const result = await db.query("select * from public.claim_charge_attempt($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)", [
    sub,
    o.run ?? cryptoRandomUuid(),
    o.env ?? "test",
    o.cycle ?? 0,
    o.kind ?? "charge",
    o.amount ?? 3900,
    due,
    o.start ?? due,
    o.end ?? iso(29),
    o.mode ?? "capture",
    o.confirm ?? false,
  ]);
  return result.rows[0] as { attempt_id: string | null; refused_reason: string | null };
}

/**
 * The due date and the period start of a claim. They must be the SAME instant (the database refuses a claim whose due date differs from the
 * start of its period): computing them with two separate `new Date(Date.now() - ...)` calls differs by a millisecond every now and then,
 * which made a test refuse its own claim at random. Always take both from here.
 */
export function dueWindow(msAgo = 86_400_000): { dueAt: Date; periodStart: Date } {
  const at = new Date(Date.now() - msAgo);
  return { dueAt: at, periodStart: at };
}

export function cryptoRandomUuid(): string {
  return globalThis.crypto.randomUUID();
}
