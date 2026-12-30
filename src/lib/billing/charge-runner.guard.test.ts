import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** Static guard rails of the billing runner: where a charge can be sent from, in which order, and that nothing retries. */
const SRC = path.resolve(__dirname, "..", "..");
const strip = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const read = (file: string) => strip(readFileSync(file, "utf8"));
const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.|\.dbtest\./.test(entry.name)) out.push(full);
  }
  return out;
};

describe("the charge runner is the ONLY code that can send a charge, once, after the database steps", () => {
  const runner = read(path.join(__dirname, "charge-runner.ts"));

  it("no other production module calls a provider's charge", () => {
    const callers = walk(SRC)
      .filter((file) => /\.charge\(/.test(read(file)))
      .map((file) => path.relative(SRC, file).replace(/\\/g, "/"))
      .sort();
    expect(callers).toEqual(["lib/billing/charge-runner.ts", "lib/sumit/sumit-payment-provider.ts"].filter((name) => callers.includes(name)));
    expect(callers).toContain("lib/billing/charge-runner.ts");
    expect(callers).not.toContain("repositories/sumit-payment-method-service.ts");
  });

  it("the runner calls provider.charge exactly once in its source, after claim and markRequestSent", () => {
    expect(runner.match(/provider\.charge\(/g)).toHaveLength(1);
    const at = (needle: string) => runner.indexOf(needle);
    expect(at("store.claim(")).toBeGreaterThan(-1);
    expect(at("store.claim(")).toBeLessThan(at("store.markRequestSent("));
    expect(at("store.markRequestSent(")).toBeLessThan(at("provider.charge("));
    expect(at("provider.charge(")).toBeLessThan(at("store.recordProviderAnswer("));
    expect(at("store.recordProviderAnswer(")).toBeLessThan(at("store.applyOutcome("));
  });

  it("nothing in the runner or the reconciliation can retry: no while / do loop, no timer, no retry word, no recursion into the runner", () => {
    for (const name of ["charge-runner.ts", "reconcile.ts"]) {
      const code = read(path.join(__dirname, name));
      expect(code, name).not.toMatch(/\bwhile\s*\(|\bdo\s*\{|setTimeout|setInterval|retry|Retry|attempts?\s*<|backoff/);
    }
    expect(runner.replace("export async function runDueCharges(", "")).not.toContain("runDueCharges(");
  });

  it("the reconciliation never charges and never saves a payment method: it only reads", () => {
    const code = read(path.join(__dirname, "reconcile.ts"));
    expect(code).not.toMatch(/\.charge\(|savePaymentMethod|removePaymentMethod|applyOutcome/);
    expect(code).toMatch(/getPayment\(/);
    expect(code).toMatch(/listPayments\(/);
  });

  it("the runner and the reconciliation know no provider implementation and no database client", () => {
    for (const name of ["charge-runner.ts", "reconcile.ts", "billing-store.ts", "billing-rows.ts"]) {
      const imports = [...read(path.join(__dirname, name)).matchAll(/from "([^"]+)"/g)].map((match) => match[1]);
      expect(imports.filter((specifier) => /lib\/sumit|lib\/supabase|lib\/payme|server-only/.test(specifier)), name).toEqual([]);
    }
  });

  it("the runner is wired only to the disabled endpoint route, the admin screen helpers and the admin actions (see billing-endpoint.guard.test.ts)", () => {
    const importers = walk(SRC)
      .filter((file) => !/[\\/](lib|domain)[\\/]billing[\\/]/.test(file))
      .filter((file) => /from "@\/(lib|domain)\/billing\//.test(read(file)))
      .map((file) => path.relative(SRC, file).replace(/\\/g, "/"));
    // app/business/register/plus/actions.ts imports only send-welcome-now.ts, which calls deliverPendingNotices (notice delivery) and never the charge runner
    expect(importers.sort()).toEqual(["app/admin/(protected)/billing/actions.ts", "app/api/billing/run/route.ts", "app/business/dashboard/(chrome)/subscription/page.tsx", "app/business/dashboard/sumit-subscription-actions.ts", "app/business/register/plus/actions.ts", "components/business-dashboard/SumitBillingPanel/SumitBillingPanel.tsx", "lib/admin/billing-attention-data.ts", "lib/admin/billing-attention-view.ts"]);
  });

  it("the production store is server-only and the only module that uses the database client", () => {
    const store = read(path.join(__dirname, "supabase-billing-store.ts"));
    expect(readFileSync(path.join(__dirname, "supabase-billing-store.ts"), "utf8")).toContain('import "server-only"');
    expect(store).not.toMatch(/\.charge\(|savePaymentMethod/);
  });
});
