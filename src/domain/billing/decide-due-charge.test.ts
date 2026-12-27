import { describe, expect, it } from "vitest";
import { dueDateOfCycle, launchPriceEndsAt } from "./billing-schedule";
import { decideDueCharge, type DueChargeDecision, type DueChargeInput } from "./decide-due-charge";

const at = (value: string) => new Date(value);
const iso = (date: Date) => date.toISOString();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const JOIN = at("2026-10-25T10:30:41.274Z");
const TRIAL_END = new Date(JOIN.getTime() + 30 * DAY); // 2026-11-24T10:30:41.274Z, the first charge

function input(overrides: Partial<Omit<DueChargeInput, "subscription">> & { subscription?: Partial<DueChargeInput["subscription"]> } = {}): DueChargeInput {
  const { subscription, ...rest } = overrides;
  return {
    now: TRIAL_END,
    billingEnabled: true,
    pilotOnly: false,
    pilotAllowed: true,
    maxChargeAgorot: 200_000,
    hasOpenAttempt: false,
    hasUsableCard: true,
    paymentMethodUpdatedAt: null,
    customerConfirmation: null,
    subscription: {
      paymentProvider: "sumit",
      status: "trialing",
      billingInterval: "monthly",
      trialEndsAt: TRIAL_END,
      paidCycles: 0,
      cancelAtPeriodEnd: false,
      paymentFailedAt: null,
      priceSnapshot: { amountIls: 39, priceVersion: "launch-2026", isLaunchPrice: true },
      launchPriceEndsAt: launchPriceEndsAt(JOIN),
      ...subscription,
    },
    ...rest,
  };
}

function charge(decision: DueChargeDecision) {
  if (decision.action !== "charge") throw new Error(`expected a charge, got ${JSON.stringify(decision)}`);
  return decision;
}
function skipped(decision: DueChargeDecision) {
  if (decision.action !== "skip") throw new Error(`expected a skip, got ${JSON.stringify(decision)}`);
  return decision;
}

describe("the first charge, at the end of the trial", () => {
  it("is due exactly at trial_ends_at: cycle 0, the snapshot price in agorot, the first period", () => {
    const decision = charge(decideDueCharge(input()));
    expect(decision).toMatchObject({ kind: "charge", cycleIndex: 0, cycleKey: "cycle-0", amountAgorot: 3900, priceVersion: "launch-2026", isLaunchPrice: true, afterCustomerConfirmation: false });
    expect(iso(decision.dueAt)).toBe("2026-11-24T10:30:41.274Z");
    expect(iso(decision.periodEnd)).toBe("2026-12-24T10:30:41.274Z");
  });

  it("is not due one millisecond earlier", () => {
    expect(skipped(decideDueCharge(input({ now: new Date(TRIAL_END.getTime() - 1) }))).reason).toBe("not-due-yet");
  });

  it("yearly charges the whole year price (Premium 490) for a period of a calendar year", () => {
    const decision = charge(decideDueCharge(input({ subscription: { billingInterval: "yearly", priceSnapshot: { amountIls: 490, priceVersion: "launch-2026", isLaunchPrice: true } } })));
    expect(decision.amountAgorot).toBe(49000);
    expect(iso(decision.periodEnd)).toBe("2027-11-24T10:30:41.274Z");
  });
});

describe("recurring charges are anchored to the original calendar", () => {
  it("a payment that is LATE does not move the due date of the cycle or of the next ones", () => {
    const due1 = dueDateOfCycle(TRIAL_END, "monthly", 1);
    const late = charge(decideDueCharge(input({ now: new Date(due1.getTime() + 5 * DAY), subscription: { status: "active", paidCycles: 1 } })));
    expect(late).toMatchObject({ kind: "renewal", cycleIndex: 1, cycleKey: "cycle-1" });
    expect(iso(late.dueAt)).toBe(iso(due1));
    expect(iso(late.periodEnd)).toBe(iso(dueDateOfCycle(TRIAL_END, "monthly", 2)));
  });

  it("month end: with a first charge on 31 Jan the cycles are 28 Feb, 31 Mar, 30 Apr - each from the anchor", () => {
    const anchor = at("2026-01-31T08:00:00.000Z");
    const join = at("2026-01-01T08:00:00.000Z");
    const base = { subscription: { status: "active" as const, trialEndsAt: anchor, launchPriceEndsAt: launchPriceEndsAt(join) } };
    expect(iso(charge(decideDueCharge(input({ ...base, now: at("2026-02-28T08:00:00.000Z"), subscription: { ...base.subscription, paidCycles: 1 } }))).dueAt)).toBe("2026-02-28T08:00:00.000Z");
    expect(iso(charge(decideDueCharge(input({ ...base, now: at("2026-03-31T07:00:00.000Z"), subscription: { ...base.subscription, paidCycles: 2 } }))).dueAt)).toBe("2026-03-31T07:00:00.000Z");
    expect(iso(charge(decideDueCharge(input({ ...base, now: at("2026-04-30T07:00:00.000Z"), subscription: { ...base.subscription, paidCycles: 3 } }))).dueAt)).toBe("2026-04-30T07:00:00.000Z");
  });

  it("a leap-year yearly subscription: the renewal of a 29 Feb anchor falls on 28 Feb in a common year", () => {
    const join = at("2028-01-30T10:00:00.000Z");
    const anchor = at("2028-02-29T10:00:00.000Z");
    // within the launch year the second yearly period would start on 28 Feb 2029, after the launch year (30 Jan 2029): held
    const decision = skipped(decideDueCharge(input({ now: at("2029-02-28T10:00:00.000Z"), subscription: { billingInterval: "yearly", status: "active", paidCycles: 1, trialEndsAt: anchor, launchPriceEndsAt: launchPriceEndsAt(join) } })));
    expect(decision).toMatchObject({ reason: "price-not-defined", ourHold: true, attention: true });
  });

  it("one cycle at a time: if a whole period passed unpaid the schedule never charges two periods back to back - a person decides", () => {
    const due1 = dueDateOfCycle(TRIAL_END, "monthly", 1);
    const lapsed = skipped(decideDueCharge(input({ now: new Date(due1.getTime() + 40 * DAY), subscription: { status: "active", paidCycles: 1 } })));
    expect(lapsed).toMatchObject({ reason: "missed-more-than-one-period", attention: true });
    const longAgo = skipped(decideDueCharge(input({ now: new Date(TRIAL_END.getTime() + 40 * DAY) })));
    expect(longAgo.reason).toBe("missed-more-than-one-period");
  });
});

describe("after the launch year the missing price is OUR hold, not the customer's failure", () => {
  it("the 13th monthly cycle (standard trial) is not charged, not put in grace, and an admin is alerted", () => {
    const due12 = dueDateOfCycle(TRIAL_END, "monthly", 12);
    const decision = skipped(decideDueCharge(input({ now: due12, subscription: { status: "active", paidCycles: 12 } })));
    expect(decision).toEqual({ action: "skip", reason: "price-not-defined", attention: true, ourHold: true });
  });

  it("the last launch cycle (the 12th) is still charged at the launch price", () => {
    const due11 = dueDateOfCycle(TRIAL_END, "monthly", 11);
    expect(charge(decideDueCharge(input({ now: due11, subscription: { status: "active", paidCycles: 11 } }))).amountAgorot).toBe(3900);
  });

  it("an approved, non-launch snapshot is charged as stored (the only way a later price is ever used)", () => {
    const due12 = dueDateOfCycle(TRIAL_END, "monthly", 12);
    const decision = charge(decideDueCharge(input({ now: due12, subscription: { status: "active", paidCycles: 12, priceSnapshot: { amountIls: 59, priceVersion: "approved-later", isLaunchPrice: false } } })));
    expect(decision).toMatchObject({ amountAgorot: 5900, isLaunchPrice: false, priceVersion: "approved-later" });
  });

  it("broken price data or an amount above the cap is a problem for a person", () => {
    expect(skipped(decideDueCharge(input({ subscription: { priceSnapshot: { amountIls: null, priceVersion: null, isLaunchPrice: null } } })))).toMatchObject({ reason: "price-problem", detail: "no-price-snapshot", attention: true });
    expect(skipped(decideDueCharge(input({ subscription: { launchPriceEndsAt: null } })))).toMatchObject({ reason: "price-problem", detail: "launch-end-missing" });
    expect(skipped(decideDueCharge(input({ maxChargeAgorot: 3000 })))).toMatchObject({ reason: "price-problem", detail: "amount-above-cap" });
  });
});

describe("the schedule never charges when it must not", () => {
  it.each([
    ["billing is switched off", { billingEnabled: false }, "billing-disabled"],
    ["the pilot allow-list does not include the business", { pilotOnly: true, pilotAllowed: false }, "not-in-pilot"],
    ["an attempt is already open (claimed or uncertain)", { hasOpenAttempt: true }, "open-attempt"],
  ] as const)("%s", (_label, override, reason) => {
    expect(skipped(decideDueCharge(input(override))).reason).toBe(reason);
  });

  it("only SUMIT subscriptions: a PayMe or card-less subscription is ignored", () => {
    expect(skipped(decideDueCharge(input({ subscription: { paymentProvider: "payme" } }))).reason).toBe("not-sumit");
    expect(skipped(decideDueCharge(input({ subscription: { paymentProvider: null } }))).reason).toBe("not-sumit");
  });

  it("canceled, expired, paused and cancel-at-period-end subscriptions are never charged", () => {
    for (const status of ["canceled", "expired", "paused"] as const) expect(skipped(decideDueCharge(input({ subscription: { status } }))).reason, status).toBe("subscription-ended");
    expect(skipped(decideDueCharge(input({ subscription: { cancelAtPeriodEnd: true } }))).reason).toBe("cancel-scheduled");
  });

  it("an inconsistent or incomplete record goes to a person", () => {
    expect(skipped(decideDueCharge(input({ subscription: { status: "trialing", paidCycles: 1 } }))).reason).toBe("inconsistent-state");
    expect(skipped(decideDueCharge(input({ subscription: { status: "active", paidCycles: 0 } }))).reason).toBe("inconsistent-state");
    expect(skipped(decideDueCharge(input({ subscription: { billingInterval: null } }))).reason).toBe("invalid-schedule");
    expect(skipped(decideDueCharge(input({ subscription: { trialEndsAt: null } }))).reason).toBe("invalid-schedule");
    expect(skipped(decideDueCharge(input({ subscription: { paidCycles: -1 } }))).reason).toBe("invalid-schedule");
  });

  it("a due charge without a usable card is not attempted and is raised to a person", () => {
    expect(skipped(decideDueCharge(input({ hasUsableCard: false })))).toMatchObject({ reason: "no-usable-card", attention: true });
  });
});

describe("after a failed charge: no automatic retry, past-due stops charging, resuming needs the customer's explicit confirmation", () => {
  const due1 = dueDateOfCycle(TRIAL_END, "monthly", 1);
  const failedAt = new Date(due1.getTime() + HOUR);
  const cardUpdatedAt = new Date(due1.getTime() + 8 * DAY);
  const confirmedAt = new Date(cardUpdatedAt.getTime() + HOUR);
  const now = new Date(due1.getTime() + 9 * DAY);
  const pastDue = (override: Partial<DueChargeInput> = {}) =>
    input({ now, paymentMethodUpdatedAt: cardUpdatedAt, customerConfirmation: { confirmedAt, amountAgorot: 3900 }, ...override, subscription: { status: "past-due", paidCycles: 1, paymentFailedAt: failedAt, ...override.subscription } });

  it("a subscription in grace is never charged by the schedule, however long it waits", () => {
    for (const offset of [HOUR, DAY, 6 * DAY]) {
      expect(skipped(decideDueCharge(input({ now: new Date(due1.getTime() + offset), subscription: { status: "grace-period", paidCycles: 1, paymentFailedAt: failedAt } }))).reason).toBe("in-grace-no-automatic-retry");
    }
  });

  it("a past-due subscription is not charged - and replacing the card alone changes nothing", () => {
    expect(skipped(decideDueCharge(pastDue({ customerConfirmation: null }))).reason).toBe("past-due-charges-stopped");
    expect(skipped(decideDueCharge(pastDue({ customerConfirmation: null, paymentMethodUpdatedAt: cardUpdatedAt }))).reason).toBe("past-due-charges-stopped");
  });

  it("card updated AND the customer confirmed the exact amount and the payment: ONE charge of the failed cycle, marked as confirmed", () => {
    const decision = charge(decideDueCharge(pastDue()));
    expect(decision).toMatchObject({ kind: "renewal", cycleIndex: 1, amountAgorot: 3900, afterCustomerConfirmation: true });
    expect(iso(decision.dueAt)).toBe(iso(due1)); // the original calendar, not the day of the recovery
  });

  it.each([
    ["the card was never updated", { paymentMethodUpdatedAt: null }, "card-not-updated-after-failure"],
    ["the card was updated BEFORE the failure", { paymentMethodUpdatedAt: new Date(failedAt.getTime() - HOUR) }, "card-not-updated-after-failure"],
    ["the confirmation is older than the card update", { customerConfirmation: { confirmedAt: new Date(cardUpdatedAt.getTime() - HOUR), amountAgorot: 3900 } }, "confirmation-before-card-update"],
    ["the confirmation is stale (more than 24 hours old, after a still older card update)", { paymentMethodUpdatedAt: new Date(now.getTime() - 26 * HOUR), customerConfirmation: { confirmedAt: new Date(now.getTime() - 25 * HOUR), amountAgorot: 3900 } }, "confirmation-stale"],
    ["the confirmation is dated in the future", { customerConfirmation: { confirmedAt: new Date(now.getTime() + HOUR), amountAgorot: 3900 } }, "confirmation-stale"],
    ["the confirmed amount is not the amount to be charged", { customerConfirmation: { confirmedAt, amountAgorot: 3800 } }, "confirmation-amount-mismatch"],
  ] as const)("%s -> no charge (%s)", (_label, override, reason) => {
    expect(skipped(decideDueCharge(pastDue(override as Partial<DueChargeInput>))).reason).toBe(reason);
  });

  it("a longer confirmation window can be configured, but never lets a stale one through by default", () => {
    const old = { confirmedAt: new Date(now.getTime() - 30 * HOUR), amountAgorot: 3900 };
    expect(skipped(decideDueCharge(pastDue({ customerConfirmation: old, paymentMethodUpdatedAt: new Date(old.confirmedAt.getTime() - HOUR) }))).reason).toBe("confirmation-stale");
    expect(charge(decideDueCharge(pastDue({ customerConfirmation: old, paymentMethodUpdatedAt: new Date(old.confirmedAt.getTime() - HOUR), confirmationMaxAgeMs: 48 * HOUR }))).afterCustomerConfirmation).toBe(true);
  });

  it("a confirmed amount that no longer matches the price rules is refused: after the launch year there is nothing to confirm", () => {
    const due12 = dueDateOfCycle(TRIAL_END, "monthly", 12);
    const decision = skipped(
      decideDueCharge({ ...pastDue(), now: new Date(due12.getTime() + 9 * DAY), paymentMethodUpdatedAt: new Date(due12.getTime() + 8 * DAY), customerConfirmation: { confirmedAt: new Date(due12.getTime() + 8 * DAY + HOUR), amountAgorot: 3900 }, subscription: { ...pastDue().subscription, paidCycles: 12, paymentFailedAt: new Date(due12.getTime() + HOUR) } }),
    );
    expect(decision.reason).toBe("price-not-defined");
  });

  it("a lapse longer than one period is a person's decision even with a valid confirmation", () => {
    const late = new Date(due1.getTime() + 45 * DAY);
    expect(skipped(decideDueCharge(pastDue({ now: late, customerConfirmation: { confirmedAt: new Date(late.getTime() - HOUR), amountAgorot: 3900 }, paymentMethodUpdatedAt: new Date(late.getTime() - 2 * HOUR) }))).reason).toBe("missed-more-than-one-period");
  });

  it("a valid confirmation without a usable card is not a charge", () => {
    expect(skipped(decideDueCharge(pastDue({ hasUsableCard: false }))).reason).toBe("no-usable-card");
  });

  it("whatever the data, grace-period and past-due are never charged without a confirmation", () => {
    for (const status of ["grace-period", "past-due"] as const) {
      for (const offset of [0, HOUR, DAY, 10 * DAY, 100 * DAY]) {
        const decision = decideDueCharge(input({ now: new Date(due1.getTime() + offset), subscription: { status, paidCycles: 1, paymentFailedAt: failedAt } }));
        expect(decision.action, `${status} +${offset}`).toBe("skip");
      }
    }
  });
});
