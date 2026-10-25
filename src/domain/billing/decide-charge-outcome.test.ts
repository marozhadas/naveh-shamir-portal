import { describe, expect, it } from "vitest";
import { dueDateOfCycle } from "./billing-schedule";
import { AUTOMATIC_RETRY_ENABLED, decideChargeOutcome, type ChargeOutcome, type OutcomeDecision, type OutcomeSubscription } from "./decide-charge-outcome";

const at = (value: string) => new Date(value);
const DAY = 24 * 60 * 60 * 1000;
const ANCHOR = at("2026-11-24T10:30:41.274Z");

const cycle = (index: number, amountAgorot = 3900) => ({ cycleIndex: index, dueAt: dueDateOfCycle(ANCHOR, "monthly", index), nextDueAt: dueDateOfCycle(ANCHOR, "monthly", index + 1), amountAgorot });
const sub = (status: OutcomeSubscription["status"], extra: Partial<OutcomeSubscription> = {}): OutcomeSubscription => ({ status, paymentFailedAt: null, gracePeriodEndsAt: null, ...extra });
const succeeded: ChargeOutcome = { kind: "succeeded", providerPaymentId: "2503151195", providerDocumentId: "2503151205" };

function run(subscription: OutcomeSubscription, cycleIndex: number, outcome: ChargeOutcome, now: Date) {
  return decideChargeOutcome({ subscription, cycle: cycle(cycleIndex), attemptId: "attempt-1", outcome, now });
}

describe("a successful charge", () => {
  it("the first charge activates the subscription: active, the paid period is the cycle's own calendar period, the next billing is the next due date", () => {
    const decision = run(sub("trialing"), 0, succeeded, ANCHOR);
    if (decision.kind !== "payment-succeeded") throw new Error("expected success");
    expect(decision.patch).toEqual({
      status: "active",
      payment_failed_at: null,
      grace_period_ends_at: null,
      payment_failure_reason: null,
      last_payment_succeeded_at: "2026-11-24T10:30:41.274Z",
      current_period_started_at: "2026-11-24T10:30:41.274Z",
      current_period_ends_at: "2026-12-24T10:30:41.274Z",
      next_billing_at: "2026-12-24T10:30:41.274Z",
      provider_last_transaction_id: "2503151195",
    });
    expect(decision.transaction).toEqual({
      providerTransactionId: "2503151195",
      providerPaymentId: "2503151195",
      providerDocumentId: "2503151205",
      kind: "charge",
      status: "succeeded",
      amountAgorot: 3900,
      occurredAt: "2026-11-24T10:30:41.274Z",
      failureReason: null,
    });
    expect(decision).toMatchObject({ attemptStatus: "succeeded", businessEvent: "subscription_activated", activatePlan: true, attention: null });
  });

  it("a LATE payment still covers the cycle's own period and leaves the next due date where the calendar put it", () => {
    const decision = run(sub("active"), 1, succeeded, new Date(dueDateOfCycle(ANCHOR, "monthly", 1).getTime() + 5 * DAY));
    if (decision.kind !== "payment-succeeded") throw new Error("expected success");
    expect(decision.patch.current_period_started_at).toBe("2026-12-24T10:30:41.274Z");
    expect(decision.patch.current_period_ends_at).toBe("2027-01-24T10:30:41.274Z");
    expect(decision.patch.next_billing_at).toBe("2027-01-24T10:30:41.274Z");
    expect(decision.patch.last_payment_succeeded_at).toBe("2026-12-29T10:30:41.274Z"); // when it was actually paid
    expect(decision.transaction.kind).toBe("renewal");
    expect(decision.businessEvent).toBeNull();
  });

  it("a recovery after a failure clears grace and records payment_recovered", () => {
    for (const status of ["grace-period", "past-due"] as const) {
      const decision = run(sub(status, { paymentFailedAt: at("2026-12-24T11:00:00.000Z") }), 1, succeeded, at("2026-12-30T10:00:00.000Z"));
      if (decision.kind !== "payment-succeeded") throw new Error("expected success");
      expect(decision.patch).toMatchObject({ status: "active", payment_failed_at: null, grace_period_ends_at: null, payment_failure_reason: null });
      expect(decision.businessEvent).toBe("payment_recovered");
    }
  });

  it("the money is the amount that was ASKED, never anything the provider's reply says", () => {
    const decision = decideChargeOutcome({ subscription: sub("active"), cycle: cycle(1, 3900), attemptId: "attempt-1", outcome: { kind: "succeeded", providerPaymentId: "9", providerDocumentId: null }, now: ANCHOR });
    if (decision.kind !== "payment-succeeded") throw new Error("expected success");
    expect(decision.transaction.amountAgorot).toBe(3900);
    expect(decision.transaction.providerDocumentId).toBeNull();
  });

  it("a charge that goes through after the subscription was canceled meanwhile is recorded and flagged - it never reactivates anything", () => {
    const decision = run(sub("canceled"), 1, succeeded, at("2026-12-24T10:31:00.000Z"));
    if (decision.kind !== "payment-succeeded") throw new Error("expected success");
    expect(decision.patch).not.toHaveProperty("status");
    expect(decision.patch.next_billing_at).toBeNull();
    expect(decision).toMatchObject({ businessEvent: null, activatePlan: false, attention: "charged-after-cancel" });
    expect(decision.transaction.status).toBe("succeeded");
  });
});

describe("a failed charge (a business error: not proven that nothing was charged)", () => {
  const now = at("2026-12-24T10:31:00.000Z");

  it("opens the 7-day grace period (the page stays live), writes a failed row, and schedules NO retry", () => {
    const decision = run(sub("active"), 1, { kind: "rejected", reason: "Missing organization details" }, now);
    if (decision.kind !== "payment-failed") throw new Error("expected failure");
    expect(decision.patch).toEqual({
      last_payment_failed_at: "2026-12-24T10:31:00.000Z",
      payment_failure_reason: "Missing organization details",
      status: "grace-period",
      payment_failed_at: "2026-12-24T10:31:00.000Z",
      grace_period_ends_at: "2026-12-31T10:31:00.000Z",
    });
    expect(decision.transaction).toMatchObject({ providerTransactionId: "attempt:attempt-1", providerPaymentId: null, kind: "failed", status: "failed", amountAgorot: 3900 });
    expect(decision).toMatchObject({ attemptStatus: "failed", businessEvent: "payment_failed", attention: "failed-unverified", autoRetry: false });
    expect(Object.keys(decision.patch)).not.toContain("next_billing_at"); // nothing is scheduled
  });

  it("a failed FIRST charge also opens grace", () => {
    const decision = run(sub("trialing"), 0, { kind: "rejected", reason: null }, now);
    expect(decision.kind).toBe("payment-failed");
    expect(decision.patch).toMatchObject({ status: "grace-period" });
  });

  it("a second failure (for instance of a customer-confirmed recovery) does not restart grace and records no second event", () => {
    const decision = run(sub("grace-period", { paymentFailedAt: at("2026-12-20T00:00:00.000Z") }), 1, { kind: "rejected", reason: "declined" }, now);
    if (decision.kind !== "payment-failed") throw new Error("expected failure");
    expect(decision.patch).toEqual({ last_payment_failed_at: "2026-12-24T10:31:00.000Z", payment_failure_reason: "declined" });
    expect(decision.businessEvent).toBeNull();
    const pastDue = run(sub("past-due"), 1, { kind: "rejected", reason: null }, now);
    expect(pastDue.patch).not.toHaveProperty("status");
  });

  it("a canceled subscription is never put in grace by a late failure", () => {
    const decision = run(sub("canceled"), 1, { kind: "rejected", reason: "x" }, now);
    expect(decision.patch).not.toHaveProperty("status");
    expect(decision.patch).not.toHaveProperty("grace_period_ends_at");
    expect(decision.businessEvent).toBeNull();
  });

  it("the stored reason is short plain text", () => {
    const decision = run(sub("active"), 1, { kind: "rejected", reason: `  line one\n\n line   two ${"x".repeat(400)}` }, now);
    const reason = (decision.patch as { payment_failure_reason: string }).payment_failure_reason;
    expect(reason.length).toBeLessThanOrEqual(160);
    expect(reason).toMatch(/^line one line two x/);
    expect(run(sub("active"), 1, { kind: "rejected", reason: "   " }, now).patch).toMatchObject({ payment_failure_reason: null });
  });
});

describe("an uncertain result", () => {
  it("changes nothing, records nothing as revenue, demands a reconciliation and never a retry", () => {
    for (const status of ["trialing", "active", "grace-period", "past-due", "canceled"] as const) {
      const decision = run(sub(status), 0, { kind: "uncertain", detail: "timeout" }, ANCHOR);
      expect(decision).toEqual({ kind: "uncertain", attemptStatus: "uncertain", patch: {}, transaction: null, businessEvent: null, activatePlan: false, attention: "uncertain-needs-reconciliation", autoRetry: false });
    }
  });
});

describe("no automatic retry anywhere", () => {
  it("the switch is the constant false, and every non-success decision says so", () => {
    expect(AUTOMATIC_RETRY_ENABLED).toBe(false);
    const decisions: OutcomeDecision[] = [
      run(sub("active"), 1, { kind: "rejected", reason: null }, ANCHOR),
      run(sub("trialing"), 0, { kind: "rejected", reason: null }, ANCHOR),
      run(sub("grace-period"), 1, { kind: "rejected", reason: null }, ANCHOR),
      run(sub("active"), 1, { kind: "uncertain", detail: null }, ANCHOR),
    ];
    for (const decision of decisions) {
      expect(decision).toHaveProperty("autoRetry", false);
      expect(JSON.stringify(decision)).not.toMatch(/retry_at|next_attempt|retryAt/i);
    }
  });
});
