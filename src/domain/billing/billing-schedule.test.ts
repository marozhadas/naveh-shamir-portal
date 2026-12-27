import { describe, expect, it } from "vitest";
import { cycleIndexAt, dueDateOfCycle, launchPriceEndsAt, periodOfCycle } from "./billing-schedule";

const iso = (date: Date) => date.toISOString();
const at = (value: string) => new Date(value);

describe("the billing calendar is anchored to the original date - no drift", () => {
  it("month end: 31 Jan, 28 Feb, 31 Mar, 30 Apr, 31 May - each counted from the anchor, never from the previous clamped date", () => {
    const anchor = at("2026-01-31T08:00:00.000Z");
    expect([0, 1, 2, 3, 4].map((n) => iso(dueDateOfCycle(anchor, "monthly", n)))).toEqual([
      "2026-01-31T08:00:00.000Z",
      "2026-02-28T08:00:00.000Z",
      "2026-03-31T07:00:00.000Z",
      "2026-04-30T07:00:00.000Z",
      "2026-05-31T07:00:00.000Z",
    ]);
  });

  it("a real subscription: first charge 24 Nov 2026 12:30:41 local - the day and the local time are stable all the way across the daylight-saving changes", () => {
    const anchor = at("2026-11-24T10:30:41.274Z");
    expect(iso(dueDateOfCycle(anchor, "monthly", 0))).toBe("2026-11-24T10:30:41.274Z");
    expect(iso(dueDateOfCycle(anchor, "monthly", 1))).toBe("2026-12-24T10:30:41.274Z");
    expect(iso(dueDateOfCycle(anchor, "monthly", 5))).toBe("2027-04-24T09:30:41.274Z"); // summer time
    expect(iso(dueDateOfCycle(anchor, "monthly", 11))).toBe("2027-10-24T09:30:41.274Z");
    expect(iso(dueDateOfCycle(anchor, "monthly", 12))).toBe("2027-11-24T10:30:41.274Z"); // winter time again
  });

  it("yearly from a leap day: 29 Feb 2028, 28 Feb 2029, 28 Feb 2030, 28 Feb 2031, 29 Feb 2032", () => {
    const anchor = at("2028-02-29T10:00:00.000Z");
    expect([0, 1, 2, 3, 4].map((n) => iso(dueDateOfCycle(anchor, "yearly", n)))).toEqual([
      "2028-02-29T10:00:00.000Z",
      "2029-02-28T10:00:00.000Z",
      "2030-02-28T10:00:00.000Z",
      "2031-02-28T10:00:00.000Z",
      "2032-02-29T10:00:00.000Z",
    ]);
  });

  it("monthly through a leap February: 30 Jan 2028 -> 29 Feb -> 30 Mar", () => {
    const anchor = at("2028-01-30T08:00:00.000Z");
    expect([1, 2].map((n) => iso(dueDateOfCycle(anchor, "monthly", n)))).toEqual(["2028-02-29T08:00:00.000Z", "2028-03-30T07:00:00.000Z"]);
  });

  it("a period runs from its due date to the next one, and the periods tile without gaps or overlaps", () => {
    const anchor = at("2026-01-31T08:00:00.000Z");
    for (let n = 0; n < 14; n += 1) {
      const current = periodOfCycle(anchor, "monthly", n);
      expect(current.end.getTime()).toBeGreaterThan(current.start.getTime());
      expect(iso(current.end)).toBe(iso(periodOfCycle(anchor, "monthly", n + 1).start));
    }
  });

  it("rejects a negative or fractional cycle", () => {
    const anchor = at("2026-01-31T08:00:00.000Z");
    expect(() => dueDateOfCycle(anchor, "monthly", -1)).toThrow(RangeError);
    expect(() => dueDateOfCycle(anchor, "monthly", 0.5)).toThrow(RangeError);
  });
});

describe("which cycle is due at a given moment", () => {
  const anchor = at("2026-01-31T08:00:00.000Z");

  it("none before the first charge, cycle 0 at it, and the next one exactly at its own due date", () => {
    expect(cycleIndexAt(anchor, "monthly", at("2026-01-31T07:59:59.999Z"))).toBe(-1);
    expect(cycleIndexAt(anchor, "monthly", anchor)).toBe(0);
    expect(cycleIndexAt(anchor, "monthly", at("2026-02-28T07:59:59.999Z"))).toBe(0);
    expect(cycleIndexAt(anchor, "monthly", at("2026-02-28T08:00:00.000Z"))).toBe(1);
    expect(cycleIndexAt(anchor, "monthly", at("2026-03-30T00:00:00.000Z"))).toBe(1);
    expect(cycleIndexAt(anchor, "monthly", at("2026-03-31T07:00:00.000Z"))).toBe(2);
  });

  it("yearly and far in the future", () => {
    const leap = at("2028-02-29T10:00:00.000Z");
    expect(cycleIndexAt(leap, "yearly", at("2029-02-27T10:00:00.000Z"))).toBe(0);
    expect(cycleIndexAt(leap, "yearly", at("2029-02-28T10:00:00.000Z"))).toBe(1);
    expect(cycleIndexAt(leap, "yearly", at("2032-02-29T10:00:00.000Z"))).toBe(4);
    expect(cycleIndexAt(anchor, "monthly", at("2036-01-31T08:00:00.000Z"))).toBe(120);
  });
});

describe("the launch-price year: one CALENDAR year from the start of the trial", () => {
  it("is the same date and local time next year, not 365 days", () => {
    expect(iso(launchPriceEndsAt(at("2026-10-25T10:30:41.274Z")))).toBe("2027-10-25T09:30:41.274Z"); // 12:30 winter time -> 12:30 summer time
    expect(iso(launchPriceEndsAt(at("2026-01-15T08:00:00.000Z")))).toBe("2027-01-15T08:00:00.000Z");
  });

  it("a leap-year start spans 366 days, a leap day clamps to 28 Feb", () => {
    expect(iso(launchPriceEndsAt(at("2027-10-25T09:00:00.000Z")))).toBe("2028-10-25T09:00:00.000Z");
    const days = (launchPriceEndsAt(at("2027-10-25T09:00:00.000Z")).getTime() - at("2027-10-25T09:00:00.000Z").getTime()) / 86_400_000;
    expect(days).toBe(366);
    expect(iso(launchPriceEndsAt(at("2028-02-29T10:00:00.000Z")))).toBe("2029-02-28T10:00:00.000Z");
  });
});
