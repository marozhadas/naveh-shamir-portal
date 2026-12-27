import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** Stage 2C-1 is pure logic: nothing in domain/billing may reach a database, the network, a provider or the environment. */
describe("domain/billing is pure", () => {
  const files = readdirSync(__dirname).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"));

  it("has the expected modules", () => {
    expect(files.sort()).toEqual(["billing-schedule.ts", "classify-provider-result.ts", "customer-billing-view.ts", "decide-cancel.ts", "decide-charge-outcome.ts", "decide-due-charge.ts", "israel-time.ts", "notices.ts", "price-decision.ts", "stale-claims.ts", "trial-notices.ts"]);
  });

  it.each(files)("%s imports only other pure modules and types, and touches no I/O", (name) => {
    const source = readFileSync(path.join(__dirname, name), "utf8");
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const imports = [...code.matchAll(/from "([^"]+)"/g)].map((match) => match[1]);
    for (const specifier of imports) expect(specifier, name).toMatch(/^(\.\/|@\/domain\/subscription-grace-period$|@\/domain\/payments\/payment-provider$|@\/types\/)/);
    expect(code, name).not.toMatch(/server-only|process\.env|fetch\(|supabase|createAdminSupabaseClient|setTimeout|setInterval|Math\.random|new Date\(\)|Date\.now\(\)/);
  });
});
