import { describe, expect, it } from "vitest";
import type { PaymentProvider } from "@/domain/payments/payment-provider";
import type { BillingSettings, BillingStore } from "./billing-store";
import { handleBillingRun, isRunnerEnabled, MIN_SECRET_LENGTH, type EndpointDeps } from "./billing-endpoint";

/** The disabled scheduler endpoint: nothing is read, constructed or charged before the request is authorised. */

const SECRET = "s".repeat(MIN_SECRET_LENGTH + 8);
const NOW = new Date("2026-11-24T10:35:00.000Z");
const settings = (automaticBillingEnabled: boolean): BillingSettings => ({ automaticBillingEnabled, pilotOnly: true, customerFailureNoticesReady: false, maxChargesPerRun: 10, maxAmountAgorot: 200_000 });

function makeDeps(opts: { env?: EndpointDeps["env"]; provider?: PaymentProvider | null; providerThrows?: boolean; dbOn?: boolean; storeFails?: boolean } = {}) {
  const log: string[] = [];
  const store: BillingStore = {
    async getSettings() {
      log.push("getSettings");
      if (opts.storeFails) throw new Error("db down");
      return settings(opts.dbOn ?? false);
    },
    async listCandidates() {
      log.push("listCandidates");
      return [];
    },
    async claim() {
      log.push("claim");
      return { attemptId: null, refusedReason: "x" };
    },
    async markRequestSent() {
      throw new Error("not expected");
    },
    async recordProviderAnswer() {
      throw new Error("not expected");
    },
    async applyOutcome() {
      throw new Error("not expected");
    },
    async recordAttentionEvent() {},
    async sweepStaleClaims() {
      log.push("sweepStaleClaims");
      return 0;
    },
    async escalateUncertainAttempts() {
      log.push("escalateUncertainAttempts");
      return 0;
    },
    async listOpenAttempts() {
      log.push("listOpenAttempts");
      return [];
    },
    async getAttempt() {
      return null;
    },
    async recordReconciliation() {},
    async abandonAttempt() {},
  };
  const provider = (opts.provider === undefined ? ({ id: "sumit", dryRun: true } as unknown as PaymentProvider) : opts.provider) as PaymentProvider | null;
  const deps: EndpointDeps = {
    env: opts.env ?? { BILLING_RUNNER_ENABLED: "true", BILLING_RUNNER_SECRET: SECRET },
    getStore: () => {
      log.push("getStore");
      return store;
    },
    getProvider: () => {
      log.push("getProvider");
      if (opts.providerThrows) throw new Error("not configured");
      return provider;
    },
    getEnvironment: () => "test",
    now: () => NOW,
    newRunId: () => "run-1",
  };
  return { deps, log };
}

const post = (secret?: string, method = "POST") => new Request("https://example.test/api/billing/run", { method, headers: secret === undefined ? {} : { authorization: `Bearer ${secret}` } });

describe("isRunnerEnabled", () => {
  it("is on only for the exact string true with a long enough secret", () => {
    expect(isRunnerEnabled({ BILLING_RUNNER_ENABLED: "true", BILLING_RUNNER_SECRET: SECRET })).toBe(true);
    expect(isRunnerEnabled({})).toBe(false);
    expect(isRunnerEnabled({ BILLING_RUNNER_ENABLED: "TRUE", BILLING_RUNNER_SECRET: SECRET })).toBe(false);
    expect(isRunnerEnabled({ BILLING_RUNNER_ENABLED: "1", BILLING_RUNNER_SECRET: SECRET })).toBe(false);
    expect(isRunnerEnabled({ BILLING_RUNNER_ENABLED: "true", BILLING_RUNNER_SECRET: "short" })).toBe(false);
    expect(isRunnerEnabled({ BILLING_RUNNER_ENABLED: "true" })).toBe(false);
  });
});

describe("handleBillingRun - authorisation comes first and every refusal looks like a missing route", () => {
  const refusals: [string, () => { deps: EndpointDeps; log: string[] }, Request][] = [
    ["GET", () => makeDeps(), post(SECRET, "GET")],
    ["disabled (switch unset)", () => makeDeps({ env: { BILLING_RUNNER_SECRET: SECRET } }), post(SECRET)],
    ["disabled (switch TRUE)", () => makeDeps({ env: { BILLING_RUNNER_ENABLED: "TRUE", BILLING_RUNNER_SECRET: SECRET } }), post(SECRET)],
    ["no secret configured", () => makeDeps({ env: { BILLING_RUNNER_ENABLED: "true" } }), post(SECRET)],
    ["short secret", () => makeDeps({ env: { BILLING_RUNNER_ENABLED: "true", BILLING_RUNNER_SECRET: "short" } }), post("short")],
    ["no header", () => makeDeps(), post()],
    ["wrong secret", () => makeDeps(), post("w".repeat(SECRET.length))],
    ["wrong length secret", () => makeDeps(), post("w")],
    ["not a bearer header", () => makeDeps(), new Request("https://example.test/api/billing/run", { method: "POST", headers: { authorization: SECRET } })],
  ];
  for (const [name, build, request] of refusals) {
    it(`${name}: 404, empty body, and no store or provider is constructed`, async () => {
      const { deps, log } = build();
      const response = await handleBillingRun(request, deps);
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("");
      expect(log).toEqual([]);
    });
  }
});

describe("handleBillingRun - an authorised call", () => {
  it("without a configured provider (null or thrown) it charges and reconciles nothing, says so, and still delivers the notices", async () => {
    for (const opts of [{ provider: null }, { providerThrows: true }]) {
      const { deps, log } = makeDeps(opts);
      let noticesBuilt = 0;
      deps.getNotices = () => {
        noticesBuilt += 1;
        return {
          store: { enqueueDueNotices: async () => 0, claimPendingNotices: async () => [], finishNotice: async () => {} } as never,
          send: async () => ({ status: "sent" as const }),
          resolveEmail: async () => null,
          siteOrigin: "https://example.test",
        };
      };
      const response = await handleBillingRun(post(SECRET), deps);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.ok).toBe(true);
      expect(body.chargingSkipped).toBe("provider-not-configured");
      expect(body.notices).toMatchObject({ claimed: 0, sent: 0 });
      expect(noticesBuilt).toBe(1);
      for (const touched of ["getStore", "claim", "listCandidates", "listOpenAttempts", "sweepStaleClaims"]) expect(log).not.toContain(touched);
    }
  });

  it("with the database switch off the run does nothing: bookkeeping and reconciliation only, no claim", async () => {
    const { deps, log } = makeDeps({ dbOn: false });
    const response = await handleBillingRun(post(SECRET), deps);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(body.ok).toBe(true);
    expect(log).not.toContain("claim");
    expect(log).not.toContain("listCandidates");
  });

  it("runs bookkeeping first, then reconciliation, then the due charges", async () => {
    const { deps, log } = makeDeps({ dbOn: true });
    const response = await handleBillingRun(post(SECRET), deps);
    expect(response.status).toBe(200);
    const at = (name: string) => log.indexOf(name);
    expect(at("sweepStaleClaims")).toBeGreaterThan(-1);
    expect(at("sweepStaleClaims")).toBeLessThan(at("listOpenAttempts"));
    expect(at("listOpenAttempts")).toBeLessThan(at("listCandidates"));
  });

  it("returns only counts: no secret, id or customer data in the body", async () => {
    const { deps } = makeDeps({ dbOn: true });
    const text = await (await handleBillingRun(post(SECRET), deps)).text();
    expect(text).not.toContain(SECRET);
    expect(text).not.toMatch(/Bearer|apikey|customer/i);
  });

  it("a failure inside the run answers 500 with a reason only, and leaks no message", async () => {
    const { deps } = makeDeps({ storeFails: true });
    const response = await handleBillingRun(post(SECRET), deps);
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ ok: false, reason: "run-failed" });
    expect(text).not.toContain("db down");
  });
});

describe("the purged trial images are deleted only when switched on, and only after authorisation", () => {
  const report = { businesses: 1, filesDeleted: 3, kept: 1, failed: 0 };

  it("without the switch nothing is deleted", async () => {
    const { deps } = makeDeps();
    expect(await (await handleBillingRun(post(SECRET), deps)).json()).toMatchObject({ ok: true, media: null });
    expect(await (await handleBillingRun(post(SECRET), { ...deps, getMediaCleanup: () => null })).json()).toMatchObject({ media: null });
  });

  it("switched on it runs once and returns counts only; an unauthorised call never runs it", async () => {
    let calls = 0;
    const { deps } = makeDeps();
    const withCleanup: EndpointDeps = { ...deps, getMediaCleanup: () => async () => (calls++, report) };
    expect((await handleBillingRun(post("wrong".repeat(12)), withCleanup)).status).toBe(404);
    expect(calls).toBe(0);
    expect(await (await handleBillingRun(post(SECRET), withCleanup)).json()).toMatchObject({ ok: true, media: report });
    expect(calls).toBe(1);
  });

  it("a cleanup failure does not turn the run into a failure", async () => {
    const { deps } = makeDeps();
    const failing: EndpointDeps = { ...deps, getMediaCleanup: () => async () => { throw new Error("boom"); } };
    const response = await handleBillingRun(post(SECRET), failing);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, media: { errored: true } });
  });
});
