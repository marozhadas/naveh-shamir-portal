import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";

/**
 * A manual, LOCAL backup you can PROVE restorable - no secrets in files, no paid plan.
 *
 *   snapshot  reads the live database inside ONE read-only, repeatable-read transaction and writes a MANIFEST: for every table of the public
 *             schema its row count and an order-independent hash of its rows. The manifest holds no row data (only counts and hashes).
 *   verify    restores your dump files (schema + data, plain SQL) into a throw-away database on THIS machine and compares the restored
 *             tables with the manifest. "Restorable" is proven only when every table has the same rows and the same hash.
 *   compare   compares two manifests.
 *
 * The connection string of the live database is read from the environment variable LIVE_DB_URL only (never from an argument, never printed,
 * never written to a file). The verification refuses anything but a local server. See docs/live-backup-runbook.md.
 */

const { Client } = pg;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function assertLiveUrl(raw) {
  let url;
  try {
    url = new URL(raw ?? "");
  } catch {
    throw new Error("LIVE_DB_URL is not set or is not a valid URL");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") throw new Error("LIVE_DB_URL must be a postgres:// URL");
  const host = url.hostname.toLowerCase();
  if (!/\.supabase\.(co|com)$/.test(host)) throw new Error(`refusing to run: the host "${host}" is not a Supabase host`);
  if (url.port === "6543") throw new Error("refusing to run: port 6543 is the transaction pooler; use the direct connection or the session pooler (port 5432)");
  return url;
}

export function assertLocalUrl(raw) {
  let url;
  try {
    url = new URL(raw ?? "");
  } catch {
    throw new Error("TEST_DATABASE_URL is not set or is not a valid URL");
  }
  if (!LOCAL_HOSTS.has(url.hostname.toLowerCase())) throw new Error(`refusing to run: the host "${url.hostname}" is not local; the restore check only runs on this machine`);
  if (/supabase|pooler|amazonaws|neon\.tech|vercel/i.test(raw)) throw new Error("refusing to run: the URL looks like a hosted database");
  return url;
}

const quoteIdent = (name) => `"${name.replaceAll('"', '""')}"`;

/** Counts and hashes of every table of the public schema; no row data. Must run on a connection the caller controls (read-only for the live one). */
export async function buildManifest(client) {
  await client.query("set time zone 'UTC'");
  const tables = (await client.query("select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') order by c.relname")).rows.map((row) => row.relname);
  const result = {};
  for (const table of tables) {
    const row = (await client.query(`select count(*)::int as rows, coalesce(md5(string_agg(md5(t::text), '' order by md5(t::text))), md5('')) as hash from public.${quoteIdent(table)} t`)).rows[0];
    result[table] = { rows: row.rows, hash: row.hash };
  }
  const version = (await client.query("show server_version")).rows[0].server_version;
  return { takenAt: new Date().toISOString(), serverVersion: version, tables: result };
}

/** The live database, read-only: one repeatable-read transaction that is rolled back (it can write nothing). */
export async function snapshotManifest(rawUrl) {
  const url = assertLiveUrl(rawUrl);
  const client = new Client({ connectionString: url.toString(), ssl: { rejectUnauthorized: false } });
  await client.connect();
  try {
    await client.query("begin isolation level repeatable read read only");
    const manifest = await buildManifest(client);
    await client.query("rollback");
    return manifest;
  } finally {
    await client.end();
  }
}

export function compareManifests(expected, actual) {
  const problems = [];
  for (const [table, want] of Object.entries(expected.tables ?? {})) {
    const got = actual.tables?.[table];
    if (!got) problems.push(`table ${table} is missing after the restore (expected ${want.rows} rows)`);
    else if (got.rows !== want.rows) problems.push(`table ${table}: ${got.rows} rows after the restore, ${want.rows} in the manifest`);
    else if (got.hash !== want.hash) problems.push(`table ${table}: same row count (${want.rows}) but the content differs`);
  }
  for (const table of Object.keys(actual.tables ?? {})) if (!(table in (expected.tables ?? {}))) problems.push(`table ${table} exists after the restore but not in the manifest`);
  return { ok: problems.length === 0, problems };
}

/** psql meta-commands (for example the \restrict lines of newer pg_dump versions) are not SQL. */
/**
 * Statements that exist only on the Supabase platform and cannot be restored into a plain Postgres: the extensions that ship only with Supabase
 * (pg_cron, supabase_vault) and the realtime publication. They are skipped by name and REPORTED, never silently: the verdict lists every skipped line.
 * (pg_cron's job definitions live in the cron schema, outside the public dump: they are not part of this backup.)
 */
const PLATFORM_ONLY = [/^CREATE EXTENSION IF NOT EXISTS "(pg_cron|supabase_vault|pg_graphql|pgsodium|pg_net)"/i, /^COMMENT ON EXTENSION "(pg_cron|supabase_vault|pg_graphql|pgsodium|pg_net)"/i, /^ALTER PUBLICATION "supabase_realtime"/i, /^CREATE PUBLICATION "supabase_realtime"/i];
/**
 * Walks the dump line by line and decides per line whether it is a top-level statement line - never one inside a string literal (a text value
 * may legitimately span lines, contain "\r\n", or start a line with a backslash or with the words CREATE SCHEMA). Line endings are preserved exactly.
 */
function walkLines(text, visit) {
  let inString = false;
  const out = [];
  for (const line of text.split("\n")) {
    const bare = line.endsWith("\r") ? line.slice(0, -1) : line;
    const result = inString ? line : visit(bare, line);
    if (result !== null) out.push(result);
    if ((line.match(/'/g) ?? []).length % 2 === 1) inString = !inString;
  }
  return out;
}

export const skippedPlatformLines = (text) => {
  const skipped = [];
  walkLines(text, (bare, line) => {
    if (PLATFORM_ONLY.some((pattern) => pattern.test(bare))) skipped.push(bare.slice(0, 90));
    return line;
  });
  return skipped;
};

export function cleanDumpSql(text) {
  return walkLines(text, (bare, line) => {
    if (bare.startsWith("\\") || /^SET transaction_timeout/i.test(bare)) return null; // transaction_timeout exists only from Postgres 17
    if (PLATFORM_ONLY.some((pattern) => pattern.test(bare))) return null;
    return line.replace(/^CREATE SCHEMA (?!IF NOT EXISTS)/i, "CREATE SCHEMA IF NOT EXISTS ");
  }).join("\n");
}

/**
 * `supabase db dump --data-only` (CLI 3.x) also writes the rows of the auth and storage schemas (accounts, sessions, tokens, files metadata).
 * The public backup keeps only INSERTs into "public"."..." plus the settings statements; sequence resets of other schemas are dropped too.
 * The split is aware of string literals and comments (a ';' inside a value or a comment ends nothing). Returns the kept SQL and counts per schema.
 */
export function publicOnlyData(text) {
  const statements = [];
  let current = "";
  let inString = false;
  let inComment = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    current += ch;
    if (inComment) {
      if (ch === "\n") inComment = false;
    } else if (!inString && ch === "-" && text[i + 1] === "-") inComment = true;
    else if (ch === "'") inString = !inString;
    else if (ch === ";" && !inString) {
      statements.push(current);
      current = "";
    }
  }
  if (current.trim()) statements.push(current);
  const kept = [];
  const dropped = {};
  for (const statement of statements) {
    const body = statement.replace(/^(\s|--[^\n]*\n)+/, "");
    const insert = body.match(/^INSERT INTO "([a-z_]+)"\."[a-z_]+"/);
    const setval = body.match(/^SELECT pg_catalog\.setval\('"?([a-z_]+)"?\./i);
    const schema = insert ? insert[1] : setval ? setval[1] : null;
    if (schema && schema !== "public") dropped[schema] = (dropped[schema] ?? 0) + 1;
    else kept.push(statement);
  }
  return { sql: kept.join(""), dropped };
}

export const STUB_SQL = `
do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated', 'service_role', 'authenticator', 'supabase_admin', 'supabase_auth_admin'] loop
    if not exists (select 1 from pg_roles where rolname = r) then execute format('create role %I nologin', r); end if;
  end loop;
end $$;
create schema if not exists auth;
create table if not exists auth.users (id uuid primary key);
create or replace function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
create or replace function auth.role() returns text language sql stable as $$ select null::text $$;
create or replace function auth.jwt() returns jsonb language sql stable as $$ select '{}'::jsonb $$;
create schema if not exists extensions;
`;

/**
 * Restores a schema dump and a data dump (plain SQL, INSERT statements) into a throw-away local database and compares the result with the manifest.
 * The restore is strict: the first SQL error stops it and is reported. The auth schema is NOT part of the dump (it is Supabase's); a stub stands in
 * for it, and foreign keys are not re-checked while the rows are loaded (session_replication_role = replica), exactly as a data-only restore does.
 */
export async function restoreCheck({ adminUrl, schemaSql, dataSql, expected }) {
  const base = assertLocalUrl(adminUrl);
  if (/^\s*copy\s.+\sfrom\s+stdin/im.test(dataSql)) {
    return { ok: false, problems: ["the data dump uses COPY ... FROM stdin, which this check cannot load; export it again without the --use-copy option (plain INSERT statements)"], restored: null };
  }
  const admin = new Client({ connectionString: base.toString() });
  await admin.connect();
  const name = `backup_check_${randomBytes(5).toString("hex")}`;
  try {
    await admin.query(`create database ${name} template template0 encoding 'UTF8'`);
    const scratch = new URL(base.toString());
    scratch.pathname = `/${name}`;
    const client = new Client({ connectionString: scratch.toString() });
    await client.connect();
    try {
      await client.query(STUB_SQL);
      try {
        await client.query(cleanDumpSql(schemaSql));
      } catch (error) {
        return { ok: false, problems: [`the schema dump could not be restored: ${error.message}`], restored: null };
      }
      try {
        await client.query("set session_replication_role = replica");
        await client.query(cleanDumpSql(dataSql));
        await client.query("set session_replication_role = origin");
      } catch (error) {
        return { ok: false, problems: [`the data dump could not be restored: ${error.message}`], restored: null };
      }
      const restored = await buildManifest(client);
      return { ...compareManifests(expected, restored), restored, skipped: skippedPlatformLines(schemaSql) };
    } finally {
      await client.end();
    }
  } finally {
    await admin.query(`drop database if exists ${name} with (force)`).catch(() => undefined);
    await admin.end();
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
async function main(argv) {
  const [command, ...rest] = argv;
  const option = (flag) => {
    const at = rest.indexOf(flag);
    return at >= 0 ? rest[at + 1] : undefined;
  };
  if (command === "snapshot") {
    const out = option("--out") ?? "backups/live-manifest.json";
    const manifest = await snapshotManifest(process.env.LIVE_DB_URL);
    mkdirSync(path.dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify(manifest, null, 2));
    console.log(`Manifest written to ${out}: ${Object.keys(manifest.tables).length} tables, ${Object.values(manifest.tables).reduce((sum, t) => sum + t.rows, 0)} rows (server ${manifest.serverVersion}). No row data in it.`);
    return 0;
  }
  if (command === "public-only") {
    const input = option("--data");
    const out = option("--out");
    if (!input || !out) throw new Error("usage: public-only --data <data.sql> --out <data.public.sql>");
    const { sql, dropped } = publicOnlyData(readFileSync(input, "utf8"));
    writeFileSync(out, sql);
    console.log(`Wrote ${out}. Dropped statements of other schemas: ${Object.entries(dropped).map(([schema, n]) => `${schema}=${n}`).join(", ") || "none"}. The input file is untouched.`);
    return 0;
  }
  if (command === "verify") {
    const schema = option("--schema");
    const data = option("--data");
    const manifestFile = option("--manifest") ?? "backups/live-manifest.json";
    if (!schema || !data) throw new Error("usage: verify --schema <schema.sql> --data <data.sql> [--manifest <manifest.json>]");
    const expected = JSON.parse(readFileSync(manifestFile, "utf8"));
    const verdict = await restoreCheck({ adminUrl: process.env.TEST_DATABASE_URL, schemaSql: readFileSync(schema, "utf8"), dataSql: readFileSync(data, "utf8"), expected });
    if (verdict.ok) {
      console.log(`RESTORE PROVEN: ${Object.keys(expected.tables).length} tables restored into a throw-away local database, every row count and content hash equals the manifest (taken ${expected.takenAt}).`);
      if (verdict.skipped?.length) console.log(`Platform-only statements skipped (not restorable outside Supabase): ${verdict.skipped.length}\n${verdict.skipped.map((line) => `  ${line}`).join("\n")}`);
    }
    else {
      console.error("RESTORE NOT PROVEN:");
      for (const problem of verdict.problems) console.error(`  - ${problem}`);
    }
    return verdict.ok ? 0 : 1;
  }
  if (command === "compare") {
    const [a, b] = rest;
    const verdict = compareManifests(JSON.parse(readFileSync(a, "utf8")), JSON.parse(readFileSync(b, "utf8")));
    console.log(verdict.ok ? "The two manifests are identical." : verdict.problems.join("\n"));
    return verdict.ok ? 0 : 1;
  }
  console.error("usage: backup-check.mjs snapshot [--out file] | verify --schema f --data f [--manifest f] | compare a.json b.json");
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(`ERROR: ${error.message}`);
      process.exit(1);
    },
  );
}
