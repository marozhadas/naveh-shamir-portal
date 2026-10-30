import { afterAll, afterEach, beforeEach, onTestFailed } from "vitest";
import { Client } from "pg";
import { assertLocalTestDatabase } from "./guard";
import { dropAllIsolatedDatabases } from "./db";
import { logDiagnostic, snapshotActivity } from "./diagnostics";

/**
 * Registered for every test of the isolated suite:
 *  - a failing test leaves its name, file, errors and the assertion diff in output/diagnostics.log;
 *  - a test that is STILL RUNNING after 25 seconds leaves a snapshot of who is connected to the local server and who waits for a lock
 *    (the only way to see afterwards what a test that later times out was waiting for).
 */
const SLOW_AFTER_MS = 25_000;
let watchdog: NodeJS.Timeout | null = null;

async function waitingLocks(client: Client): Promise<unknown> {
  try {
    return (await client.query("select l.pid, l.locktype, l.mode, l.granted, a.datname, a.state, left(a.query, 100) as query from pg_locks l join pg_stat_activity a on a.pid = l.pid where not l.granted")).rows;
  } catch (error) {
    return { failed: error instanceof Error ? error.message : String(error) };
  }
}

beforeEach((context) => {
  const name = context.task.name;
  watchdog = setTimeout(async () => {
    const url = process.env.TEST_DATABASE_URL;
    if (!url) return;
    try {
      const client = new Client({ connectionString: assertLocalTestDatabase(url).toString(), connectionTimeoutMillis: 5000 });
      await client.connect();
      logDiagnostic("slow-test-snapshot", { test: name, afterMs: SLOW_AFTER_MS, activity: await snapshotActivity(client), waitingLocks: await waitingLocks(client) });
      await client.end();
    } catch (error) {
      logDiagnostic("slow-test-snapshot", { test: name, afterMs: SLOW_AFTER_MS, snapshotFailed: error instanceof Error ? error.message : String(error) });
    }
  }, SLOW_AFTER_MS);
  watchdog.unref();

  onTestFailed(({ task }) => {
    const result = task.result;
    logDiagnostic("test-failed", {
      test: task.name,
      suite: task.suite?.name ?? null,
      file: task.file?.name ?? null,
      durationMs: result?.duration ?? null,
      retryCount: result?.retryCount ?? 0,
      errors: (result?.errors ?? []).map((error) => ({ name: error.name ?? null, message: String(error.message ?? "").slice(0, 2000), diff: typeof (error as { diff?: unknown }).diff === "string" ? (error as { diff: string }).diff.slice(0, 2000) : null, stack: String(error.stack ?? "").split("\n").slice(0, 10).join("\n") })),
    });
  });
});

afterEach(() => {
  if (watchdog) clearTimeout(watchdog);
  watchdog = null;
});

// the databases of this test file are dropped ONCE, here, instead of one forced checkpoint per test
afterAll(async () => {
  await dropAllIsolatedDatabases();
});
