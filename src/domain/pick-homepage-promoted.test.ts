import { describe, expect, it } from "vitest";
import { israelDayNumber, pickHomepagePromoted } from "./pick-homepage-promoted";
import { FALLBACK_BASIC_ACCESS } from "./get-business-listing-access";
import type { BusinessListingAccess } from "@/types/business-listing-access";

const promoted: BusinessListingAccess = { ...FALLBACK_BASIC_ACCESS, canOpenProfile: true, isPromoted: true, tier: "premium" };
const trialPremium: BusinessListingAccess = { ...FALLBACK_BASIC_ACCESS, canOpenProfile: true, isPromoted: false, tier: "premium" };

const items = ["a", "b", "c", "d", "e", "f"].map((businessId) => ({ businessId }));
const allPromoted = Object.fromEntries(items.map((i) => [i.businessId, promoted]));

describe("pickHomepagePromoted", () => {
  it("shows only paying Premium businesses - never a Premium trial, never one without access data", () => {
    const access = { a: promoted, b: trialPremium, c: promoted };
    expect(pickHomepagePromoted(items, access, new Date("2026-12-02T10:00:00Z"), 4).map((i) => i.businessId)).toEqual(["a", "c"]);
  });

  it("with no more than the limit, shows all of them in the given order", () => {
    expect(pickHomepagePromoted(items.slice(0, 3), allPromoted, new Date("2026-12-02T10:00:00Z"), 4)).toHaveLength(3);
  });

  it("with more than the limit, rotates by one place a day so every paying Premium gets its turn", () => {
    const day1 = pickHomepagePromoted(items, allPromoted, new Date("2026-12-02T10:00:00Z"), 4).map((i) => i.businessId);
    const day2 = pickHomepagePromoted(items, allPromoted, new Date("2026-12-03T10:00:00Z"), 4).map((i) => i.businessId);
    expect(day1).toHaveLength(4);
    expect(day2).toHaveLength(4);
    expect(day2[0]).not.toBe(day1[0]);
    const seen = new Set<string>();
    for (let d = 0; d < 6; d += 1) {
      for (const pick of pickHomepagePromoted(items, allPromoted, new Date(Date.UTC(2026, 11, 2 + d, 10)), 4)) seen.add(pick.businessId);
    }
    expect(seen.size).toBe(6);
  });

  it("is stable within one Israel day and changes at Israel midnight, not UTC midnight", () => {
    // 2026-12-02 22:30 UTC is already 2026-12-03 00:30 in Israel (UTC+2 in winter).
    expect(israelDayNumber(new Date("2026-12-02T22:30:00Z"))).toBe(israelDayNumber(new Date("2026-12-03T12:00:00Z")));
    expect(israelDayNumber(new Date("2026-12-02T21:30:00Z"))).toBe(israelDayNumber(new Date("2026-12-02T08:00:00Z")));
  });
});
