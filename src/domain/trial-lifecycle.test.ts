import { describe, expect, it } from "vitest";
import { decideTrialLifecycle, trialLifecycleDates, type TrialLifecycleInput } from "./trial-lifecycle";

const DAY = 24 * 60 * 60 * 1000;
const START = new Date("2026-12-02T10:00:00.000Z");
const END = new Date(START.getTime() + 14 * DAY);
const at = (days: number) => new Date(START.getTime() + days * DAY);
const NOTHING_DONE = { welcomeAt: null, paymentLinkAt: null, ownerFollowupAt: null, movedToFreeAt: null, purgeWarningAt: null, contentPurgedAt: null };

function input(over: Omit<Partial<TrialLifecycleInput>, "done"> & { status?: string; days?: number; done?: Partial<TrialLifecycleInput["done"]> } = {}): TrialLifecycleInput {
  return {
    subscription: { status: over.status ?? "trialing", trialStartedAt: START.toISOString(), trialEndsAt: END.toISOString() },
    hasSavedCard: over.hasSavedCard ?? false,
    activePlanId: over.activePlanId ?? (over.status === "expired" ? "basic" : "plus"),
    done: { ...NOTHING_DONE, ...over.done },
    now: over.now ?? at(over.days ?? 0),
  };
}

describe("the trial calendar", () => {
  it("day 10 payment link, day 14 end, day 37 last warning, day 44 permanent deletion", () => {
    const dates = trialLifecycleDates(START.toISOString(), END.toISOString());
    expect(dates).toEqual({ paymentLinkAt: at(10), trialEndsAt: at(14), purgeWarningAt: at(37), purgeAt: at(44) });
  });

  it("no calendar for a row without valid trial dates", () => {
    expect(trialLifecycleDates(null, END.toISOString())).toBeNull();
    expect(trialLifecycleDates(END.toISOString(), START.toISOString())).toBeNull();
    expect(decideTrialLifecycle({ ...input(), subscription: { status: "trialing", trialStartedAt: null, trialEndsAt: null } })).toEqual([]);
  });
});

describe("decideTrialLifecycle", () => {
  it("day 0: the welcome email, once", () => {
    expect(decideTrialLifecycle(input({ days: 0 }))).toEqual(["welcome"]);
    expect(decideTrialLifecycle(input({ days: 0, done: { welcomeAt: START.toISOString() } }))).toEqual([]);
  });

  it("days 1-9: nothing new", () => {
    expect(decideTrialLifecycle(input({ days: 9.99, done: { welcomeAt: START.toISOString() } }))).toEqual([]);
  });

  it("day 10 without a card: the customer's payment link and the owner's follow-up, each once", () => {
    const done = { welcomeAt: START.toISOString() };
    expect(decideTrialLifecycle(input({ days: 10, done }))).toEqual(["payment-link", "owner-followup"]);
    expect(decideTrialLifecycle(input({ days: 12, done: { ...done, paymentLinkAt: at(10).toISOString() } }))).toEqual(["owner-followup"]);
    expect(decideTrialLifecycle(input({ days: 12, done: { ...done, paymentLinkAt: at(10).toISOString(), ownerFollowupAt: at(10).toISOString() } }))).toEqual([]);
  });

  it("day 10 with a card already saved: no payment link and no follow-up (the owner already continued)", () => {
    expect(decideTrialLifecycle(input({ days: 10, hasSavedCard: true, done: { welcomeAt: START.toISOString() } }))).toEqual([]);
  });

  it("a late run after the trial ended never sends the welcome or a payment link to a still-'trialing' row", () => {
    expect(decideTrialLifecycle(input({ days: 14 }))).toEqual([]);
  });

  it("day 14, downgraded by the database job: the 'moved to free' email, once", () => {
    expect(decideTrialLifecycle(input({ status: "expired", days: 14 }))).toEqual(["moved-to-free"]);
    expect(decideTrialLifecycle(input({ status: "expired", days: 20, done: { movedToFreeAt: at(14).toISOString() } }))).toEqual([]);
  });

  it("day 37: the last warning before the permanent deletion, once", () => {
    const done = { movedToFreeAt: at(14).toISOString() };
    expect(decideTrialLifecycle(input({ status: "expired", days: 36.99, done }))).toEqual([]);
    expect(decideTrialLifecycle(input({ status: "expired", days: 37, done }))).toEqual(["purge-warning"]);
    expect(decideTrialLifecycle(input({ status: "expired", days: 40, done: { ...done, purgeWarningAt: at(37).toISOString() } }))).toEqual([]);
  });

  it("day 44: the permanent deletion - and no more emails after it is due", () => {
    expect(decideTrialLifecycle(input({ status: "expired", days: 44, done: { movedToFreeAt: at(14).toISOString(), purgeWarningAt: at(37).toISOString() } }))).toEqual(["purge-content"]);
    // even if the earlier emails never went out, a purge that is due never sends a warning "in 7 days" any more
    expect(decideTrialLifecycle(input({ status: "expired", days: 50 }))).toEqual(["purge-content"]);
    expect(decideTrialLifecycle(input({ status: "expired", days: 50, done: { contentPurgedAt: at(44).toISOString() } }))).toEqual([]);
  });

  it("a business that paid (active again, or on a paid plan) is never warned or purged", () => {
    expect(decideTrialLifecycle(input({ status: "active", days: 50 }))).toEqual([]);
    expect(decideTrialLifecycle(input({ status: "expired", activePlanId: "plus", days: 50 }))).toEqual([]);
    expect(decideTrialLifecycle(input({ status: "grace-period", days: 50 }))).toEqual([]);
  });
});
