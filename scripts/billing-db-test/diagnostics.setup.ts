import { beforeEach, onTestFailed } from "vitest";
import { logDiagnostic } from "./diagnostics";

/** Registered for every test of the isolated suite: a failing test leaves its name, file and errors in output/diagnostics.log. */
beforeEach(() => {
  onTestFailed(({ task }) => {
    const result = task.result;
    logDiagnostic("test-failed", {
      test: task.name,
      suite: task.suite?.name ?? null,
      file: task.file?.name ?? null,
      durationMs: result?.duration ?? null,
      retryCount: result?.retryCount ?? 0,
      errors: (result?.errors ?? []).map((error) => ({ name: error.name ?? null, message: String(error.message ?? "").slice(0, 2000), diff: typeof (error as { diff?: unknown }).diff === "string" ? ((error as { diff: string }).diff).slice(0, 2000) : null, stack: String(error.stack ?? "").split("\n").slice(0, 10).join("\n") })),
    });
  });
});
