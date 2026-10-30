import { describe, expect, it } from "vitest";
import { describeCustomerBilling, type CustomerBillingInput } from "./customer-billing-view";

const TRIAL_END = new Date("2026-11-24T10:30:41.274Z");
const FAILED = new Date("2026-11-24T10:35:00.000Z");
const NOW = new Date("2026-11-27T12:00:00.000Z");

const sub = (overrides: Partial<CustomerBillingInput> = {}): CustomerBillingInput => ({
  status: "grace-period",
  billingInterval: "monthly",
  trialEndsAt: TRIAL_END,
  currentPeriodEndsAt: null,
  gracePeriodEndsAt: new Date("2026-12-01T10:35:00.000Z"),
  paidCycles: 0,
  cancelAtPeriodEnd: false,
  paymentFailedAt: FAILED,
  lastPaymentFailedAt: FAILED,
  priceAmountIls: 39,
  priceVersion: "launch-2026",
  isLaunchPrice: true,
  launchPriceEndsAt: new Date("2027-10-25T09:30:41.274Z"),
  providerCustomerId: "2503329106",
  cardUpdatedAt: null,
  pilotAllowed: true,
  hasOpenAttempt: false,
  ...overrides,
});
const view = (s: CustomerBillingInput, extra: Partial<Parameters<typeof describeCustomerBilling>[0]> = {}) => describeCustomerBilling({ subscription: s, billingEnabled: true, pilotOnly: true, maxChargeAgorot: 200_000, now: NOW, ...extra });

describe("describeCustomerBilling - recovery after a failure needs BOTH the card and the confirmation", () => {
  it("a failed subscription whose card was not replaced is told to replace the card first", () => {
    expect(view(sub()).recovery).toEqual({ kind: "needs-card" });
    expect(view(sub({ cardUpdatedAt: new Date(FAILED.getTime() - 1000) })).recovery).toEqual({ kind: "needs-card" });
    expect(view(sub({ cardUpdatedAt: FAILED })).recovery).toEqual({ kind: "needs-card" }); // not strictly later
  });

  it("once the card is newer than the failure, the customer can confirm the exact amount", () => {
    const afterCard = new Date(FAILED.getTime() + 60_000);
    expect(view(sub({ cardUpdatedAt: afterCard })).recovery).toEqual({ kind: "ready", amountAgorot: 3900 });
    expect(view(sub({ status: "past-due", cardUpdatedAt: afterCard })).recovery).toEqual({ kind: "ready", amountAgorot: 3900 });
  });

  it("a few milliseconds of difference between the database clock and the server clock do not hide the confirmation", () => {
    const cardUpdatedAt = new Date(NOW.getTime() + 5); // the database clock is slightly ahead of this server's
    expect(view(sub({ cardUpdatedAt })).recovery).toEqual({ kind: "ready", amountAgorot: 3900 });
  });

  it("a second failure (after a confirmed retry) needs the card to be replaced AGAIN", () => {
    const secondFailure = new Date(NOW.getTime() - 1000);
    const cardBeforeSecond = new Date(FAILED.getTime() + 60_000);
    expect(view(sub({ cardUpdatedAt: cardBeforeSecond, lastPaymentFailedAt: secondFailure })).recovery).toEqual({ kind: "needs-card" });
  });

  it("is not available when billing is off, outside the pilot, or while a charge is open", () => {
    const ready = sub({ cardUpdatedAt: new Date(FAILED.getTime() + 60_000) });
    expect(view(ready, { billingEnabled: false }).recovery).toEqual({ kind: "unavailable" });
    expect(view(sub({ ...ready, pilotAllowed: false })).recovery).toEqual({ kind: "unavailable" });
    expect(view(sub({ ...ready, hasOpenAttempt: true })).recovery).toEqual({ kind: "in-progress" });
  });

  it("our hold on the price after the launch year is shown as ours, not as a payment problem", () => {
    const ready = sub({ cardUpdatedAt: new Date(FAILED.getTime() + 60_000), launchPriceEndsAt: new Date("2026-11-01T00:00:00.000Z") });
    expect(view(ready).recovery).toEqual({ kind: "price-hold" });
  });

  it("a subscription that missed more than a whole period is sent to a person", () => {
    const late = new Date("2027-01-10T12:00:00.000Z");
    expect(view(sub({ status: "past-due", cardUpdatedAt: new Date(FAILED.getTime() + 60_000) }), { now: late }).recovery).toEqual({ kind: "needs-person" });
  });

  it("no recovery is offered to a healthy, canceled or canceling subscription", () => {
    expect(view(sub({ status: "active", paidCycles: 1 })).recovery).toEqual({ kind: "not-needed" });
    expect(view(sub({ status: "canceled", cancelAtPeriodEnd: true })).recovery).toEqual({ kind: "not-needed" });
    expect(view(sub({ cancelAtPeriodEnd: true })).recovery).toEqual({ kind: "not-needed" });
  });
});

describe("describeCustomerBilling - card, cancel and dates", () => {
  it("a live subscription can replace its card and cancel; an ended or canceling one cannot", () => {
    for (const status of ["trialing", "active", "grace-period", "past-due"] as const) {
      const v = view(sub({ status }));
      expect(v.canUpdateCard, status).toBe(true);
      expect(v.canCancel, status).toBe(true);
    }
    for (const status of ["canceled", "expired", "paused"] as const) {
      const v = view(sub({ status }));
      expect(v.canUpdateCard, status).toBe(false);
      expect(v.canCancel, status).toBe(false);
    }
    expect(view(sub({ status: "active", cancelAtPeriodEnd: true })).canCancel).toBe(false);
  });

  it("says until when access lasts if they cancel (policy E) and when the next charge is planned", () => {
    const periodEnd = new Date("2026-12-24T10:30:41.274Z");
    const trial = view(sub({ status: "trialing", trialEndsAt: TRIAL_END }), { now: new Date("2026-11-10T00:00:00.000Z") });
    expect(trial.accessUntilIfCanceled).toEqual(TRIAL_END);
    expect(trial.nextChargeAt).toEqual(TRIAL_END);
    const active = view(sub({ status: "active", paidCycles: 1, currentPeriodEndsAt: periodEnd }));
    expect(active.accessUntilIfCanceled).toEqual(periodEnd);
    expect(active.nextChargeAt).toEqual(periodEnd);
    expect(view(sub({ status: "grace-period" })).accessUntilIfCanceled).toEqual(new Date("2026-12-01T10:35:00.000Z"));
    expect(view(sub({ status: "past-due" })).accessUntilIfCanceled).toBeNull();
    expect(view(sub({ status: "grace-period" })).nextChargeAt).toBeNull();
  });
});
