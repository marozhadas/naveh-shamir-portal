import { describe, expect, it } from "vitest";
import { Client } from "pg";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { compareSnapshots, newObjectsFromInventory } from "../precheck/compare.mjs";
import { buildInventory } from "../inventory/migration-inventory.mjs";
import { BASELINE_SQL, CUSTOMER_FLOWS_SQL, FOUNDATION_SQL, RUNNER_SQL, ROOT, read } from "./db";
import { assertLocalTestDatabase, withDatabaseName } from "./guard";
import { OUTPUT_DIR } from "./diagnostics";

/**
 * The pre-migration reconciliation, tested: the READ-ONLY snapshot query (scripts/precheck/live-schema-snapshot.sql) is run on a database that has
 * only the baseline (what the live database is believed to be), in a READ ONLY transaction; its output must match the committed expectation;
 * and the same query on a database that already has the package must be REFUSED by the comparison (a clean slate is a precondition).
 * (Skipped without TEST_DATABASE_URL.)
 */
const enabled = Boolean(process.env.TEST_DATABASE_URL);
const SNAPSHOT_SQL = path.join(ROOT, "scripts", "precheck", "live-schema-snapshot.sql");
const EXPECTED = path.join(ROOT, "scripts", "precheck", "expected-live-schema.json");
const STRUCTURE_KEYS = ["tables", "constraints", "indexes", "triggers", "rowLevelSecurity", "functions"] as const;

async function snapshotOf(client: Client) {
  await client.query("begin read only"); // the proof that the query writes nothing
  try {
    return (await client.query(read(SNAPSHOT_SQL))).rows[0].snapshot as Record<string, unknown>;
  } finally {
    await client.query("rollback");
  }
}

describe.skipIf(!enabled)("the pre-migration reconciliation of the live schema", () => {
  it("the read-only snapshot of the baseline equals the committed expectation; it is clean-slate; and after the package is applied the comparison REFUSES it", async () => {
    const base = assertLocalTestDatabase(process.env.TEST_DATABASE_URL);
    const admin = new Client({ connectionString: base.toString() });
    await admin.connect();
    const name = `billing_test_${randomBytes(5).toString("hex")}`;
    try {
      await admin.query(`create database ${name} template template0 encoding 'UTF8' lc_collate 'C' lc_ctype 'C'`);
      const client = new Client({ connectionString: withDatabaseName(base, name) });
      await client.connect();
      try {
        await client.query(read(BASELINE_SQL));
        const snapshot = await snapshotOf(client);

        // what the migrations were tested against, kept for the person who regenerates the expectation
        mkdirSync(OUTPUT_DIR, { recursive: true });
        const structure = { ...Object.fromEntries(STRUCTURE_KEYS.map((key) => [key, snapshot[key]])), requiredFunctions: ["set_updated_at"] };
        writeFileSync(path.join(OUTPUT_DIR, "last-baseline-snapshot.json"), JSON.stringify(structure, null, 2));

        const expected = JSON.parse(readFileSync(EXPECTED, "utf8"));
        expect(structure, "the committed expectation matches the baseline (regenerate it from output/last-baseline-snapshot.json if the baseline changed on purpose)").toEqual(expected);

        const newObjects = newObjectsFromInventory(buildInventory());
        const clean = compareSnapshots(expected, snapshot, newObjects);
        expect(clean.problems).toEqual([]);
        expect(clean.ok).toBe(true);
        expect(clean.launchRowsWithStart).toBe(0);

        // the snapshot contains structure and aggregates only: no row-level data, no ids
        expect(JSON.stringify(snapshot)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);

        // a live database that differs: a column gone, a function edited
        const broken = JSON.parse(JSON.stringify(snapshot));
        broken.tables.business_subscriptions = broken.tables.business_subscriptions.filter((column: { column: string }) => column.column !== "price_version");
        broken.functions.expire_due_trials.bodyMd5 = "0".repeat(32);
        const refused = compareSnapshots(expected, broken, newObjects);
        expect(refused.ok).toBe(false);
        expect(refused.problems.join("\n")).toMatch(/business_subscriptions\.price_version is missing/);
        expect(refused.problems.join("\n")).toMatch(/expire_due_trials\(\) is NOT the version the package replaces/);

        // after the package is applied: not a clean slate, and the replaced function no longer matches
        await client.query(read(FOUNDATION_SQL));
        await client.query(read(RUNNER_SQL));
        await client.query(read(CUSTOMER_FLOWS_SQL));
        const applied = compareSnapshots(expected, await snapshotOf(client), newObjects);
        expect(applied.ok).toBe(false);
        const text = applied.problems.join("\n");
        expect(text).toMatch(/table billing_settings already exists/);
        expect(text).toMatch(/table billing_notices already exists/);
        expect(text).toMatch(/function claim_charge_attempt\(\) already exists/);
        expect(text).toMatch(/column business_subscriptions\.launch_price_ends_at already exists/);
        expect(text).toMatch(/column billing_payment_methods\.card_updated_at already exists/);
        expect(text).toMatch(/expire_due_trials\(\) is NOT the version/);
      } finally {
        await client.end();
      }
    } finally {
      await admin.query(`drop database if exists ${name} with (force)`);
      await admin.end();
    }
  }, 60_000);
});
