import { describe, expect, it } from "vitest";
import { PaymentProviderError, type PaymentResult } from "@/domain/payments/payment-provider";
import { classifyProviderAnswer } from "./classify-provider-result";
import { decideChargeOutcome } from "./decide-charge-outcome";

const result = (overrides: Partial<PaymentResult> = {}): PaymentResult => ({
  paymentId: "2503151195",
  customerId: "77",
  status: "succeeded",
  mode: "capture",
  reportedValid: true,
  unconfirmedReason: null,
  requiresReconciliation: false,
  amountAgorot: 3900,
  occurredAt: "2026-11-24T10:31:00Z",
  providerStatusText: "000",
  documentUrl: "https://example.invalid/bearer-link",
  documentId: "2503151205",
  cardMask: null,
  ...overrides,
});
const classify = (attemptMode: "capture" | "authorise-only", answer: { result?: PaymentResult | null; error?: unknown }) =>
  classifyProviderAnswer({ attemptMode, attemptAmountAgorot: 3900, result: answer.result ?? null, error: answer.error ?? null });

describe("what the provider's answer means for a capture attempt", () => {
  it("only a proven capture is a paid charge - and the document id (not the link) comes with it", () => {
    expect(classify("capture", { result: result() })).toEqual({ kind: "succeeded", providerPaymentId: "2503151195", providerDocumentId: "2503151205" });
    expect(JSON.stringify(classify("capture", { result: result() }))).not.toContain("bearer-link");
  });

  it("every unconfirmed answer is uncertain (reconcile, never retry)", () => {
    for (const unconfirmedReason of ["read-back", "reported-not-valid", "amount-rules-unverified"] as const) {
      expect(classify("capture", { result: result({ status: "unconfirmed", unconfirmedReason, requiresReconciliation: true }) })).toEqual({ kind: "uncertain", detail: `unconfirmed: ${unconfirmedReason}` });
    }
  });

  it("an answer whose mode or amount disagrees with the attempt is uncertain, never paid", () => {
    expect(classify("capture", { result: result({ mode: "authorise-only", status: "authorised" }) })).toMatchObject({ kind: "uncertain", detail: expect.stringContaining("mode-mismatch") });
    expect(classify("capture", { result: result({ mode: "unknown" }) })).toMatchObject({ kind: "uncertain" });
    expect(classify("capture", { result: result({ amountAgorot: 3800 }) })).toEqual({ kind: "uncertain", detail: "amount-mismatch" });
  });

  it("a provider business error is a failed-unverified charge; every other error is uncertain", () => {
    expect(classify("capture", { error: new PaymentProviderError("rejected", "rejected", "Missing organization details") })).toEqual({ kind: "rejected", reason: "Missing organization details" });
    for (const kind of ["network", "provider-error", "invalid-response", "not-configured", "invalid-input"] as const) {
      expect(classify("capture", { error: new PaymentProviderError(kind, "x") }), kind).toEqual({ kind: "uncertain", detail: kind });
    }
    expect(classify("capture", { error: new Error("boom") })).toEqual({ kind: "uncertain", detail: "unexpected-error" });
  });
});

describe("an authorise-only (dry run) attempt can never be a paid charge", () => {
  it("a validated authorisation is 'authorised' - and a 'succeeded' answer to it is NOT trusted as a charge", () => {
    expect(classify("authorise-only", { result: result({ mode: "authorise-only", status: "authorised" }) })).toEqual({ kind: "authorised", providerPaymentId: "2503151195", providerDocumentId: "2503151205" });
    expect(classify("authorise-only", { result: result({ status: "succeeded", mode: "capture" }) })).toMatchObject({ kind: "uncertain" });
    expect(classify("authorise-only", { result: result({ status: "succeeded", mode: "authorise-only" }) })).toMatchObject({ kind: "uncertain", detail: expect.stringContaining("unexpected-status") });
  });

  it("the outcome decision for 'authorised' changes nothing at all: no patch, no revenue, no event, no activation", () => {
    const decision = decideChargeOutcome({
      subscription: { status: "trialing", paymentFailedAt: null, gracePeriodEndsAt: null },
      cycle: { cycleIndex: 0, dueAt: new Date("2026-11-24T10:30:41.274Z"), nextDueAt: new Date("2026-12-24T10:30:41.274Z"), amountAgorot: 3900 },
      attemptId: "a-1",
      outcome: { kind: "authorised", providerPaymentId: "9", providerDocumentId: null },
      now: new Date("2026-11-24T10:31:00Z"),
    });
    expect(decision).toEqual({ kind: "authorised", attemptStatus: "authorised", patch: {}, transaction: null, businessEvent: null, activatePlan: false, attention: null });
  });
});
