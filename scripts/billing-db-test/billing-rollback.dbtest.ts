import { describe, expect, it } from "vitest";
import { Client } from "pg";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { BASELINE_SQL, CUSTOMER_FLOWS_SQL, FOUNDATION_SQL, RUNNER_SQL, ROOT, read } from "./db";
import { assertLocalTestDatabase, withDatabaseName } from "./guard";

/** The rollback script puts a fresh database back EXACTLY to the baseline: same tables, columns, constraints, triggers, indexes and functions. (Skipped without TEST_DATABASE_URL.) */
const enabled = Boolean(process.env.TEST_DATABASE_URL);
const DOWN_SQL = path.join(ROOT, "supabase", "pending-migrations", "rollback", "20261027990000_billing_automation_foundation.DOWN.sql");
const DOWN_CUSTOMER_FLOWS_SQL = path.join(ROOT, "supabase", "pending-migrations", "rollback", "20261028990000_billing_customer_flows.DOWN.sql");

async function snapshot(client: Client) {
  const q = async (sql: string) => (await client.query(sql)).rows.map((row) => JSON.stringify(row));
  return {
    columns: await q("select table_name, column_name, data_type, is_nullable, column_default from information_schema.columns where table_schema = 'public' order by table_name, ordinal_position"),
    constraints: await q("select conrelid::regclass::text as t, conname, pg_get_constraintdef(oid) as d from pg_constraint where connamespace = 'public'::regnamespace order by 1, 2"),
    indexes: await q("select tablename, indexname, indexdef from pg_indexes where schemaname = 'public' order by 1, 2"),
    triggers: await q("select tgrelid::regclass::text as t, tgname from pg_trigger where not tgisinternal order by 1, 2"),
    functions: await q("select proname, pg_get_functiondef(oid) as def, proacl::text as acl from pg_proc where pronamespace = 'public'::regnamespace order by 1, 2"),
    tables: await q("select relname, relrowsecurity::text as rls from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' order by 1"),
    grants: await q("select table_name, grantee, privilege_type from information_schema.role_table_grants where table_schema = 'public' and grantee in ('anon', 'authenticated', 'service_role') order by 1, 2, 3"),
  };
}

describe.skipIf(!enabled)("the rollback", () => {
  it("UP (all three) then DOWN (customer flows, then the foundation) goes back to each earlier state exactly", async () => {
    const base = assertLocalTestDatabase(process.env.TEST_DATABASE_URL);
    const admin = new Client({ connectionString: base.toString() });
    await admin.connect();
    const names = [0, 1, 2].map(() => `billing_test_${randomBytes(5).toString("hex")}`);
    try {
      for (const name of names) await admin.query(`create database ${name}`);
      const open = async (name: string) => {
        const client = new Client({ connectionString: withDatabaseName(base, name) });
        await client.connect();
        return client;
      };
      const reference = await open(names[0]);
      const changed = await open(names[1]);
      const afterFoundation = await open(names[2]); // baseline + the first two migrations only
      try {
        await reference.query(read(BASELINE_SQL));
        await changed.query(read(BASELINE_SQL));
        await changed.query(read(FOUNDATION_SQL));
        await changed.query(read(RUNNER_SQL));
        await afterFoundation.query(read(BASELINE_SQL));
        await afterFoundation.query(read(FOUNDATION_SQL));
        await afterFoundation.query(read(RUNNER_SQL));
        await changed.query(read(CUSTOMER_FLOWS_SQL));
        expect((await snapshot(changed)).tables.length).toBeGreaterThan((await snapshot(afterFoundation)).tables.length); // the third migration really changed something

        // 1) DOWN of the customer flows: exactly the state after the first two migrations (the two replaced functions are back, byte for byte)
        await changed.query(read(DOWN_CUSTOMER_FLOWS_SQL));
        const middle = await snapshot(changed);
        const expectedMiddle = await snapshot(afterFoundation);
        for (const key of Object.keys(expectedMiddle) as Array<keyof typeof expectedMiddle>) expect(middle[key], `after DOWN of the customer flows: ${key}`).toEqual(expectedMiddle[key]);

        // 2) DOWN of the foundation: exactly the baseline
        await changed.query(read(DOWN_SQL));
        const after = await snapshot(changed);
        const before = await snapshot(reference);
        for (const key of Object.keys(before) as Array<keyof typeof before>) expect(after[key], key).toEqual(before[key]);
      } finally {
        await reference.end();
        await changed.end();
        await afterFoundation.end();
      }
    } finally {
      for (const name of names) await admin.query(`drop database if exists ${name} with (force)`);
      await admin.end();
    }
  }, 60_000);
});
