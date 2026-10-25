import { describe, expect, it } from "vitest";
import { Client } from "pg";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { BASELINE_SQL, FOUNDATION_SQL, RUNNER_SQL, ROOT, read } from "./db";
import { assertLocalTestDatabase, withDatabaseName } from "./guard";

/** The rollback script puts a fresh database back EXACTLY to the baseline: same tables, columns, constraints, triggers, indexes and functions. (Skipped without TEST_DATABASE_URL.) */
const enabled = Boolean(process.env.TEST_DATABASE_URL);
const DOWN_SQL = path.join(ROOT, "supabase", "pending-migrations", "rollback", "20261027990000_billing_automation_foundation.DOWN.sql");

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
  it("UP then DOWN leaves the schema identical to the baseline", async () => {
    const base = assertLocalTestDatabase(process.env.TEST_DATABASE_URL);
    const admin = new Client({ connectionString: base.toString() });
    await admin.connect();
    const names = [`billing_test_${randomBytes(5).toString("hex")}`, `billing_test_${randomBytes(5).toString("hex")}`];
    try {
      for (const name of names) await admin.query(`create database ${name}`);
      const open = async (name: string) => {
        const client = new Client({ connectionString: withDatabaseName(base, name) });
        await client.connect();
        return client;
      };
      const reference = await open(names[0]);
      const changed = await open(names[1]);
      try {
        await reference.query(read(BASELINE_SQL));
        await changed.query(read(BASELINE_SQL));
        await changed.query(read(FOUNDATION_SQL));
        await changed.query(read(RUNNER_SQL));
        expect((await snapshot(changed)).tables.length).toBeGreaterThan((await snapshot(reference)).tables.length); // UP really changed something
        await changed.query(read(DOWN_SQL));
        const after = await snapshot(changed);
        const before = await snapshot(reference);
        for (const key of Object.keys(before) as Array<keyof typeof before>) expect(after[key], key).toEqual(before[key]);
      } finally {
        await reference.end();
        await changed.end();
      }
    } finally {
      for (const name of names) await admin.query(`drop database if exists ${name} with (force)`);
      await admin.end();
    }
  }, 60_000);
});
