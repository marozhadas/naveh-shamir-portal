import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { assertLiveUrl, assertLocalUrl, cleanDumpSql, compareManifests } from "../../../scripts/backup/backup-check.mjs";

const ROOT = path.resolve(__dirname, "..", "..", "..");
const source = readFileSync(path.join(ROOT, "scripts", "backup", "backup-check.mjs"), "utf8");

describe("the backup tooling cannot leak or write to the wrong place", () => {
  it("the live URL must be a Supabase host on a direct or session connection; everything else is refused WITHOUT echoing the URL", () => {
    expect(assertLiveUrl("postgresql://postgres.abc:secret@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres").hostname).toContain("supabase.com");
    expect(assertLiveUrl("postgresql://postgres:secret@db.abc.supabase.co:5432/postgres").hostname).toBe("db.abc.supabase.co");
    for (const bad of [undefined, "", "not a url", "mysql://u:p@db.x.supabase.co/db", "postgresql://u:SECRET@localhost:5432/postgres", "postgresql://u:SECRET@evil.example.com:5432/postgres", "postgresql://u:SECRET@x.supabase.co.evil.com/postgres"]) {
      let message = "";
      try {
        assertLiveUrl(bad);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, String(bad)).not.toBe("");
      expect(message).not.toContain("SECRET");
    }
    expect(() => assertLiveUrl("postgresql://u:SECRET@aws-0.pooler.supabase.com:6543/postgres")).toThrow(/transaction pooler/);
  });

  it("the restore check only runs on this machine", () => {
    expect(assertLocalUrl("postgres://postgres:postgres@127.0.0.1:55432/postgres").hostname).toBe("127.0.0.1");
    for (const bad of [undefined, "postgres://u:p@db.abc.supabase.co/postgres", "postgres://u:p@example.com/postgres", "postgres://u:p@localhost.evil.com/postgres"]) expect(() => assertLocalUrl(bad), String(bad)).toThrow();
  });

  it("psql meta-commands are dropped and CREATE SCHEMA becomes idempotent; manifests compare table by table", () => {
    const cleaned = cleanDumpSql("\\restrict x\nCREATE SCHEMA public;\nSELECT 1;\n\\unrestrict x\n");
    expect(cleaned).not.toContain("\\");
    expect(cleaned).toContain("CREATE SCHEMA IF NOT EXISTS public;");
    const manifest = { tables: { a: { rows: 1, hash: "h" } } };
    expect(compareManifests(manifest, manifest).ok).toBe(true);
    expect(compareManifests(manifest, { tables: { a: { rows: 2, hash: "h" } } }).ok).toBe(false);
    expect(compareManifests(manifest, { tables: { a: { rows: 1, hash: "z" } } }).problems[0]).toContain("content differs");
    expect(compareManifests(manifest, { tables: {} }).problems[0]).toContain("missing");
  });

  it("the connection string is read from the environment only: never an argument, never printed or written", () => {
    expect(source).toContain("process.env.LIVE_DB_URL");
    expect(source).not.toMatch(/option\("--(url|db-url|connection)/);
    expect(source).not.toMatch(/console\.(log|error)\([^)]*(url|Url|URL)[^)]*\)/);
    expect(source).not.toMatch(/writeFileSync\([^)]*(url|Url|URL)/);
    // the live connection is a read-only transaction that is rolled back
    expect(source).toContain("begin isolation level repeatable read read only");
    expect(source).toMatch(/rollback/);
  });

  it("dumps and manifests are git-ignored", () => {
    const ignore = readFileSync(path.join(ROOT, ".gitignore"), "utf8");
    expect(ignore).toMatch(/^\/backups\/?$/m);
  });
});
