import { describe, expect, it } from "vitest";
import { dueDateOfCycle, launchPriceEndsAt, periodOfCycle, type BillingInterval } from "./billing-schedule";
import { agorotFromIls, decideChargePrice, type PriceSnapshotInput } from "./price-decision";

const at = (value: string) => new Date(value);
const CAP = 200_000;
const launch = (amountIls: number): PriceSnapshotInput => ({ amountIls, priceVersion: "launch-2026", isLaunchPrice: true });

describe("money", () => {
  it("39 / 390 / 49 / 490 shekels are exact agorot; decimals up to agorot are fine; anything else is refused", () => {
    expect([39, 390, 49, 490].map(agorotFromIls)).toEqual([3900, 39000, 4900, 49000]);
    expect(agorotFromIls(39.5)).toBe(3950);
    expect(agorotFromIls(0)).toBeNull();
    expect(agorotFromIls(-39)).toBeNull();
    expect(agorotFromIls(Number.NaN)).toBeNull();
    expect(agorotFromIls(Number.POSITIVE_INFINITY)).toBeNull();
    expect(agorotFromIls(39.999)).toBeNull();
  });
});

describe("the price of a period", () => {
  const launchEnd = at("2027-10-25T09:30:41.274Z");

  it("a period that STARTS before the end of the launch year is charged the launch price IN FULL", () => {
    expect(decideChargePrice({ snapshot: launch(39), launchPriceEndsAt: launchEnd, periodStart: at("2027-10-24T09:30:41.274Z"), maxChargeAgorot: CAP })).toEqual({ kind: "charge", amountAgorot: 3900, isLaunchPrice: true, priceVersion: "launch-2026" });
  });

  it("the end is exclusive: a period starting 1 ms before it is charged, one starting exactly at it is held", () => {
    const base = { snapshot: launch(39), launchPriceEndsAt: launchEnd, maxChargeAgorot: CAP };
    expect(decideChargePrice({ ...base, periodStart: new Date(launchEnd.getTime() - 1) }).kind).toBe("charge");
    expect(decideChargePrice({ ...base, periodStart: launchEnd })).toEqual({ kind: "hold", reason: "price-not-defined" });
    expect(decideChargePrice({ ...base, periodStart: at("2030-01-01T00:00:00.000Z") })).toEqual({ kind: "hold", reason: "price-not-defined" });
  });

  it("after the launch year a launch snapshot is NEVER charged at the old price and no price is invented", () => {
    const decision = decideChargePrice({ snapshot: launch(39), launchPriceEndsAt: launchEnd, periodStart: at("2028-01-01T00:00:00.000Z"), maxChargeAgorot: CAP });
    expect(decision).toEqual({ kind: "hold", reason: "price-not-defined" });
    expect(decision).not.toHaveProperty("amountAgorot");
  });

  it("a snapshot that an approved transition replaced (not a launch price) is charged as stored, also after the launch year", () => {
    const transitioned: PriceSnapshotInput = { amountIls: 59, priceVersion: "approved-later", isLaunchPrice: false };
    expect(decideChargePrice({ snapshot: transitioned, launchPriceEndsAt: launchEnd, periodStart: at("2028-01-01T00:00:00.000Z"), maxChargeAgorot: CAP })).toEqual({ kind: "charge", amountAgorot: 5900, isLaunchPrice: false, priceVersion: "approved-later" });
  });

  it("missing or broken data is a problem for a person, never a charge", () => {
    const base = { launchPriceEndsAt: launchEnd, periodStart: at("2027-01-01T00:00:00.000Z"), maxChargeAgorot: CAP };
    expect(decideChargePrice({ ...base, snapshot: { amountIls: null, priceVersion: "launch-2026", isLaunchPrice: true } })).toEqual({ kind: "attention", reason: "no-price-snapshot" });
    expect(decideChargePrice({ ...base, snapshot: { amountIls: 39, priceVersion: null, isLaunchPrice: true } })).toEqual({ kind: "attention", reason: "no-price-snapshot" });
    expect(decideChargePrice({ ...base, snapshot: { amountIls: 39, priceVersion: "launch-2026", isLaunchPrice: null } })).toEqual({ kind: "attention", reason: "no-price-snapshot" });
    expect(decideChargePrice({ ...base, snapshot: launch(0) })).toEqual({ kind: "attention", reason: "invalid-price" });
    expect(decideChargePrice({ ...base, snapshot: launch(39.999) })).toEqual({ kind: "attention", reason: "invalid-price" });
    expect(decideChargePrice({ ...base, launchPriceEndsAt: null, snapshot: launch(39) })).toEqual({ kind: "attention", reason: "launch-end-missing" });
    expect(decideChargePrice({ ...base, snapshot: launch(2001) })).toEqual({ kind: "attention", reason: "amount-above-cap" });
  });
});

describe("the launch year inside the trial and the tracks (owner policy A)", () => {
  // join = trial_started_at; the trial is counted in 24-hour days, as the database does; the first charge is the end of the trial
  const join = at("2026-10-25T10:30:41.274Z");
  const trialEnd = (days: number) => new Date(join.getTime() + days * 86_400_000);

  function chargedCycles(interval: BillingInterval, trialDays: number, cycles = 40): number {
    const anchor = trialEnd(trialDays);
    const end = launchPriceEndsAt(join);
    let count = 0;
    for (let n = 0; n < cycles; n += 1) {
      const decision = decideChargePrice({ snapshot: launch(39), launchPriceEndsAt: end, periodStart: dueDateOfCycle(anchor, interval, n), maxChargeAgorot: CAP });
      if (decision.kind !== "charge") break;
      count += 1;
    }
    return count;
  }

  it("monthly, standard 30-day trial: 12 charges at the launch price (cycles 0-11), the 13th is held", () => {
    expect(chargedCycles("monthly", 30)).toBe(12);
  });

  it("monthly, pilot 90-day trial: only 10 charges - the longer free trial uses part of the launch year", () => {
    expect(chargedCycles("monthly", 90)).toBe(10);
  });

  it("yearly: exactly ONE charge at the launch price for the whole first paid year, standard and pilot; the renewal is held", () => {
    expect(chargedCycles("yearly", 30)).toBe(1);
    expect(chargedCycles("yearly", 90)).toBe(1);
  });

  it("the yearly period starts before the launch year ends but ends after it - it is still charged in full, no proration", () => {
    const anchor = trialEnd(30);
    const end = launchPriceEndsAt(join);
    const first = periodOfCycle(anchor, "yearly", 0);
    expect(first.start.getTime()).toBeLessThan(end.getTime());
    expect(first.end.getTime()).toBeGreaterThan(end.getTime());
    expect(decideChargePrice({ snapshot: launch(390), launchPriceEndsAt: end, periodStart: first.start, maxChargeAgorot: CAP })).toMatchObject({ kind: "charge", amountAgorot: 39000 });
    expect(decideChargePrice({ snapshot: launch(390), launchPriceEndsAt: end, periodStart: periodOfCycle(anchor, "yearly", 1).start, maxChargeAgorot: CAP }).kind).toBe("hold");
  });

  it("a leap year inside the launch year: the launch year is 366 days and the count follows the calendar, not 365 days", () => {
    const leapJoin = at("2027-10-25T09:00:00.000Z"); // the launch year contains 29 Feb 2028
    const anchor = new Date(leapJoin.getTime() + 30 * 86_400_000);
    const end = launchPriceEndsAt(leapJoin);
    let count = 0;
    for (let n = 0; n < 40; n += 1) {
      if (decideChargePrice({ snapshot: launch(39), launchPriceEndsAt: end, periodStart: dueDateOfCycle(anchor, "monthly", n), maxChargeAgorot: CAP }).kind !== "charge") break;
      count += 1;
    }
    expect(count).toBe(12);
  });

  it("a month-end join: charges on the 31st keep their day and the launch end follows the clamped calendar", () => {
    const monthEndJoin = at("2026-12-01T08:00:00.000Z");
    const anchor = at("2026-12-31T08:00:00.000Z"); // 30 days after the join
    const end = launchPriceEndsAt(monthEndJoin); // 1 Dec 2027
    const counted = [...Array(14).keys()].filter((n) => dueDateOfCycle(anchor, "monthly", n).getTime() < end.getTime()).length;
    expect(counted).toBe(12); // 31 Dec 2026 ... 31 Oct 2027, and the clamped 30 Nov 2027 is still before 1 Dec 2027
    expect(dueDateOfCycle(anchor, "monthly", 11).toISOString()).toBe("2027-11-30T08:00:00.000Z");
    expect(dueDateOfCycle(anchor, "monthly", 12).toISOString()).toBe("2027-12-31T08:00:00.000Z"); // the 13th starts after the launch year: held
  });
});
