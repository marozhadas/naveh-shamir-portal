import { describe, expect, it } from "vitest";
import { decideSumitCancel, type CancelSubscription } from "./decide-cancel";

const at = (value: string) => new Date(value);
const NOW = at("2026-12-01T09:00:00.000Z");
const base: CancelSubscription = { status: "trialing", trialEndsAt: at("2026-12-24T10:30:41.274Z"), currentPeriodEndsAt: at("2027-01-24T10:30:41.274Z"), gracePeriodEndsAt: at("2027-01-02T10:00:00.000Z") };
const decide = (status: CancelSubscription["status"], extra: Partial<CancelSubscription> = {}, hasOpenAttempt = false) => decideSumitCancel({ subscription: { ...base, status, ...extra }, hasOpenAttempt, now: NOW });

describe("cancelling a SUMIT subscription keeps the access that was paid for, refunds nothing, deletes nothing", () => {
  it("a trial keeps its access until the trial ends; the billing date is cleared so nothing can be charged", () => {
    expect(decide("trialing")).toEqual({
      kind: "canceled",
      patch: { status: "canceled", cancel_at_period_end: true, canceled_at: "2026-12-01T09:00:00.000Z", current_period_ends_at: "2026-12-24T10:30:41.274Z", next_billing_at: null },
      accessUntil: at("2026-12-24T10:30:41.274Z"),
      openAttemptRemains: false,
    });
  });

  it("an active subscription keeps its access until the end of the paid period", () => {
    const decision = decide("active");
    expect(decision).toMatchObject({ kind: "canceled", accessUntil: at("2027-01-24T10:30:41.274Z") });
    if (decision.kind === "canceled") expect(decision.patch.next_billing_at).toBeNull();
  });

  it("an active subscription without a recorded paid period end goes to a person instead of guessing", () => {
    expect(decide("active", { currentPeriodEndsAt: null })).toEqual({ kind: "needs-attention", reason: "no-paid-period-end" });
  });

  it("in grace the page stays live until the grace period ends; past-due has no access left", () => {
    expect(decide("grace-period")).toMatchObject({ kind: "canceled", accessUntil: at("2027-01-02T10:00:00.000Z") });
    const pastDue = decide("past-due");
    expect(pastDue).toMatchObject({ kind: "canceled", accessUntil: null });
    if (pastDue.kind === "canceled") expect(pastDue.patch.current_period_ends_at).toBeNull();
  });

  it("already ended subscriptions change nothing; paused is not supported here", () => {
    expect(decide("canceled")).toEqual({ kind: "no-change", reason: "already-ended" });
    expect(decide("expired")).toEqual({ kind: "no-change", reason: "already-ended" });
    expect(decide("paused")).toEqual({ kind: "needs-attention", reason: "unsupported-status" });
  });

  it("an open attempt keeps its own life: the cancel says so, and the decision never touches the saved card", () => {
    const decision = decide("active", {}, true);
    expect(decision).toMatchObject({ kind: "canceled", openAttemptRemains: true });
    expect(JSON.stringify(decision)).not.toMatch(/card|payment_method|remove/i);
  });
});
