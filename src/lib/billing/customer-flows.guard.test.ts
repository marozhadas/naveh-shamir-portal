import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** Static guard rails of the customer flows: who may start a charge, that a customer never sees secrets, and that no notice claims to be sent when nothing was. */
const ROOT = path.resolve(__dirname, "..", "..", "..");
const SRC = path.join(ROOT, "src");
const strip = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const read = (...parts: string[]) => strip(readFileSync(path.join(SRC, ...parts), "utf8"));
const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.|\.dbtest\./.test(entry.name)) out.push(full);
  }
  return out;
};
const rel = (file: string) => path.relative(SRC, file).replace(/\\/g, "/");

describe("a charge can start only from the schedule or from the customer's own confirmation", () => {
  it("executeCharge is called by exactly the runner (afterCustomerConfirmation false) and the customer's confirm (true)", () => {
    const callers = walk(SRC)
      .filter((file) => /\bexecuteCharge\(/.test(strip(readFileSync(file, "utf8")).replace("export async function executeCharge(", "")))
      .map(rel)
      .sort();
    expect(callers).toEqual(["lib/billing/charge-runner.ts", "lib/billing/customer-actions.ts"]);
    const runner = read("lib", "billing", "charge-runner.ts");
    expect(runner).toMatch(/decision,\s*false,\s*\)/);
    const customer = read("lib", "billing", "customer-actions.ts");
    expect(customer.match(/executeCharge\(/g)).toHaveLength(1);
    expect(customer).toMatch(/decision,\s*true,\s*\)/);
  });

  it("the customer's charge is reached only after the confirmation was STORED, and a different amount is refused before anything is stored", () => {
    const code = read("lib", "billing", "customer-actions.ts");
    const at = (needle: string) => code.indexOf(needle);
    expect(at("amount-changed")).toBeGreaterThan(-1);
    expect(at('refuse("amount-changed")')).toBeLessThan(at("customers.recordConfirmation("));
    expect(at("customers.recordConfirmation(")).toBeLessThan(at("executeCharge("));
    expect(at("decideDueCharge(")).toBeLessThan(at("executeCharge("));
    expect(code).not.toMatch(/\.charge\(|retry|setTimeout|setInterval|while\s*\(/);
  });

  it("replacing a card never removes a card at the provider (the customer id is the one that already holds the previous card)", () => {
    const code = read("lib", "billing", "customer-actions.ts");
    expect(code).not.toMatch(/removePaymentMethod|\.charge\(/);
    expect(code).toMatch(/savePaymentMethod\(/);
  });
});

describe("the customer's server actions", () => {
  const actions = read("app", "business", "dashboard", "sumit-subscription-actions.ts");

  it("is a server-actions file with exactly three actions, each resolving the owner from the session first", () => {
    expect(readFileSync(path.join(SRC, "app", "business", "dashboard", "sumit-subscription-actions.ts"), "utf8").startsWith('"use server"')).toBe(true);
    const names = [...actions.matchAll(/export async function (\w+)\(/g)].map((match) => match[1]).sort();
    expect(names).toEqual(["cancelSumitSubscriptionAction", "confirmSumitResumeAction", "updateSumitCardAction"]);
    for (const name of names) {
      const body = actions.slice(actions.indexOf(`export async function ${name}(`));
      expect(body.indexOf("await owner()"), name).toBeGreaterThan(-1);
      expect(body.indexOf("await owner()"), name).toBeLessThan(body.indexOf("createSupabase"));
    }
  });

  it("never lets the browser name the business or the owner, and refuses unexpected properties (a card field would be one)", () => {
    expect(actions).toMatch(/input\.registrationId !== me\.registrationId/);
    expect(actions).toMatch(/hasOnlyKeys\(input, TOP_LEVEL_KEYS\)/);
    expect(actions).toMatch(/hasOnlyKeys\(input, \["confirmedAmountAgorot", "consent"\]\)/);
    expect(actions).not.toMatch(/console\./);
  });

  it("resuming needs the explicit consent flag, the allow-list and a rate limit; cancelling has a rate limit too", () => {
    const resume = actions.slice(actions.indexOf("export async function confirmSumitResumeAction("), actions.indexOf("export async function cancelSumitSubscriptionAction("));
    expect(resume).toMatch(/input\.consent !== true/);
    expect(resume).toMatch(/getSumitRegistrationPayment\(me\.email\)/);
    expect(resume).toMatch(/checkRateLimit\(`sumit-resume:/);
    expect(actions.slice(actions.indexOf("export async function cancelSumitSubscriptionAction("))).toMatch(/checkRateLimit\(`sumit-cancel:/);
  });

  it("an unclear failure while resuming never invites a second try", () => {
    expect(actions).toMatch(/אל תנסו שוב/);
  });
});

describe("the customer's panel", () => {
  const panel = read("components", "business-dashboard", "SumitBillingPanel", "SumitBillingPanel.tsx");
  const data = read("lib", "billing", "customer-page-data.ts");

  it("holds no card data, token or customer id; the card form is the only place that touches a card, and it is given the REPLACEMENT action", () => {
    expect(panel).not.toMatch(/providerCustomerId|provider_customer_id|singleUseToken|cardNumber|cvv/i);
    expect(panel).toMatch(/saveAction=\{updateSumitCardAction\}/);
    expect(data).not.toMatch(/providerCustomerId|provider_customer_id/);
    expect(data).toMatch(/slice\(-4\)/);
  });

  it("the resume button is disabled until the box is ticked, and shows the amount that will be charged", () => {
    expect(panel).toMatch(/disabled=\{!consent \|\| pending\}/);
    expect(panel).toMatch(/אני מאשר\/ת חיוב של \{data\.resumeAmountLabel\}/);
  });

  it("the page data is null (the page stays as it was) when the billing migrations are not applied", () => {
    expect(data).toMatch(/catch \{[\s\S]*return null;/);
  });
});

describe("customer notices are honest", () => {
  it("neither email provider reports a transactional email as sent: both answer 'skipped' until the Resend module connects a real transport", () => {
    const mock = read("lib", "email", "mock-email-provider.ts");
    const edge = read("lib", "email", "supabase-edge-email-provider.ts");
    for (const [name, code] of [["mock", mock], ["edge", edge]] as const) {
      const method = code.slice(code.indexOf("sendTransactionalEmail("));
      expect(method, name).toMatch(/status: "skipped"/);
      expect(method, name).not.toMatch(/status: "sent"|functions\.invoke|fetch\(/);
    }
  });

  it("the delivery marks a notice sent only from the provider's own answer", () => {
    const code = read("lib", "billing", "deliver-notices.ts");
    expect(code).not.toMatch(/finishNotice\([^)]*"sent"/);
    expect(code).toMatch(/finishNotice\(notice\.id, result\.status,/);
  });

  it("a failed charge's notice is queued by the database inside the outcome's own transaction, not by application code", () => {
    const sql = readFileSync(path.join(ROOT, "supabase", "pending-migrations", "20261028000000_billing_customer_flows.sql"), "utf8");
    const apply = sql.slice(sql.indexOf("create or replace function public.apply_charge_outcome("));
    expect(apply).toMatch(/insert into public\.billing_notices[\s\S]*'charge_failed'/);
    // application code never writes the outbox: the only mention is the admin screen's read-only summary (a select)
    const mentions = walk(SRC).filter((file) => /billing_notices/.test(strip(readFileSync(file, "utf8")))).map(rel);
    expect(mentions).toEqual(["lib/admin/billing-attention-data.ts"]);
    expect(read("lib", "admin", "billing-attention-data.ts")).not.toMatch(/\.(insert|update|upsert|delete)\(/);
  });
});

describe("the third migration is prepared, not applied, and as closed as the others", () => {
  const dir = path.join(ROOT, "supabase", "pending-migrations");
  const sql = readFileSync(path.join(dir, "20261028000000_billing_customer_flows.sql"), "utf8");
  const code = sql.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");

  it("lives in pending-migrations with a matching rollback outside it", () => {
    expect(existsSync(path.join(dir, "rollback", "20261028990000_billing_customer_flows.DOWN.sql"))).toBe(true);
    expect(sql).toMatch(/NOT APPLIED/);
  });

  it("every new table has row level security and no access for anon / authenticated / public; every function is service_role only", () => {
    const tables = [...code.matchAll(/create table public\.(\w+)/g)].map((match) => match[1]);
    expect(tables.sort()).toEqual(["billing_customer_confirmations", "billing_notices"]);
    for (const table of tables) {
      expect(code, table).toMatch(new RegExp(`alter table public\\.${table} enable row level security`));
      expect(code, table).toMatch(new RegExp(`revoke all on table public\\.${table} from public, anon, authenticated`));
    }
    const functions = [...code.matchAll(/create (?:or replace )?function public\.(\w+)\(/g)].map((match) => match[1]);
    for (const name of functions) {
      expect(code, name).toMatch(new RegExp(`revoke all on function public\\.${name}\\([^)]*\\) from public, anon, authenticated`));
      expect(code, name).toMatch(new RegExp(`grant execute on function public\\.${name}\\([^)]*\\) to service_role`));
    }
    expect(code).not.toMatch(/grant [^;]* to (anon|authenticated|public)/i);
    // every function is a definer with a pinned search_path
    expect((code.match(/security definer/g) ?? []).length).toBe(functions.length);
    expect((code.match(/set search_path to 'public'/g) ?? []).length).toBe(functions.length);
  });

  it("nothing in it can charge or call out: no http extension, no cron, no provider", () => {
    expect(code).not.toMatch(/pg_net|http_post|cron\.schedule|net\.http/i);
  });
});
