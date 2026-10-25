import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import type { Client } from "pg";

/**
 * Failure diagnostics of the isolated billing database tests. Every failure (and every retry of CREATE DATABASE) is appended, as one JSON
 * line, to scripts/billing-db-test/output/diagnostics.log - a git-ignored folder - so that a flaky run can be diagnosed afterwards, even
 * when the console output is gone. Nothing secret is written: no connection string, only the database NAME, error text, and a snapshot of
 * which sessions were connected to the local test server (state, wait event, the first 120 characters of the running statement).
 */
export const OUTPUT_DIR = path.join(__dirname, "output");
export const DIAGNOSTICS_LOG = path.join(OUTPUT_DIR, "diagnostics.log");

export function logDiagnostic(kind: string, details: Record<string, unknown>): void {
  try {
    mkdirSync(OUTPUT_DIR, { recursive: true });
    appendFileSync(DIAGNOSTICS_LOG, `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, kind, ...details })}\n`);
  } catch {
    // a diagnostics problem must never fail (or hide) a test
  }
}

/** Who is connected to the test server right now - the usual suspect behind "source database is being accessed by other users". */
export async function snapshotActivity(client: Client): Promise<unknown> {
  try {
    const result = await client.query(
      "select datname, state, wait_event_type, wait_event, application_name, extract(epoch from (now() - state_change))::int as seconds_in_state, left(query, 120) as query from pg_stat_activity where pid <> pg_backend_pid() order by datname, state_change",
    );
    return result.rows;
  } catch (error) {
    return { snapshotFailed: error instanceof Error ? error.message : String(error) };
  }
}

export function errorSummary(error: unknown): Record<string, unknown> {
  const e = error as { code?: string; message?: string; stack?: string };
  return { code: e?.code ?? null, message: e?.message ?? String(error), stack: (e?.stack ?? "").split("\n").slice(0, 8).join("\n") };
}
