import { describe, expect, it } from "vitest";
import { decideContinueSubscription, type ContinueInput } from "./decide-continue-subscription";
import { decideTrialLifecycle } from "./trial-lifecycle";

const DAY = 86_400_000;
const START = new Date("2026-12-02T10:00:00.000Z");
const END = new Date(START.getTime() + 14 * DAY);
const at = (days: number) => new Date(START.getTime() + days * DAY);

function input(over: Partial<ContinueInput> & { status?: string; days?: number } = {}): ContinueInput {
  return {
    subscription: over.subscription === null ? null : { status: over.status ?? "trialing", trialStartedAt: START.toISOString(), trialEndsAt: END.toISOString() },
    activePlanId: over.activePlanId ?? (over.status === "expired" ? "basic" : "plus"),
    hasSavedCard: over.hasSavedCard ?? false,
    lifecycle: over.lifecycle === undefined ? { contentPurgedAt: null, purgeDueAt: null } : over.lifecycle,
    now: at(over.days ?? 10),
  };
}

describe("decideContinueSubscription", () => {
  it("in the trial without a card: offer the card form, the first charge is at the end of the trial", () => {
    expect(decideContinueSubscription(input())).toEqual({ kind: "in-trial", firstChargeAt: END });
  });

  it("in the trial with a card already saved: nothing more to do", () => {
    expect(decideContinueSubscription(input({ hasSavedCard: true }))).toEqual({ kind: "already-continuing", firstChargeAt: END });
  });

  it("dropped to free with the content still kept: restorable until day 44", () => {
    expect(decideContinueSubscription(input({ status: "expired", days: 14 }))).toEqual({ kind: "restorable", purgeAt: at(44) });
    expect(decideContinueSubscription(input({ status: "expired", days: 43.99 })).kind).toBe("restorable");
    expect(decideContinueSubscription(input({ status: "expired", days: 44 })).kind).toBe("not-applicable");
  });

  it("content already deleted: purged, never a card form", () => {
    expect(decideContinueSubscription(input({ status: "expired", days: 50, lifecycle: { contentPurgedAt: at(44).toISOString(), purgeDueAt: null } }))).toEqual({ kind: "purged" });
  });

  it("a paying subscription, a legacy trial (no lifecycle row) or no subscription: not applicable", () => {
    expect(decideContinueSubscription(input({ status: "active" })).kind).toBe("not-applicable");
    expect(decideContinueSubscription(input({ lifecycle: null })).kind).toBe("not-applicable");
    expect(decideContinueSubscription(input({ subscription: null })).kind).toBe("not-applicable");
  });

  it("a fixed purge date (set at the downgrade) wins over a reopened trial's moved end date - the clock never restarts", () => {
    const reopened = { status: "expired", trialStartedAt: START.toISOString(), trialEndsAt: at(20).toISOString() };
    const lifecycle = { contentPurgedAt: null, purgeDueAt: at(44).toISOString() };
    expect(decideContinueSubscription({ subscription: reopened, activePlanId: "basic", hasSavedCard: true, lifecycle, now: at(30) })).toEqual({ kind: "restorable", purgeAt: at(44) });
    const done = { welcomeAt: null, paymentLinkAt: null, ownerFollowupAt: null, movedToFreeAt: at(14).toISOString(), purgeWarningAt: at(37).toISOString(), contentPurgedAt: null };
    expect(decideTrialLifecycle({ subscription: reopened, hasSavedCard: true, activePlanId: "basic", done, purgeDueAt: at(44).toISOString(), now: at(44) })).toEqual(["purge-content"]);
  });
});
