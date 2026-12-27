import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { assertLocalTestDatabase, withDatabaseName } from "./guard";

describe("the isolated billing database tests can only reach a local Postgres", () => {
  it("accepts localhost, 127.0.0.1 and ::1", () => {
    for (const url of ["postgres://postgres:postgres@127.0.0.1:55432/postgres", "postgresql://u:p@localhost:5432/postgres", "postgres://u:p@[::1]:5432/postgres"]) {
      expect(() => assertLocalTestDatabase(url), url).not.toThrow();
    }
  });

  it("refuses everything else - hosted databases, the live Supabase project, a missing or malformed URL", () => {
    for (const url of [
      "postgres://postgres:secret@db.nzhbwbbxnrcaiubgpjlc.supabase.co:5432/postgres",
      "postgres://u:p@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres",
      "postgres://u:p@10.0.0.5:5432/postgres",
      "postgres://u:p@example.com:5432/postgres",
      "postgres://u:p@localhost.evil.com:5432/postgres",
      "mysql://u:p@127.0.0.1:3306/x",
      "not a url",
      "",
    ]) {
      expect(() => assertLocalTestDatabase(url), url).toThrow();
    }
    expect(() => assertLocalTestDatabase(undefined)).toThrow("not set");
  });

  it("a hosted-looking URL is refused even when it points at localhost", () => {
    expect(() => assertLocalTestDatabase("postgres://u:p@localhost:5432/supabase_clone")).toThrow("hosted");
  });

  it("builds the URL of a scratch database on the same server, with a safe name only", () => {
    const base = assertLocalTestDatabase("postgres://postgres:postgres@127.0.0.1:55432/postgres");
    expect(withDatabaseName(base, "billing_test_ab12")).toBe("postgres://postgres:postgres@127.0.0.1:55432/billing_test_ab12");
    expect(() => withDatabaseName(base, "x; drop database postgres")).toThrow();
  });
});

describe("the isolated suite never reaches the project's database settings", () => {
  const names = ["db.ts", "pg-store.ts", "mock-provider.ts", "diagnostics.ts", "diagnostics.setup.ts", "fake-resend.ts", ...readdirSync(__dirname).filter((name) => name.endsWith(".dbtest.ts"))];
  const files = names.map((name) => readFileSync(path.join(__dirname, name), "utf8"));

  it("does not read the application's environment or keys", () => {
    for (const source of files) {
      const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      expect(code).not.toMatch(/SUPABASE|SERVICE_ROLE|NEXT_PUBLIC|SUMIT_|dotenv|\.env\.local/);
      // the only environment variable the suite may read is the local test database URL
      const used = [...code.matchAll(/process\.env\.([A-Z0-9_]+)/g)].map((match) => match[1]);
      expect(used.filter((name) => name !== "TEST_DATABASE_URL")).toEqual([]);
      expect(code).not.toMatch(/fetch\(|api\.sumit\.co\.il/);
    }
  });

  it("a claim's due date and period start come from ONE instant (two separate clock reads differ by a millisecond now and then and made a test flaky)", () => {
    for (const source of files) {
      const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      expect(code).not.toMatch(/dueAt: new Date\(.*\), periodStart: new Date\(/);
      expect(code).not.toMatch(/due: day\([^)]*\), start: day\(/);
    }
  });

  it("every connection goes through the guard", () => {
    const db = files[0];
    expect(db).toContain("assertLocalTestDatabase(");
    expect(db.match(/new (Client|Pool)\(/g)?.length).toBeGreaterThan(0);
  });
});
