import { describe, expect, it } from "vitest";
import { addCalendarMonths, addCalendarYears, daysInMonth, fromIsraelParts, toIsraelParts } from "./israel-time";

const iso = (date: Date) => date.toISOString();

describe("Israel wall-clock conversions", () => {
  it("reads the Israel local time of an instant in winter (UTC+2) and summer (UTC+3), with milliseconds", () => {
    expect(toIsraelParts(new Date("2026-01-31T08:00:00.000Z"))).toEqual({ year: 2026, month: 1, day: 31, hour: 10, minute: 0, second: 0, millisecond: 0 });
    expect(toIsraelParts(new Date("2026-07-15T09:30:41.274Z"))).toEqual({ year: 2026, month: 7, day: 15, hour: 12, minute: 30, second: 41, millisecond: 274 });
  });

  it("round-trips through local parts", () => {
    for (const value of ["2026-01-31T08:00:00.000Z", "2026-07-15T09:30:41.274Z", "2027-10-25T09:30:41.274Z", "2026-12-31T21:59:59.999Z"]) {
      expect(iso(fromIsraelParts(toIsraelParts(new Date(value))))).toBe(value);
    }
  });

  it("a wall-clock time that does not exist (the spring change forward, 02:30 on 27 Mar 2026) becomes the same wall time pushed past the gap: 03:30", () => {
    const result = fromIsraelParts({ year: 2026, month: 3, day: 27, hour: 2, minute: 30, second: 0, millisecond: 0 });
    expect(iso(result)).toBe("2026-03-27T00:30:00.000Z");
    expect(toIsraelParts(result)).toMatchObject({ day: 27, hour: 3, minute: 30 });
  });

  it("a wall-clock time that happens twice (the autumn change back, 01:30 on 25 Oct 2026) is the EARLIER instant", () => {
    const result = fromIsraelParts({ year: 2026, month: 10, day: 25, hour: 1, minute: 30, second: 0, millisecond: 0 });
    expect(iso(result)).toBe("2026-10-24T22:30:00.000Z");
  });

  it("rejects an invalid date", () => {
    expect(() => toIsraelParts(new Date("nope"))).toThrow(RangeError);
  });
});

describe("calendar months in Israel time", () => {
  it("clamps to the end of a shorter month and keeps the same local hour across the daylight-saving change", () => {
    const anchor = new Date("2026-01-31T08:00:00.000Z"); // 31 Jan 10:00 local
    expect(iso(addCalendarMonths(anchor, 1))).toBe("2026-02-28T08:00:00.000Z"); // 28 Feb 10:00
    expect(iso(addCalendarMonths(anchor, 2))).toBe("2026-03-31T07:00:00.000Z"); // 31 Mar 10:00 - summer time now, so 07:00Z, still 10:00 local
    expect(iso(addCalendarMonths(anchor, 3))).toBe("2026-04-30T07:00:00.000Z");
    expect(iso(addCalendarMonths(anchor, 4))).toBe("2026-05-31T07:00:00.000Z");
  });

  it("a leap February has a 29th", () => {
    expect(daysInMonth(2028, 2)).toBe(29);
    expect(daysInMonth(2026, 2)).toBe(28);
    expect(daysInMonth(2100, 2)).toBe(28); // a century that is not a leap year
    expect(daysInMonth(2000, 2)).toBe(29);
    expect(iso(addCalendarMonths(new Date("2028-01-31T08:00:00.000Z"), 1))).toBe("2028-02-29T08:00:00.000Z");
    expect(iso(addCalendarMonths(new Date("2028-01-30T08:00:00.000Z"), 1))).toBe("2028-02-29T08:00:00.000Z");
  });

  it("crosses the year boundary, forwards and backwards", () => {
    const anchor = new Date("2026-11-24T10:30:41.274Z");
    expect(iso(addCalendarMonths(anchor, 1))).toBe("2026-12-24T10:30:41.274Z");
    expect(iso(addCalendarMonths(anchor, 2))).toBe("2027-01-24T10:30:41.274Z");
    expect(iso(addCalendarMonths(anchor, 13))).toBe("2027-12-24T10:30:41.274Z");
    expect(iso(addCalendarMonths(anchor, 0))).toBe(iso(anchor));
    expect(iso(addCalendarMonths(anchor, -11))).toBe("2025-12-24T10:30:41.274Z");
  });

  it("a day of the month that falls into the spring gap keeps the wall clock by moving past the gap", () => {
    const anchor = new Date("2026-02-27T00:30:00.000Z"); // 27 Feb 02:30 local
    expect(iso(addCalendarMonths(anchor, 1))).toBe("2026-03-27T00:30:00.000Z"); // 27 Mar 02:30 does not exist -> 03:30 local
  });

  it("a day that falls into the autumn double hour picks the first one", () => {
    const anchor = new Date("2026-09-24T22:30:00.000Z"); // 25 Sep 01:30 local (summer time)
    expect(iso(addCalendarMonths(anchor, 1))).toBe("2026-10-24T22:30:00.000Z");
  });

  it("only whole months are accepted", () => {
    expect(() => addCalendarMonths(new Date(), 1.5)).toThrow(RangeError);
    expect(() => addCalendarYears(new Date(), 0.5)).toThrow(RangeError);
  });
});

describe("calendar years in Israel time", () => {
  it("29 Feb clamps to 28 Feb in a common year and comes back on the next leap day when counted from the original date", () => {
    const anchor = new Date("2028-02-29T10:00:00.000Z");
    expect(iso(addCalendarYears(anchor, 1))).toBe("2029-02-28T10:00:00.000Z");
    expect(iso(addCalendarYears(anchor, 2))).toBe("2030-02-28T10:00:00.000Z");
    expect(iso(addCalendarYears(anchor, 4))).toBe("2032-02-29T10:00:00.000Z");
  });

  it("keeps the local hour when the year crosses the other daylight-saving season", () => {
    expect(iso(addCalendarYears(new Date("2026-07-15T09:00:00.000Z"), 1))).toBe("2027-07-15T09:00:00.000Z");
    expect(iso(addCalendarMonths(new Date("2026-12-15T10:00:00.000Z"), 6))).toBe("2027-06-15T09:00:00.000Z"); // 12:00 local in winter and in summer
  });
});
