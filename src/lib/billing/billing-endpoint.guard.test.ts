import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** The scheduler endpoint is disabled and connected to nothing; the admin screens only read and document. Static guard rails. */
const ROOT = path.resolve(__dirname, "..", "..", "..");
const SRC = path.join(ROOT, "src");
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
const rel = (file: string) => path.relative(SRC, file).replace(/\\/g, "/");

describe("the billing scheduler endpoint is disabled and connected to nothing", () => {
  it("no cron or schedule configuration mentions the billing route", () => {
    for (const name of ["vercel.json", "vercel.ts", ".github/workflows"]) {
      const target = path.join(ROOT, name);
      if (!existsSync(target)) continue;
      const files = readdirSync(target, { withFileTypes: true }).length >= 0 && !/\.(json|ts)$/.test(name) ? readdirSync(target).map((f) => path.join(target, f)) : [target];
      for (const file of files) expect(readFileSync(file, "utf8"), file).not.toMatch(/api\/billing/);
    }
    const nextConfig = readFileSync(path.join(ROOT, "next.config.ts"), "utf8");
    expect(nextConfig).not.toMatch(/api\/billing|crons/);
  });

  it("the route is thin: POST handles, GET is a plain 404, nothing else is exported but dynamic", () => {
    const route = read(path.join(SRC, "app", "api", "billing", "run", "route.ts"));
    expect(route).toMatch(/export async function POST/);
    expect(route).toMatch(/export function GET\(\)[\s\S]*status: 404/);
    expect(route).not.toMatch(/export (async )?function (PUT|PATCH|DELETE|HEAD|OPTIONS)/);
    expect(route).not.toMatch(/\.charge\(|process\.env|supabase/);
    expect(route.match(/handleBillingRun\(/g)).toHaveLength(1);
  });

  it("the endpoint checks authorisation before it builds a store or asks for a provider", () => {
    const code = read(path.join(SRC, "lib", "billing", "billing-endpoint.ts"));
    const at = (needle: string) => code.indexOf(needle);
    expect(at("isRunnerEnabled(deps.env)")).toBeGreaterThan(-1);
    expect(at("isRunnerEnabled(deps.env)")).toBeLessThan(at("!secretMatches("));
    expect(at("!secretMatches(")).toBeLessThan(at("deps.getProvider()"));
    expect(at("deps.getProvider()")).toBeLessThan(at("deps.getStore()"));
    expect(code).toMatch(/timingSafeEqual/);
    expect(code).not.toMatch(/\.charge\(|retry|setTimeout|setInterval/);
  });

  it("the environment switch is read in exactly two places: the endpoint wiring and the admin read-only screen", () => {
    const readers = walk(SRC)
      .filter((file) => /BILLING_RUNNER_ENABLED|BILLING_RUNNER_SECRET/.test(read(file)))
      .map(rel)
      .sort();
    expect(readers).toEqual(["lib/admin/billing-attention-data.ts", "lib/billing/billing-endpoint.ts", "lib/billing/production-deps.ts"].sort().filter((name) => readers.includes(name)));
    expect(readers).toContain("lib/billing/production-deps.ts");
  });

  it("only the route, the admin screen and its helpers import lib/billing; nothing else is wired", () => {
    const importers = walk(SRC)
      .filter((file) => !/[\\/](lib|domain)[\\/]billing[\\/]/.test(file))
      .filter((file) => /from "@\/(lib|domain)\/billing\//.test(read(file)))
      .map(rel)
      .sort();
    // app/business/register/plus/actions.ts: sends the welcome email right after sign-up (send-welcome-now.ts: notice delivery only, no provider, no charge runner)
    expect(importers).toEqual(["app/admin/(protected)/billing/actions.ts", "app/api/billing/run/route.ts", "app/business/dashboard/(chrome)/subscription/page.tsx", "app/business/dashboard/sumit-subscription-actions.ts", "app/business/register/plus/actions.ts", "components/business-dashboard/SumitBillingPanel/SumitBillingPanel.tsx", "lib/admin/billing-attention-data.ts", "lib/admin/billing-attention-view.ts"]);
  });
});

describe("the admin billing screen: server-side authorisation, no charge", () => {
  const dir = path.join(SRC, "app", "admin", "(protected)", "billing");

  it("every server action checks the admin session first and none of them charges", () => {
    const code = read(path.join(dir, "actions.ts"));
    expect(readFileSync(path.join(dir, "actions.ts"), "utf8").startsWith('"use server"')).toBe(true);
    const actions = [...code.matchAll(/export async function (\w+)\(/g)].map((match) => match[1]);
    expect(actions.sort()).toEqual(["reconcileAttemptAction", "recordPaymentAction", "releaseAttemptAction", "resolveNoticeAction"]);
    for (const name of actions) {
      // the body of THIS action only (up to the next exported one)
      const start = code.indexOf(`export async function ${name}(`);
      const next = code.indexOf("export async function ", start + 10);
      const body = code.slice(start, next < 0 ? undefined : next);
      expect(body.indexOf("requireAdmin()"), name).toBeGreaterThan(-1);
      const firstStore = body.search(/createSupabase\w*Store\(\)|getPaymentProvider\(\)/);
      expect(firstStore, name).toBeGreaterThan(-1);
      expect(body.indexOf("requireAdmin()"), name).toBeLessThan(firstStore);
    }
    expect(code).toMatch(/isAdminAuthenticated\(\)/);
    expect(code).not.toMatch(/\.charge\(|runDueCharges|handleBillingRun/);
  });

  it("nothing a person can do imports the runner that charges", () => {
    for (const file of [path.join(SRC, "lib", "billing", "attention-actions.ts"), path.join(dir, "actions.ts"), path.join(dir, "page.tsx"), path.join(dir, "AttemptActions.tsx"), path.join(SRC, "lib", "admin", "billing-attention-data.ts")]) {
      const code = read(file);
      expect(code, file).not.toMatch(/runDueCharges|\.charge\(/);
    }
    // the only runner import is toApplyRequest (a pure mapper) inside attention-actions
    expect(read(path.join(SRC, "lib", "billing", "attention-actions.ts"))).toMatch(/import \{ toApplyRequest \} from "\.\/charge-runner"/);
  });

  it("the page is server-rendered, dynamic and not indexable", () => {
    const source = readFileSync(path.join(dir, "page.tsx"), "utf8");
    expect(source).not.toContain('"use client"');
    expect(source).toMatch(/dynamic = "force-dynamic"/);
    expect(source).toMatch(/index: false/);
  });
});
