import { describe, expect, it } from "vitest";
import { findStaleClaims, type OpenAttempt } from "./stale-claims";

const at = (value: string) => new Date(value);
const MINUTE = 60_000;
const NOW = at("2026-11-24T11:00:00.000Z");

describe("claims that were never finished become uncertain - never free", () => {
  const attempts: OpenAttempt[] = [
    { id: "fresh", status: "claimed", claimedAt: at("2026-11-24T10:55:00.000Z") },
    { id: "old", status: "claimed", claimedAt: at("2026-11-24T10:30:00.000Z") },
    { id: "on-the-edge", status: "claimed", claimedAt: at("2026-11-24T10:45:00.000Z") },
    { id: "already-uncertain", status: "uncertain", claimedAt: at("2026-11-01T00:00:00.000Z") },
    { id: "done", status: "succeeded", claimedAt: at("2026-11-01T00:00:00.000Z") },
    { id: "failed", status: "failed", claimedAt: at("2026-11-01T00:00:00.000Z") },
    { id: "abandoned", status: "abandoned", claimedAt: at("2026-11-01T00:00:00.000Z") },
  ];

  it("only a CLAIMED attempt older than the lease is returned (the boundary counts as stale)", () => {
    expect(findStaleClaims(attempts, NOW, 15 * MINUTE)).toEqual(["old", "on-the-edge"]);
  });

  it("nothing else is ever returned: not finished attempts, not already-uncertain ones", () => {
    expect(findStaleClaims(attempts, NOW, 15 * MINUTE)).not.toContain("already-uncertain");
    expect(findStaleClaims(attempts.filter((attempt) => attempt.status !== "claimed"), NOW, MINUTE)).toEqual([]);
  });

  it("the lease must be a positive number", () => {
    expect(() => findStaleClaims(attempts, NOW, 0)).toThrow(RangeError);
    expect(() => findStaleClaims(attempts, NOW, Number.NaN)).toThrow(RangeError);
  });
});
