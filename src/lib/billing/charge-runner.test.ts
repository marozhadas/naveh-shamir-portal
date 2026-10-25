import { describe, expect, it } from "vitest";
import { PaymentProviderError, type ChargeInput, type PaymentProvider, type PaymentResult } from "@/domain/payments/payment-provider";
import { launchPriceEndsAt } from "@/domain/billing/billing-schedule";
import { runDueCharges, type RunDeps } from "./charge-runner";
import type { ApplyOutcomeRequest, BillingSettings, BillingStore, ChargeCandidate, ClaimRequest } from "./billing-store";

/** The runner's behaviour with an in-memory store and a mocked provider: the ORDER of the steps and the absence of any retry. (The same runner runs against a real Postgres in scripts/billing-db-test.) */

const NOW = new Date("2026-11-24T10:35:00.000Z");
const JOIN = new Date("2026-10-25T10:30:41.274Z");
const TRIAL_END = new Date(JOIN.getTime() + 30 * 86_400_000);

const settings = (overrides: Partial<BillingSettings> = {}): BillingSettings => ({ automaticBillingEnabled: true, pilotOnly: true, customerFailureNoticesReady: false, maxChargesPerRun: 10, maxAmountAgorot: 200_000, ...overrides });
const candidate = (id: string, overrides: Partial<ChargeCandidate> = {}): ChargeCandidate => ({
  subscriptionId: id,
  registrationId: `reg-${id}`,
  status: "trialing",
  planId: "plus",
  billingInterval: "monthly",
  trialEndsAt: TRIAL_END,
  paidCycles: 0,
  cancelAtPeriodEnd: false,
  paymentFailedAt: null,
  priceAmountIls: 39,
  priceVersion: "launch-2026",
  isLaunchPrice: true,
  launchPriceEndsAt: launchPriceEndsAt(JOIN),
  providerCustomerId: "2503329106",
  pilotAllowed: true,
  ...overrides,
});
const paid = (overrides: Partial<PaymentResult> = {}): PaymentResult => ({
  paymentId: "PAY-1",
  customerId: "2503329106",
  status: "succeeded",
  mode: "capture",
  reportedValid: true,
  unconfirmedReason: null,
  requiresReconciliation: false,
  amountAgorot: 3900,
  occurredAt: NOW.toISOString(),
  providerStatusText: "000",
  documentUrl: null,
  documentId: "DOC-1",
  cardMask: null,
  ...overrides,
});

function fakeStore(opts: { settings?: BillingSettings; candidates?: ChargeCandidate[]; claimRefusal?: string | null; failMark?: boolean; failAnswer?: boolean; failApply?: boolean } = {}) {
  const log: string[] = [];
  const applied: ApplyOutcomeRequest[] = [];
  const claims: ClaimRequest[] = [];
  const attention: string[] = [];
  const store: BillingStore = {
    async getSettings() {
      return opts.settings ?? settings();
    },
    async listCandidates() {
      return opts.candidates ?? [];
    },
    async claim(request) {
      log.push("claim");
      claims.push(request);
      return opts.claimRefusal ? { attemptId: null, refusedReason: opts.claimRefusal } : { attemptId: `attempt-${claims.length}`, refusedReason: null };
    },
    async markRequestSent() {
      log.push("markRequestSent");
      if (opts.failMark) throw new Error("db down");
      return { providerCustomerId: "2503329106", correlationRef: "NS-0123456789abcdef", requestSentAt: NOW };
    },
    async recordProviderAnswer() {
      log.push("recordProviderAnswer");
      if (opts.failAnswer) throw new Error("db down");
    },
    async applyOutcome(request) {
      log.push("applyOutcome");
      if (opts.failApply) throw new Error("db down");
      applied.push(request);
    },
    async recordAttentionEvent(request) {
      log.push("recordAttentionEvent");
      attention.push(request.providerEventId);
    },
    async sweepStaleClaims() {
      return 0;
    },
    async escalateUncertainAttempts() {
      return 0;
    },
    async listOpenAttempts() {
      return [];
    },
    async getAttempt() {
      return null;
    },
    async recordReconciliation() {
      log.push("recordReconciliation");
    },
    async abandonAttempt() {
      log.push("abandonAttempt");
    },
  };
  return { store, log, applied, claims, attention };
}

function fakeProvider(script: (input: ChargeInput, n: number) => PaymentResult, dryRun = false) {
  const charges: ChargeInput[] = [];
  const events: string[] = [];
  const provider = {
    id: "sumit",
    dryRun,
    async charge(input: ChargeInput) {
      events.push("charge");
      charges.push(input);
      return script(input, charges.length);
    },
    async getPayment() {
      throw new Error("not expected");
    },
    async listPayments() {
      throw new Error("not expected");
    },
    async savePaymentMethod() {
      throw new Error("not expected");
    },
    async getPaymentMethod() {
      throw new Error("not expected");
    },
    async removePaymentMethod() {
      throw new Error("not expected");
    },
  } as unknown as PaymentProvider;
  return { provider, charges, events };
}

const deps = (store: BillingStore, provider: PaymentProvider, extra: Partial<RunDeps> = {}): RunDeps => ({ store, provider, now: () => NOW, environment: "test", runId: "run-1", ...extra });

describe("the order of the steps - and the provider is asked exactly once", () => {
  it("claim, then mark the request, then ONE charge, then the answer is written down, then the outcome is applied", async () => {
    const f = fakeStore({ candidates: [candidate("s1")] });
    const sequence: string[] = [];
    const base = fakeProvider(() => paid());
    const provider = { ...base.provider, charge: async (input: ChargeInput) => { sequence.push("charge"); return base.provider.charge(input); } } as PaymentProvider;
    const store: BillingStore = new Proxy(f.store, { get: (target, key: string) => (typeof target[key as keyof BillingStore] === "function" ? async (...args: never[]) => { sequence.push(key); return (target[key as keyof BillingStore] as (...a: never[]) => unknown)(...args); } : undefined) });
    const report = await runDueCharges(deps(store, provider));
    expect(report).toMatchObject({ charged: 1, providerCalls: 1 });
    expect(sequence.filter((step) => ["claim", "markRequestSent", "charge", "recordProviderAnswer", "applyOutcome"].includes(step))).toEqual(["claim", "markRequestSent", "charge", "recordProviderAnswer", "applyOutcome"]);
  });

  it("the request carries the attempt's correlation, the VAT-included amount and the document-by-email flag", async () => {
    const f = fakeStore({ candidates: [candidate("s1")] });
    const p = fakeProvider(() => paid());
    await runDueCharges(deps(f.store, p.provider));
    expect(p.charges[0]).toEqual({ customerId: "2503329106", amountAgorot: 3900, description: "Plus - Naveh Shamir", uniqueKey: "NS-0123456789abcdef", vatIncluded: true, sendDocumentByEmail: true });
    expect(f.claims[0]).toMatchObject({ cycleIndex: 0, kind: "charge", amountAgorot: 3900, mode: "capture", environment: "test", afterCustomerConfirmation: false });
    expect(f.applied[0]).toMatchObject({ outcome: "succeeded", providerPaymentId: "PAY-1", providerDocumentId: "DOC-1", activatePlan: true, businessEvent: "subscription_activated" });
  });

  it("an error from the provider is ONE call, an uncertain outcome, and no retry in the same run", async () => {
    const f = fakeStore({ candidates: [candidate("s1")] });
    const p = fakeProvider(() => {
      throw new PaymentProviderError("network", "timeout");
    });
    const report = await runDueCharges(deps(f.store, p.provider));
    expect(p.charges).toHaveLength(1);
    expect(report).toMatchObject({ uncertain: 1, charged: 0, providerCalls: 1 });
    expect(f.applied[0]).toMatchObject({ outcome: "uncertain", patch: {}, transaction: null, attention: "uncertain-needs-reconciliation" });
  });

  it("a provider business error is a failed-unverified outcome (grace opens) - still one call", async () => {
    const f = fakeStore({ candidates: [candidate("s1")] });
    const p = fakeProvider(() => {
      throw new PaymentProviderError("rejected", "rejected", "declined");
    });
    expect(await runDueCharges(deps(f.store, p.provider))).toMatchObject({ failed: 1, providerCalls: 1 });
    expect(f.applied[0]).toMatchObject({ outcome: "rejected", error: "declined", attention: "failed-unverified", businessEvent: "payment_failed" });
    expect(f.applied[0].patch).toMatchObject({ status: "grace-period" });
  });
});

describe("nothing is sent unless every database step before it succeeded", () => {
  it("a refused claim means no request and no further steps for that subscription", async () => {
    const f = fakeStore({ candidates: [candidate("s1")], claimRefusal: "open-attempt" });
    const p = fakeProvider(() => paid());
    const report = await runDueCharges(deps(f.store, p.provider));
    expect(p.charges).toHaveLength(0);
    expect(report.claimRefused).toEqual({ "open-attempt": 1 });
    expect(f.log).toEqual(["claim"]);
  });

  it("if the request cannot be marked as about to be sent, NOTHING is sent and the run stops", async () => {
    const f = fakeStore({ candidates: [candidate("s1"), candidate("s2")], failMark: true });
    const p = fakeProvider(() => paid());
    const report = await runDueCharges(deps(f.store, p.provider));
    expect(report.aborted).toBe("could-not-mark-request");
    expect(p.charges).toHaveLength(0);
    expect(f.claims).toHaveLength(1); // the second subscription is not even tried
  });

  it("if the answer cannot be written down the outcome is still applied", async () => {
    const f = fakeStore({ candidates: [candidate("s1")], failAnswer: true });
    const p = fakeProvider(() => paid());
    expect(await runDueCharges(deps(f.store, p.provider))).toMatchObject({ charged: 1 });
    expect(f.applied).toHaveLength(1);
  });

  it("if the outcome cannot be saved, the run stops at once: no second subscription, and the first is never charged again", async () => {
    const f = fakeStore({ candidates: [candidate("s1"), candidate("s2")], failApply: true });
    const p = fakeProvider(() => paid());
    const report = await runDueCharges(deps(f.store, p.provider));
    expect(report.aborted).toBe("could-not-save-outcome");
    expect(p.charges).toHaveLength(1);
    expect(report).toMatchObject({ charged: 0, providerCalls: 1 });
  });
});

describe("the guards of a run", () => {
  it("billing off: nothing is listed or claimed", async () => {
    const f = fakeStore({ settings: settings({ automaticBillingEnabled: false }), candidates: [candidate("s1")] });
    const p = fakeProvider(() => paid());
    expect((await runDueCharges(deps(f.store, p.provider))).disabled).toBe(true);
    expect(f.log).toEqual([]);
    expect(p.charges).toHaveLength(0);
  });

  it("production needs the customer failure notices to be ready, and never runs a dry run", async () => {
    const notReady = fakeStore({ candidates: [candidate("s1")] });
    const p = fakeProvider(() => paid());
    expect((await runDueCharges(deps(notReady.store, p.provider, { environment: "production" }))).blocked).toBe("production-notices-not-ready");
    const ready = fakeStore({ settings: settings({ customerFailureNoticesReady: true }), candidates: [candidate("s1")] });
    const dry = fakeProvider(() => paid({ mode: "authorise-only", status: "authorised" }), true);
    expect((await runDueCharges(deps(ready.store, dry.provider, { environment: "production" }))).blocked).toBe("dry-run-in-production");
    expect(dry.charges).toHaveLength(0);
    expect(ready.claims).toHaveLength(0);
    const go = fakeProvider(() => paid());
    expect((await runDueCharges(deps(ready.store, go.provider, { environment: "production" }))).charged).toBe(1);
    expect(ready.claims[0].environment).toBe("production");
  });

  it("a dry run is recorded as authorised with NO subscription change, transaction, event or activation", async () => {
    const f = fakeStore({ candidates: [candidate("s1")] });
    const p = fakeProvider((input) => paid({ mode: "authorise-only", status: "authorised", amountAgorot: input.amountAgorot }), true);
    const report = await runDueCharges(deps(f.store, p.provider));
    expect(report).toMatchObject({ authorised: 1, charged: 0 });
    expect(f.claims[0].mode).toBe("authorise-only");
    expect(f.applied[0]).toMatchObject({ outcome: "authorised", patch: {}, transaction: null, businessEvent: null, activatePlan: false, attention: null });
  });

  it("the limit never exceeds the settings' cap", async () => {
    let asked = 0;
    const f = fakeStore({ settings: settings({ maxChargesPerRun: 3 }), candidates: [] });
    const store: BillingStore = { ...f.store, listCandidates: async (limit) => { asked = limit; return []; } };
    await runDueCharges(deps(store, fakeProvider(() => paid()).provider, { limit: 50 }));
    expect(asked).toBe(3);
  });
});

describe("what is not charged", () => {
  it("a charge after the launch year is held: no claim, no request, one idempotent attention item", async () => {
    const old = candidate("s1", { launchPriceEndsAt: new Date("2026-11-01T00:00:00.000Z") });
    const f = fakeStore({ candidates: [old] });
    const p = fakeProvider(() => paid());
    const report = await runDueCharges(deps(f.store, p.provider));
    expect(report.skipped).toEqual({ "price-not-defined": 1 });
    expect(f.attention).toEqual(["price-hold:s1:cycle-0"]);
    expect(f.claims).toHaveLength(0);
    expect(p.charges).toHaveLength(0);
  });

  it("a due charge without a usable card is raised to a person, never attempted", async () => {
    const f = fakeStore({ candidates: [candidate("s1", { providerCustomerId: null })] });
    const p = fakeProvider(() => paid());
    const report = await runDueCharges(deps(f.store, p.provider));
    expect(report.skipped).toEqual({ "no-usable-card": 1 });
    expect(f.attention).toEqual(["skip-no-usable-card:s1:cycle-0"]);
    expect(p.charges).toHaveLength(0);
  });

  it("the schedule never charges after a failure: grace and past-due candidates are skipped", async () => {
    const f = fakeStore({ candidates: [candidate("g", { status: "grace-period", paidCycles: 1, paymentFailedAt: new Date("2026-11-20T00:00:00Z") }), candidate("p", { status: "past-due", paidCycles: 1, paymentFailedAt: new Date("2026-10-01T00:00:00Z") })] });
    const p = fakeProvider(() => paid());
    const report = await runDueCharges(deps(f.store, p.provider));
    expect(report.skipped).toEqual({ "in-grace-no-automatic-retry": 1, "past-due-charges-stopped": 1 });
    expect(p.charges).toHaveLength(0);
  });
});
