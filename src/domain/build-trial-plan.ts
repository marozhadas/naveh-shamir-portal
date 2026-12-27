import { createPriceSnapshot, isBillingInterval, type BillingInterval, type PaidPlanId, type PriceSnapshot } from "@/data/subscription-pricing";
import { computeTrialWindow, isOfferCode, type OfferCode } from "@/data/subscription-offers";

/**
 * Pure: what a NO-CARD trial (registration of the 2026-12-02 business model) is created from - derived on the
 * server from the stored business row only. It refuses (never guesses) when the plan, billing track or offer
 * is not valid. Provider-neutral on purpose (no PayMe import): the legacy buildSubscriptionPlan adds PayMe's
 * own fields and limits on top of the same rules.
 */
export type TrialPlanRow = { plan_tier: unknown; selected_billing_interval: unknown; offer_code: unknown };

export type TrialPlan = {
  planId: PaidPlanId;
  interval: BillingInterval;
  offerCode: OfferCode;
  trialDays: number;
  trialStartedAt: string;
  trialEndsAt: string;
  snapshot: PriceSnapshot;
};

export type BuildTrialPlanResult = { ok: true; plan: TrialPlan } | { ok: false; reason: "invalid-plan" | "invalid-interval" | "invalid-offer" | "invalid-price" };

export function buildTrialPlan(row: TrialPlanRow, now: Date): BuildTrialPlanResult {
  if (row.plan_tier !== "plus" && row.plan_tier !== "premium") return { ok: false, reason: "invalid-plan" };
  const planId: PaidPlanId = row.plan_tier;

  // A business that never picked a track is on the monthly one (the registration default); anything else must be valid.
  const rawInterval = row.selected_billing_interval ?? "monthly";
  if (!isBillingInterval(rawInterval)) return { ok: false, reason: "invalid-interval" };

  if (!isOfferCode(row.offer_code)) return { ok: false, reason: "invalid-offer" };

  const snapshot = createPriceSnapshot(planId, rawInterval);
  if (!Number.isFinite(snapshot.amountIls) || snapshot.amountIls <= 0) return { ok: false, reason: "invalid-price" };

  const trial = computeTrialWindow(row.offer_code, now);
  return {
    ok: true,
    plan: { planId, interval: rawInterval, offerCode: trial.offerCode, trialDays: trial.trialDays, trialStartedAt: trial.trialStartedAt, trialEndsAt: trial.trialEndsAt, snapshot },
  };
}
