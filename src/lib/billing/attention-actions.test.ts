import { describe, expect, it } from "vitest";
import type { PaymentProvider } from "@/domain/payments/payment-provider";
import type { ApplyOutcomeRequest, AttemptDetail, BillingStore, ReconciliationRecord } from "./billing-store";
import { abandonAttemptNothingCharged, confirmPaymentRecorded, reconcileAttemptNow } from "./attention-actions";

/** What a person can do with an uncertain charge, against an in-memory store. Nothing here may charge, and a payment is recorded only with proof. */

const NOW = new Date("2026-11-27T10:00:00.000Z");
const ATTEMPT_ID = "11111111-1111-4111-8111-111111111111";
const ADMIN_ID = "22222222-2222-4222-8222-222222222222";

const detail = (overrides: Partial<AttemptDetail> = {}): AttemptDetail => ({
  attemptId: ATTEMPT_ID,
  subscriptionId: "sub-1",
  registrationId: "reg-1",
  status: "uncertain",
  mode: "capture",
  kind: "renewal",
  cycleIndex: 2,
  dueAt: new Date("2026-11-24T10:00:00.000Z"),
  periodStart: new Date("2026-11-24T10:00:00.000Z"),
  periodEnd: new Date("2026-12-24T10:00:00.000Z"),
  amountAgorot: 3900,
  claimedAt: new Date("2026-11-24T10:01:00.000Z"),
  requestSentAt: new Date("2026-11-24T10:01:01.000Z"),
  answeredAt: null,
  providerCustomerId: "2503329106",
  providerPaymentId: null,
  providerValid: null,
  providerAmountAgorot: null,
  correlationRef: "NS-0123456789abcdef",
  providerDocumentId: null,
  escalatedAt: null,
  reconciledAt: null,
  reconciliationResult: null,
  reconciliationPaymentId: null,
  reconciliationNote: null,
  resolvedBy: null,
  resolutionNote: null,
  resolutionEvidence: null,
  businessName: "עסק לדוגמה",
  subscriptionStatus: "active",
  subscriptionPaymentFailedAt: null,
  subscriptionGracePeriodEndsAt: null,
  ...overrides,
});

function fakeStore(attempt: AttemptDetail | null, opts: { failApply?: boolean } = {}) {
  const applied: ApplyOutcomeRequest[] = [];
  const reconciliations: ReconciliationRecord[] = [];
  const abandoned: { attemptId: string; resolvedBy: string; note: string }[] = [];
  const unexpected = async () => {
    throw new Error("a person's action must not call this");
  };
  const store: BillingStore = {
    getSettings: unexpected,
    listCandidates: unexpected,
    claim: unexpected,
    markRequestSent: unexpected,
    recordProviderAnswer: unexpected,
    recordAttentionEvent: unexpected,
    sweepStaleClaims: unexpected,
    escalateUncertainAttempts: unexpected,
    listOpenAttempts: unexpected,
    async applyOutcome(request) {
      if (opts.failApply) throw new Error("db down");
      applied.push(request);
    },
    async getAttempt() {
      return attempt;
    },
    async recordReconciliation(record) {
      reconciliations.push(record);
    },
    async abandonAttempt(request) {
      abandoned.push(request);
    },
  };
  return { store, applied, reconciliations, abandoned };
}

function fakeProvider(opts: { payment?: Record<string, unknown> | null; listed?: { payments: Record<string, unknown>[]; complete: boolean }; throws?: boolean } = {}) {
  const calls: string[] = [];
  const provider = {
    id: "sumit",
    dryRun: false,
    async charge() {
      calls.push("charge");
      throw new Error("a person's action must never charge");
    },
    async getPayment() {
      calls.push("getPayment");
      if (opts.throws) throw new Error("timeout");
      return opts.payment ?? null;
    },
    async listPayments() {
      calls.push("listPayments");
      if (opts.throws) throw new Error("timeout");
      return opts.listed ?? { payments: [], complete: true };
    },
  } as unknown as PaymentProvider;
  return { provider, calls };
}

const NOTE_OK = "בדקתי ב-SUMIT ואין תשלום";
const MANUAL_NOTE = "בדקתי ב-SUMIT, התשלום 9988776655 קיים ומתאים לסכום";

describe("confirmPaymentRecorded", () => {
  it("refuses without proof: no reconciliation that found it and no manual evidence", async () => {
    const f = fakeStore(detail());
    const result = await confirmPaymentRecorded({ store: f.store, now: () => NOW, attemptId: ATTEMPT_ID, adminId: ADMIN_ID, note: NOTE_OK, manualEvidence: false, manualPaymentId: "9988776655" });
    expect(result.ok).toBe(false);
    expect(f.applied).toEqual([]);
  });

  it("refuses a manual payment id when the manual-evidence box is not ticked", async () => {
    const f = fakeStore(detail({ reconciliationResult: "payment-not-found" }));
    const result = await confirmPaymentRecorded({ store: f.store, now: () => NOW, attemptId: ATTEMPT_ID, adminId: ADMIN_ID, note: MANUAL_NOTE, manualEvidence: false, manualPaymentId: "9988776655" });
    expect(result.ok).toBe(false);
    expect(f.applied).toEqual([]);
  });

  it("refuses when the admin id is not a UUID or the note is too short", async () => {
    const f = fakeStore(detail({ reconciliationResult: "payment-found", reconciliationPaymentId: "PAY-7" }));
    expect((await confirmPaymentRecorded({ store: f.store, now: () => NOW, attemptId: ATTEMPT_ID, adminId: "admin", note: NOTE_OK, manualEvidence: false, manualPaymentId: null })).ok).toBe(false);
    expect((await confirmPaymentRecorded({ store: f.store, now: () => NOW, attemptId: ATTEMPT_ID, adminId: ADMIN_ID, note: "קצר", manualEvidence: false, manualPaymentId: null })).ok).toBe(false);
    expect(f.applied).toEqual([]);
  });

  it("records the payment from a reconciliation that found it, with who and why, and a short note is enough", async () => {
    const f = fakeStore(detail({ reconciliationResult: "payment-found", reconciliationPaymentId: "PAY-7", providerDocumentId: "DOC-7" }));
    const result = await confirmPaymentRecorded({ store: f.store, now: () => NOW, attemptId: ATTEMPT_ID, adminId: ADMIN_ID, note: NOTE_OK, manualEvidence: false, manualPaymentId: null });
    expect(result.ok).toBe(true);
    expect(f.applied).toHaveLength(1);
    expect(f.applied[0]).toMatchObject({ attemptId: ATTEMPT_ID, outcome: "succeeded", providerPaymentId: "PAY-7", resolvedBy: ADMIN_ID, resolutionNote: NOTE_OK, manualEvidence: false });
  });

  it("a manual record needs a note of at least 30 characters that names the payment id", async () => {
    const f = fakeStore(detail());
    const short = await confirmPaymentRecorded({ store: f.store, now: () => NOW, attemptId: ATTEMPT_ID, adminId: ADMIN_ID, note: "בדקתי ב-SUMIT", manualEvidence: true, manualPaymentId: "9988776655" });
    const noId = await confirmPaymentRecorded({ store: f.store, now: () => NOW, attemptId: ATTEMPT_ID, adminId: ADMIN_ID, note: "בדקתי ב-SUMIT, יש תשלום תואם לסכום הנכון", manualEvidence: true, manualPaymentId: "9988776655" });
    expect(short.ok).toBe(false);
    expect(noId.ok).toBe(false);
    expect(f.applied).toEqual([]);

    const ok = await confirmPaymentRecorded({ store: f.store, now: () => NOW, attemptId: ATTEMPT_ID, adminId: ADMIN_ID, note: MANUAL_NOTE, manualEvidence: true, manualPaymentId: "9988776655" });
    expect(ok.ok).toBe(true);
    expect(f.applied[0]).toMatchObject({ providerPaymentId: "9988776655", resolvedBy: ADMIN_ID, manualEvidence: true });
  });

  it("does not touch an attempt that is not uncertain, not a capture, unknown, or not a valid id", async () => {
    for (const attempt of [detail({ status: "failed" }), detail({ status: "claimed" }), detail({ mode: "authorise-only" }), detail({ status: "succeeded" }), null]) {
      const f = fakeStore(attempt);
      const result = await confirmPaymentRecorded({ store: f.store, now: () => NOW, attemptId: ATTEMPT_ID, adminId: ADMIN_ID, note: MANUAL_NOTE, manualEvidence: true, manualPaymentId: "9988776655" });
      expect(result.ok).toBe(false);
      expect(f.applied).toEqual([]);
    }
    const f = fakeStore(detail());
    expect((await confirmPaymentRecorded({ store: f.store, now: () => NOW, attemptId: "not-a-uuid", adminId: ADMIN_ID, note: MANUAL_NOTE, manualEvidence: true, manualPaymentId: "9988776655" })).ok).toBe(false);
  });

  it("an active subscription stays active: the decision renews the period, a cancelled one is flagged and not renewed", async () => {
    const f = fakeStore(detail({ reconciliationResult: "payment-found", reconciliationPaymentId: "PAY-7" }));
    await confirmPaymentRecorded({ store: f.store, now: () => NOW, attemptId: ATTEMPT_ID, adminId: ADMIN_ID, note: NOTE_OK, manualEvidence: false, manualPaymentId: null });
    expect(f.applied[0].transaction).not.toBeNull();

    const ended = fakeStore(detail({ subscriptionStatus: "canceled", reconciliationResult: "payment-found", reconciliationPaymentId: "PAY-7" }));
    const result = await confirmPaymentRecorded({ store: ended.store, now: () => NOW, attemptId: ATTEMPT_ID, adminId: ADMIN_ID, note: NOTE_OK, manualEvidence: false, manualPaymentId: null });
    expect(result.ok).toBe(true);
    expect(result.message).toContain("לא חודש");
    expect(ended.applied[0].attention).toBe("charged-after-cancel");
  });

  it("reports a failed write and says nothing was saved", async () => {
    const f = fakeStore(detail({ reconciliationResult: "payment-found", reconciliationPaymentId: "PAY-7" }), { failApply: true });
    const result = await confirmPaymentRecorded({ store: f.store, now: () => NOW, attemptId: ATTEMPT_ID, adminId: ADMIN_ID, note: NOTE_OK, manualEvidence: false, manualPaymentId: null });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("לא נשמר דבר");
  });
});

describe("abandonAttemptNothingCharged", () => {
  it("needs a UUID admin and a documented note, and passes who and why to the store", async () => {
    const f = fakeStore(detail());
    expect((await abandonAttemptNothingCharged({ store: f.store, attemptId: ATTEMPT_ID, adminId: "x", note: NOTE_OK })).ok).toBe(false);
    expect((await abandonAttemptNothingCharged({ store: f.store, attemptId: ATTEMPT_ID, adminId: ADMIN_ID, note: "קצר" })).ok).toBe(false);
    expect(f.abandoned).toEqual([]);
    expect((await abandonAttemptNothingCharged({ store: f.store, attemptId: ATTEMPT_ID, adminId: ADMIN_ID, note: NOTE_OK })).ok).toBe(true);
    expect(f.abandoned).toEqual([{ attemptId: ATTEMPT_ID, resolvedBy: ADMIN_ID, note: NOTE_OK }]);
  });

  it("refuses an attempt that is already resolved or missing, and says a later run may charge again", async () => {
    expect((await abandonAttemptNothingCharged({ store: fakeStore(detail({ status: "succeeded" })).store, attemptId: ATTEMPT_ID, adminId: ADMIN_ID, note: NOTE_OK })).ok).toBe(false);
    expect((await abandonAttemptNothingCharged({ store: fakeStore(null).store, attemptId: ATTEMPT_ID, adminId: ADMIN_ID, note: NOTE_OK })).ok).toBe(false);
    const ok = await abandonAttemptNothingCharged({ store: fakeStore(detail()).store, attemptId: ATTEMPT_ID, adminId: ADMIN_ID, note: NOTE_OK });
    expect(ok.message).toContain("עשויה לחייב שוב");
  });
});

describe("reconcileAttemptNow", () => {
  it("only reads the provider and records the finding; it never charges and applies no outcome", async () => {
    const f = fakeStore(detail({ providerPaymentId: null }));
    const p = fakeProvider({ listed: { payments: [], complete: true } });
    const result = await reconcileAttemptNow({ store: f.store, provider: p.provider, now: () => NOW, attemptId: ATTEMPT_ID });
    expect(result.ok).toBe(true);
    expect(p.calls).not.toContain("charge");
    expect(f.applied).toEqual([]);
    expect(f.reconciliations).toHaveLength(1);
    expect(f.reconciliations[0].attemptId).toBe(ATTEMPT_ID);
  });

  it("a provider failure is recorded as inconclusive, not as 'not charged'", async () => {
    const f = fakeStore(detail({ providerPaymentId: "PAY-9" }));
    const p = fakeProvider({ throws: true });
    await reconcileAttemptNow({ store: f.store, provider: p.provider, now: () => NOW, attemptId: ATTEMPT_ID });
    expect(f.reconciliations[0].result).toBe("inconclusive");
    expect(f.applied).toEqual([]);
  });

  it("does not reconcile an attempt that is not uncertain", async () => {
    const f = fakeStore(detail({ status: "failed" }));
    const p = fakeProvider();
    const result = await reconcileAttemptNow({ store: f.store, provider: p.provider, now: () => NOW, attemptId: ATTEMPT_ID });
    expect(result.ok).toBe(false);
    expect(p.calls).toEqual([]);
  });
});
