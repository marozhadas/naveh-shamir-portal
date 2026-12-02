import { describe, expect, it } from "vitest";
import { buildTrialPlan } from "./build-trial-plan";

const NOW = new Date("2026-12-02T10:00:00.000Z");
const ROW = { plan_tier: "plus", selected_billing_interval: "monthly", offer_code: "launch_standard" };

describe("buildTrialPlan (no-card trial at registration)", () => {
  it("standard offer: 14 days from now, Plus monthly at the launch price", () => {
    const result = buildTrialPlan(ROW, NOW);
    if (!result.ok) throw new Error("expected ok");
    expect(result.plan).toMatchObject({ planId: "plus", interval: "monthly", offerCode: "launch_standard", trialDays: 14, trialStartedAt: NOW.toISOString(), trialEndsAt: "2026-12-16T10:00:00.000Z" });
    expect(result.plan.snapshot).toMatchObject({ amountIls: 39, isLaunchPrice: true });
  });

  it("Premium yearly takes the yearly snapshot; a missing track means monthly", () => {
    const yearly = buildTrialPlan({ ...ROW, plan_tier: "premium", selected_billing_interval: "yearly" }, NOW);
    if (!yearly.ok) throw new Error("expected ok");
    expect(yearly.plan.snapshot.amountIls).toBe(490);
    const missing = buildTrialPlan({ ...ROW, selected_billing_interval: null }, NOW);
    if (!missing.ok) throw new Error("expected ok");
    expect(missing.plan.interval).toBe("monthly");
  });

  it("refuses an unknown plan, track or offer - never guesses", () => {
    expect(buildTrialPlan({ ...ROW, plan_tier: "free" }, NOW)).toEqual({ ok: false, reason: "invalid-plan" });
    expect(buildTrialPlan({ ...ROW, selected_billing_interval: "weekly" }, NOW)).toEqual({ ok: false, reason: "invalid-interval" });
    expect(buildTrialPlan({ ...ROW, offer_code: "pilot_2025" }, NOW)).toEqual({ ok: false, reason: "invalid-offer" });
  });
});
