import { describe, expect, it } from "vitest";
import { Client } from "pg";
import { randomBytes } from "node:crypto";
import { STUB_SQL, buildManifest, compareManifests, restoreCheck } from "../backup/backup-check.mjs";
import { assertLocalTestDatabase, withDatabaseName } from "./guard";

/**
 * The backup tooling (scripts/backup/backup-check.mjs), proven locally against a dump-shaped fixture. IMPORTANT LIMIT: the fixture is hand-written in the
 * shape pg_dump / `supabase db dump` produce (psql meta-commands, SET lines, CREATE SCHEMA public, OWNER TO, GRANT, an RLS policy that calls auth.uid(),
 * INSERT statements); it is NOT a dump of the real database. The first real dump may reveal an SQL construct the stubs do not cover; the check then
 * says exactly which statement failed (it never reports a restore as proven when it is not).
 */
const enabled = Boolean(process.env.TEST_DATABASE_URL);

const SCHEMA_DUMP = `
\\restrict aBcDeF123
SET statement_timeout = 0;
SET client_encoding = 'UTF8';
SET search_path = public;
CREATE SCHEMA public;
CREATE FUNCTION public.set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $function$ begin new.updated_at = now(); return new; end; $function$;
ALTER FUNCTION public.set_updated_at() OWNER TO postgres;
CREATE TABLE public.business_registrations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_id uuid,
    business_name text NOT NULL,
    notes jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
ALTER TABLE public.business_registrations OWNER TO postgres;
CREATE TABLE public.business_subscriptions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    business_registration_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    price_amount_ils integer,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
ALTER TABLE ONLY public.business_registrations ADD CONSTRAINT business_registrations_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.business_subscriptions ADD CONSTRAINT business_subscriptions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.business_registrations ADD CONSTRAINT business_registrations_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id);
ALTER TABLE ONLY public.business_subscriptions ADD CONSTRAINT business_subscriptions_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES auth.users(id);
ALTER TABLE ONLY public.business_subscriptions ADD CONSTRAINT business_subscriptions_reg_fkey FOREIGN KEY (business_registration_id) REFERENCES public.business_registrations(id) ON DELETE CASCADE;
CREATE TRIGGER business_subscriptions_set_updated_at BEFORE UPDATE ON public.business_subscriptions FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
ALTER TABLE public.business_registrations ENABLE ROW LEVEL SECURITY;
CREATE POLICY "owner reads" ON public.business_registrations FOR SELECT TO authenticated USING ((owner_id = auth.uid()));
GRANT SELECT ON TABLE public.business_registrations TO authenticated;
GRANT ALL ON TABLE public.business_subscriptions TO service_role;
\\unrestrict aBcDeF123
`;

const OWNERS = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];

async function sourceManifestAndData(admin: Client, base: URL) {
  const name = `backup_src_${randomBytes(5).toString("hex")}`;
  await admin.query(`create database ${name} template template0 encoding 'UTF8'`);
  const client = new Client({ connectionString: withDatabaseName(base, name) });
  await client.connect();
  try {
    await client.query(STUB_SQL);
    await client.query(SCHEMA_DUMP.split("\n").filter((line) => !line.startsWith("\\")).join("\n").replace("CREATE SCHEMA public;", ""));
    for (const id of OWNERS) await client.query("insert into auth.users (id) values ($1)", [id]);
    const reg = await client.query("insert into public.business_registrations (owner_id, business_name, notes) values ($1, $2, $3) returning id", [OWNERS[0], "מאפיית הדוגמה", JSON.stringify({ a: [1, 2], b: "ç\"'\\" })]);
    await client.query("insert into public.business_registrations (owner_id, business_name) values ($1, $2)", [OWNERS[1], "עסק שני 'עם' גרש"]);
    await client.query("insert into public.business_subscriptions (business_registration_id, owner_id, price_amount_ils) values ($1, $2, 39)", [reg.rows[0].id, OWNERS[0]]);
    const manifest = await buildManifest(client);
    const statements: string[] = ["\\restrict aBcDeF123", "SET session_replication_role = replica;"];
    for (const table of ["business_registrations", "business_subscriptions"]) {
      for (const row of (await client.query(`select row_to_json(t)::text as j from public.${table} t order by 1`)).rows) {
        statements.push(`INSERT INTO public.${table} SELECT * FROM json_populate_record(null::public.${table}, '${String(row.j).replaceAll("'", "''")}'::json);`);
      }
    }
    statements.push("\\unrestrict aBcDeF123");
    return { manifest, dataSql: statements.join("\n") };
  } finally {
    await client.end();
    await admin.query(`drop database if exists ${name} with (force)`);
  }
}

describe.skipIf(!enabled)("the backup tooling: a dump is restored into a throw-away local database and proven equal to the manifest", () => {
  it("a faithful dump is PROVEN; a lost row, a changed value, a broken schema and a COPY dump are all REFUSED; the manifest itself holds no row data", async () => {
    const base = assertLocalTestDatabase(process.env.TEST_DATABASE_URL);
    const admin = new Client({ connectionString: base.toString() });
    await admin.connect();
    try {
      const { manifest, dataSql } = await sourceManifestAndData(admin, base);
      const tables = manifest.tables as Record<string, { rows: number; hash: string }>;
      expect(tables.business_registrations.rows).toBe(2);
      expect(tables.business_subscriptions.rows).toBe(1);
      expect(JSON.stringify(manifest)).not.toMatch(/מאפיית|11111111/); // counts and hashes only

      const proven = await restoreCheck({ adminUrl: base.toString(), schemaSql: SCHEMA_DUMP, dataSql, expected: manifest });
      expect(proven.problems).toEqual([]);
      expect(proven.ok).toBe(true);

      // a row lost from the data dump
      const lines = dataSql.split("\n");
      const lost = lines.filter((line, index) => !(line.includes("business_subscriptions") && index > 0)).join("\n");
      const lostVerdict = await restoreCheck({ adminUrl: base.toString(), schemaSql: SCHEMA_DUMP, dataSql: lost, expected: manifest });
      expect(lostVerdict.ok).toBe(false);
      expect(lostVerdict.problems.join(" ")).toContain("business_subscriptions: 0 rows");

      // same row count, different content
      const changed = dataSql.replace('"price_amount_ils":39', '"price_amount_ils":40');
      expect(changed).not.toBe(dataSql);
      const changedVerdict = await restoreCheck({ adminUrl: base.toString(), schemaSql: SCHEMA_DUMP, dataSql: changed, expected: manifest });
      expect(changedVerdict.ok).toBe(false);
      expect(changedVerdict.problems.join(" ")).toContain("the content differs");

      // a schema that cannot be restored is reported with the reason, never as proven
      const broken = await restoreCheck({ adminUrl: base.toString(), schemaSql: SCHEMA_DUMP.replace("CREATE TABLE public.business_subscriptions", "CREATE TABLE public.business_subscriptions_x"), dataSql, expected: manifest });
      expect(broken.ok).toBe(false);
      expect(broken.problems[0]).toMatch(/could not be restored/);

      // COPY-style data is not loadable here: refused with the way out
      const copyVerdict = await restoreCheck({ adminUrl: base.toString(), schemaSql: SCHEMA_DUMP, dataSql: "COPY public.business_registrations (id) FROM stdin;\n\\.\n", expected: manifest });
      expect(copyVerdict.ok).toBe(false);
      expect(copyVerdict.problems[0]).toContain("--use-copy");

      // a table that exists only after the restore, and one that is missing, are both reported
      const extra = compareManifests(manifest, { ...manifest, tables: { ...manifest.tables, surprise: { rows: 0, hash: "x" } } });
      expect(extra.problems.join(" ")).toContain("surprise");

      // the restore left nothing behind
      const leftovers = await admin.query("select datname from pg_database where datname like 'backup_check_%'");
      expect(leftovers.rows).toEqual([]);
    } finally {
      await admin.end();
    }
  });
});
