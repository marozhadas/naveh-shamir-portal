import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

/** The local pre-push hook that stops an accidental push to main (= production). It is exercised with the exact input git gives a hook. */
const ROOT = path.resolve(__dirname, "..", "..", "..");
const HOOK = path.join(ROOT, "scripts", "git-hooks", "pre-push");
const SHA = "1111111111111111111111111111111111111111";
const ZERO = "0000000000000000000000000000000000000000";

const hasSh = spawnSync("sh", ["-c", "exit 0"]).status === 0;
const run = (lines: string[]) => spawnSync("sh", [HOOK, "origin", "https://example.invalid/repo.git"], { input: lines.join("\n") + "\n", encoding: "utf8" });

describe.skipIf(!hasSh)("scripts/git-hooks/pre-push", () => {
  it("blocks any push whose destination is main or master - from main, from another branch, or a deletion", () => {
    for (const line of [`refs/heads/main ${SHA} refs/heads/main ${SHA}`, `refs/heads/feature ${SHA} refs/heads/main ${ZERO}`, `(delete) ${ZERO} refs/heads/main ${SHA}`, `refs/heads/main ${SHA} refs/heads/master ${SHA}`]) {
      const result = run([line]);
      expect(result.status, line).toBe(1);
      expect(result.stderr).toContain("BLOCKED");
      expect(result.stderr).toContain("git push origin main:sumit-preview");
    }
  });

  it("blocks the whole push when ONE of several refs is main", () => {
    expect(run([`refs/heads/main ${SHA} refs/heads/sumit-preview ${SHA}`, `refs/heads/main ${SHA} refs/heads/main ${SHA}`]).status).toBe(1);
  });

  it("allows the planned push (local main -> remote sumit-preview) and other branches", () => {
    expect(run([`refs/heads/main ${SHA} refs/heads/sumit-preview ${ZERO}`]).status).toBe(0);
    expect(run([`refs/heads/feature ${SHA} refs/heads/feature ${ZERO}`]).status).toBe(0);
    expect(run([`refs/heads/main ${SHA} refs/heads/main-backup ${ZERO}`]).status).toBe(0); // only the exact branch name
    expect(run([]).status).toBe(0);
  });

  it("changes nothing: it has no git commands at all (no config, no history, no remote)", () => {
    // only comments and the two message lines (echo) may mention git; no other line runs or names it
    const code = readFileSync(HOOK, "utf8").split("\n").filter((line) => !line.trim().startsWith("#") && !line.trim().startsWith("echo ")).join("\n");
    expect(code).not.toMatch(/\bgit\b/);
  });

  it("if the hook is installed in this clone, it is identical to the versioned copy", () => {
    const installed = path.join(ROOT, ".git", "hooks", "pre-push");
    if (!existsSync(installed)) return;
    expect(readFileSync(installed, "utf8").replace(/\r\n/g, "\n")).toBe(readFileSync(HOOK, "utf8").replace(/\r\n/g, "\n"));
  });
});
