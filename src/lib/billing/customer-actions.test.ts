import { describe, expect, it } from "vitest";
import { PaymentProviderError, type ChargeInput, type PaymentProvider, type PaymentResult } from "@/domain/payments/payment-provider";
import type { ApplyOutcomeRequest, BillingSettings, BillingStore, ClaimRequest } from "./billing-store";
import type { CancelRequest, CustomerBillingStore, ReplaceCardRequest, ResumeContext } from "./customer-store";
import { cancelOwnSubscription, confirmResume, updateCardForSubscription } from "./customer-actions";

/** The customer flows against in-memory stores and a mocked provider: the rules, the order, and that nothing is ever sent twice. (The same flows run against a real Postgres in scripts/billing-db-test.) */

const NOW = new Date("2026-11-27T12:00:00.000Z");
const TRIAL_END = new Date("2026-11-24T10:30:41.274Z");
const FAILED = new Date("2026-11-24T10:35:00.000Z");
const REG = "11111111-1111-4111-8111-111111111111";
const OWNER = "22222222-2222-4222-8222-222222222222";

const settings = (overrides: Partial<BillingSettings> = {}): BillingSettings => ({ automaticBillingEnabled: true, pilotOnly: true, customerFailureNoticesReady: true, maxChargesPerRun: 10, maxAmountAgorot: 200_000, ...overrides });
const context = (overrides: Partial<ResumeContext> = {}): ResumeContext => ({
  subscriptionId: "sub-1",
  registrationId: REG,
  businessName: "עסק",
  registrationStatus: "approved",
  status: "grace-period",
  planId: "plus",
  billingInterval: "monthly",
  trialEndsAt: TRIAL_END,
  currentPeriodEndsAt: null,
  paidCycles: 0,
  cancelAtPeriodEnd: false,
  paymentFailedAt: FAILED,
  lastPaymentFailedAt: FAILED,
  gracePeriodEndsAt: new Date("2026-12-01T10:35:00.000Z"),
  priceAmountIls: 39,
  priceVersion: "launch-2026",
  isLaunchPrice: true,
  launchPriceEndsAt: new Date("2027-10-25T09:30:41.274Z"),
  providerCustomerId: "2503329106",
  cardMask: "XXXXXXXXXXXX0772",
  cardUpdatedAt: new Date("2026-11-26T09:00:00.000Z"),
  pilotAllowed: true,
  hasOpenAttempt: false,
  confirmation: null,
  ...overrides,
});

function fakeCustomers(initial: ResumeContext | null, opts: { confirmationRefusal?: string; failReplace?: boolean; cancelRefusals?: string[] } = {}) {
  let ctx = initial;
  const log: string[] = [];
  const replaced: ReplaceCardRequest[] = [];
  const confirmations: number[] = [];
  const cancels: CancelRequest[] = [];
  const refusals = [...(opts.cancelRefusals ?? [])];
  const store: CustomerBillingStore = {
    async getResumeContext() {
      return ctx;
    },
    async replaceCard(request) {
      log.push("replaceCard");
      if (opts.failReplace) throw new Error("db down");
      replaced.push(request);
      return NOW;
    },
    async recordConfirmation(_reg, _owner, amount) {
      log.push("recordConfirmation");
      if (opts.confirmationRefusal) return { confirmationId: null, confirmedAt: null, expiresAt: null, refusedReason: opts.confirmationRefusal };
      confirmations.push(amount);
      if (ctx) ctx = { ...ctx, confirmation: { confirmedAt: new Date(NOW.getTime() - 5), amountAgorot: amount, expiresAt: new Date(NOW.getTime() + 86_400_000) } };
      return { confirmationId: "c1", confirmedAt: NOW, expiresAt: new Date(NOW.getTime() + 86_400_000), refusedReason: null };
    },
    async cancelSubscription(request) {
      log.push("cancelSubscription");
      cancels.push(request);
      const refusal = refusals.shift();
      return refusal ? { canceled: false, refusedReason: refusal, openAttemptRemains: false } : { canceled: true, refusedReason: null, openAttemptRemains: ctx?.hasOpenAttempt ?? false };
    },
  };
  return { store, log, replaced, confirmations, cancels, set: (next: ResumeContext | null) => (ctx = next) };
}

function fakeBilling(opts: { settings?: BillingSettings; claimRefusal?: string | null; failMark?: boolean; failApply?: boolean } = {}) {
  const log: string[] = [];
  const claims: ClaimRequest[] = [];
  const applied: ApplyOutcomeRequest[] = [];
  const unexpected = async () => {
    throw new Error("not expected");
  };
  const store: BillingStore = {
    async getSettings() {
      return opts.settings ?? settings();
    },
    listCandidates: unexpected,
    async claim(request) {
      log.push("claim");
      claims.push(request);
      return opts.claimRefusal ? { attemptId: null, refusedReason: opts.claimRefusal } : { attemptId: "attempt-1", refusedReason: null };
    },
    async markRequestSent() {
      log.push("markRequestSent");
      if (opts.failMark) throw new Error("db down");
      return { providerCustomerId: "2503329106", correlationRef: "NS-0123456789abcdef", requestSentAt: NOW };
    },
    async recordProviderAnswer() {
      log.push("recordProviderAnswer");
    },
    async applyOutcome(request) {
      log.push("applyOutcome");
      if (opts.failApply) throw new Error("db down");
      applied.push(request);
    },
    async recordAttentionEvent() {},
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
    async recordReconciliation() {},
    async abandonAttempt() {},
  };
  return { store, log, claims, applied };
}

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

function fakeProvider(opts: { charge?: (input: ChargeInput, n: number) => PaymentResult; saveThrows?: unknown; dryRun?: boolean } = {}) {
  const charges: ChargeInput[] = [];
  const saves: unknown[] = [];
  const provider = {
    id: "sumit",
    dryRun: opts.dryRun ?? false,
    async charge(input: ChargeInput) {
      charges.push(input);
      return (opts.charge ?? (() => paid()))(input, charges.length);
    },
    async savePaymentMethod(input: unknown) {
      saves.push(input);
      if (opts.saveThrows) throw opts.saveThrows;
      return { customerId: "2503329106", paymentMethodId: "55", cardMask: "XXXXXXXXXXXX1111" };
    },
  } as unknown as PaymentProvider;
  return { provider, charges, saves };
}

const resumeDeps = (customers: ReturnType<typeof fakeCustomers>, billing: ReturnType<typeof fakeBilling>, provider: ReturnType<typeof fakeProvider>, environment: "test" | "production" = "test") => ({
  billing: billing.store,
  customers: customers.store,
  provider: provider.provider,
  now: () => NOW,
  environment,
  newRunId: () => "run-1",
});
const confirm = (deps: ReturnType<typeof resumeDeps>, amount = 3900) => confirmResume(deps, { registrationId: REG, ownerId: OWNER, confirmedAmountAgorot: amount });

describe("updateCardForSubscription", () => {
  const payer = { name: "דנה כהן", email: "dana@example.com", phone: "0501234567" };

  it("attaches the new card to the SAME provider customer and records the replacement; it charges nothing", async () => {
    const c = fakeCustomers(context());
    const p = fakeProvider();
    const result = await updateCardForSubscription({ customers: c.store, provider: p.provider }, { registrationId: REG, ownerId: OWNER, payer, singleUseToken: "tok" });
    expect(result).toEqual({ status: "updated", recoveryNext: true });
    expect(p.saves).toEqual([{ externalCustomerId: REG, customer: { name: "דנה כהן", email: "dana@example.com", phone: "0501234567" }, paymentToken: "tok" }]);
    expect(c.replaced).toEqual([{ registrationId: REG, ownerId: OWNER, customerId: "2503329106", paymentMethodId: "55", cardMask: "XXXXXXXXXXXX1111" }]);
    expect(p.charges).toEqual([]);
  });

  it("a healthy subscription replaces its card without a recovery step; an ended or canceling one cannot", async () => {
    const ok = await updateCardForSubscription({ customers: fakeCustomers(context({ status: "active", paidCycles: 1 })).store, provider: fakeProvider().provider }, { registrationId: REG, ownerId: OWNER, payer, singleUseToken: "tok" });
    expect(ok).toEqual({ status: "updated", recoveryNext: false });
    for (const ctx of [context({ status: "canceled" }), context({ status: "expired" }), context({ cancelAtPeriodEnd: true }), null]) {
      const p = fakeProvider();
      const result = await updateCardForSubscription({ customers: fakeCustomers(ctx).store, provider: p.provider }, { registrationId: REG, ownerId: OWNER, payer, singleUseToken: "tok" });
      expect(result.status).toBe("refused");
      expect(p.saves).toEqual([]);
    }
  });

  it("a rejected card records nothing; a database failure after the provider saved it is reported and the card is not removed", async () => {
    const rejected = fakeCustomers(context());
    expect(await updateCardForSubscription({ customers: rejected.store, provider: fakeProvider({ saveThrows: new PaymentProviderError("rejected", "declined") }).provider }, { registrationId: REG, ownerId: OWNER, payer, singleUseToken: "tok" })).toEqual({ status: "refused", reason: "rejected" });
    expect(rejected.replaced).toEqual([]);

    const broken = fakeCustomers(context(), { failReplace: true });
    expect(await updateCardForSubscription({ customers: broken.store, provider: fakeProvider().provider }, { registrationId: REG, ownerId: OWNER, payer, singleUseToken: "tok" })).toEqual({ status: "refused", reason: "record-failed" });
  });
});

describe("confirmResume", () => {
  it("the card was replaced and the customer confirmed the exact amount: the confirmation is stored, then ONE charge, claimed after the customer's confirmation", async () => {
    const c = fakeCustomers(context());
    const b = fakeBilling();
    const p = fakeProvider();
    expect(await confirm(resumeDeps(c, b, p))).toEqual({ status: "paid" });
    expect(c.log).toEqual(["recordConfirmation"]);
    expect(c.confirmations).toEqual([3900]);
    expect(b.claims).toHaveLength(1);
    expect(b.claims[0]).toMatchObject({ subscriptionId: "sub-1", cycleIndex: 0, kind: "charge", amountAgorot: 3900, afterCustomerConfirmation: true, mode: "capture" });
    expect(b.log).toEqual(["claim", "markRequestSent", "recordProviderAnswer", "applyOutcome"]);
    expect(p.charges).toHaveLength(1);
    expect(p.charges[0]).toMatchObject({ amountAgorot: 3900, vatIncluded: true, sendDocumentByEmail: true });
    expect(b.applied[0]).toMatchObject({ outcome: "succeeded", providerPaymentId: "PAY-1" });
    expect(b.applied[0].patch).toMatchObject({ status: "active" });
  });

  it("nothing is stored and nothing is charged until BOTH halves exist: no new card, a stale amount, billing off, an open attempt, our price hold, a person needed", async () => {
    const cases: Array<[string, ResumeContext, number, BillingSettings, string]> = [
      ["no new card", context({ cardUpdatedAt: null }), 3900, settings(), "needs-card"],
      ["card older than the failure", context({ cardUpdatedAt: new Date(FAILED.getTime() - 1000) }), 3900, settings(), "needs-card"],
      ["a different amount than due", context(), 4900, settings(), "amount-changed"],
      ["billing off", context(), 3900, settings({ automaticBillingEnabled: false }), "billing-off"],
      ["an open attempt", context({ hasOpenAttempt: true }), 3900, settings(), "in-progress"],
      ["our hold", context({ launchPriceEndsAt: new Date("2026-11-01T00:00:00.000Z") }), 3900, settings(), "price-hold"],
      ["healthy subscription", context({ status: "active", paidCycles: 1 }), 3900, settings(), "not-needed"],
      ["production without failure notices", context(), 3900, settings({ customerFailureNoticesReady: false }), "notices-not-ready"],
    ];
    for (const [label, ctx, amount, s, reason] of cases) {
      const c = fakeCustomers(ctx);
      const b = fakeBilling({ settings: s });
      const p = fakeProvider();
      const result = await confirm(resumeDeps(c, b, p, label.startsWith("production") ? "production" : "test"), amount);
      expect(result, label).toEqual({ status: "refused", reason });
      expect(c.log, label).toEqual([]);
      expect(b.claims, label).toEqual([]);
      expect(p.charges, label).toEqual([]);
    }
  });

  it("an unknown subscription is refused", async () => {
    const c = fakeCustomers(null);
    expect(await confirm(resumeDeps(c, fakeBilling(), fakeProvider()))).toEqual({ status: "refused", reason: "not-found" });
  });

  it("when the database refuses to store the confirmation or to claim, nothing is sent", async () => {
    const stored = fakeCustomers(context(), { confirmationRefusal: "card-not-updated-after-failure" });
    const p1 = fakeProvider();
    expect(await confirm(resumeDeps(stored, fakeBilling(), p1))).toEqual({ status: "refused", reason: "confirmation-refused", detail: "card-not-updated-after-failure" });
    expect(p1.charges).toEqual([]);

    const p2 = fakeProvider();
    const b2 = fakeBilling({ claimRefusal: "open-attempt" });
    expect(await confirm(resumeDeps(fakeCustomers(context()), b2, p2))).toEqual({ status: "refused", reason: "claim-refused", detail: "open-attempt" });
    expect(p2.charges).toEqual([]);
  });

  it("a declined charge is reported as declined, a failed attempt record is never repeated, and an unclear answer is 'uncertain' - never a second request", async () => {
    const declined = fakeProvider({ charge: () => { throw new PaymentProviderError("rejected", "declined"); } });
    const b = fakeBilling();
    expect(await confirm(resumeDeps(fakeCustomers(context()), b, declined))).toEqual({ status: "declined" });
    expect(declined.charges).toHaveLength(1);
    expect(b.applied[0]).toMatchObject({ outcome: "rejected", attention: "failed-unverified" });

    const timeout = fakeProvider({ charge: () => { throw new PaymentProviderError("network", "timeout"); } });
    expect(await confirm(resumeDeps(fakeCustomers(context()), fakeBilling(), timeout))).toEqual({ status: "uncertain" });
    expect(timeout.charges).toHaveLength(1);

    const lost = fakeBilling({ failApply: true });
    const p3 = fakeProvider();
    expect(await confirm(resumeDeps(fakeCustomers(context()), lost, p3))).toEqual({ status: "uncertain" });
    expect(p3.charges).toHaveLength(1);

    const notMarked = fakeBilling({ failMark: true });
    const p4 = fakeProvider();
    expect(await confirm(resumeDeps(fakeCustomers(context()), notMarked, p4))).toEqual({ status: "refused", reason: "in-progress" });
    expect(p4.charges).toEqual([]);
  });

  it("a dry run only validates the card: nothing is recorded as paid", async () => {
    const b = fakeBilling();
    const p = fakeProvider({ dryRun: true, charge: () => paid({ status: "authorised", mode: "authorise-only" }) });
    expect(await confirm(resumeDeps(fakeCustomers(context()), b, p))).toEqual({ status: "validated-only" });
    expect(b.applied[0]).toMatchObject({ outcome: "authorised" });
    expect(b.applied[0].transaction).toBeNull();
  });
});

describe("cancelOwnSubscription", () => {
  it("cancels with the pure decision (access to the end of what was paid) and reports the date", async () => {
    const periodEnd = new Date("2026-12-24T10:30:41.274Z");
    const c = fakeCustomers(context({ status: "active", paidCycles: 1, currentPeriodEndsAt: periodEnd, paymentFailedAt: null, gracePeriodEndsAt: null }));
    const result = await cancelOwnSubscription({ customers: c.store, now: () => NOW }, { registrationId: REG, ownerId: OWNER });
    expect(result).toEqual({ status: "canceled", accessUntil: periodEnd, openAttemptRemains: false });
    expect(c.cancels).toHaveLength(1);
    expect(c.cancels[0]).toMatchObject({ registrationId: REG, ownerId: OWNER, expectedStatus: "active", patch: { status: "canceled", cancel_at_period_end: true, next_billing_at: null, current_period_ends_at: periodEnd.toISOString() } });
  });

  it("tells the customer when a charge is still open, and refuses an ended or unknown subscription", async () => {
    const open = fakeCustomers(context({ status: "active", paidCycles: 1, currentPeriodEndsAt: new Date("2026-12-24T10:30:41.274Z"), hasOpenAttempt: true }));
    expect(await cancelOwnSubscription({ customers: open.store, now: () => NOW }, { registrationId: REG, ownerId: OWNER })).toMatchObject({ status: "canceled", openAttemptRemains: true });
    expect(await cancelOwnSubscription({ customers: fakeCustomers(context({ status: "canceled" })).store, now: () => NOW }, { registrationId: REG, ownerId: OWNER })).toEqual({ status: "refused", reason: "already-ended" });
    expect(await cancelOwnSubscription({ customers: fakeCustomers(null).store, now: () => NOW }, { registrationId: REG, ownerId: OWNER })).toEqual({ status: "refused", reason: "not-found" });
  });

  it("if the subscription changed between the read and the write, the decision is taken once more on the fresh state - and no more than once", async () => {
    const ctx = context({ status: "active", paidCycles: 1, currentPeriodEndsAt: new Date("2026-12-24T10:30:41.274Z") });
    const once = fakeCustomers(ctx, { cancelRefusals: ["stale"] });
    expect((await cancelOwnSubscription({ customers: once.store, now: () => NOW }, { registrationId: REG, ownerId: OWNER })).status).toBe("canceled");
    expect(once.cancels).toHaveLength(2);
    const twice = fakeCustomers(ctx, { cancelRefusals: ["stale", "stale"] });
    expect(await cancelOwnSubscription({ customers: twice.store, now: () => NOW }, { registrationId: REG, ownerId: OWNER })).toEqual({ status: "refused", reason: "changed-meanwhile" });
    expect(twice.cancels).toHaveLength(2);
  });
});
