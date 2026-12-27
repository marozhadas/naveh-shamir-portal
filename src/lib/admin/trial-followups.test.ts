import { describe, expect, it } from "vitest";
import { buildFollowupList, telHref, type FollowupSourceRow } from "./trial-followups";

const NOW = new Date("2026-12-12T10:00:00.000Z");
const row = (over: Partial<FollowupSourceRow> = {}): FollowupSourceRow => ({
  business_registration_id: "reg-1",
  owner_followup_at: "2026-12-12T09:00:00.000Z",
  followup_handled_at: null,
  followup_note: null,
  business_name: "הסטודיו של נועה",
  contact_name: "נועה כהן",
  phone: "050-1234567",
  email: "noa@example.com",
  plan_id: "premium",
  billing_interval: "monthly",
  price_amount_ils: 49,
  trial_ends_at: "2026-12-16T10:00:00.000Z",
  subscription_status: "trialing",
  has_card: false,
  ...over,
});

describe("buildFollowupList", () => {
  it("shows who to call, the plan and price, and the days left", () => {
    const { open } = buildFollowupList([row()], NOW);
    expect(open).toEqual([
      { registrationId: "reg-1", businessName: "הסטודיו של נועה", contactName: "נועה כהן", phone: "050-1234567", email: "noa@example.com", planLabel: "Premium · 49 ₪ לחודש", trialEndsAt: "2026-12-16T10:00:00.000Z", daysLeft: 4, outcome: "waiting", handledAt: null, note: null },
    ]);
  });

  it("open rows first by trial end; handled rows apart, most recent first", () => {
    const { open, handled } = buildFollowupList(
      [
        row({ business_registration_id: "late", trial_ends_at: "2026-12-20T10:00:00.000Z" }),
        row({ business_registration_id: "soon", trial_ends_at: "2026-12-13T10:00:00.000Z" }),
        row({ business_registration_id: "h1", followup_handled_at: "2026-12-11T10:00:00.000Z", followup_note: "דיברנו" }),
        row({ business_registration_id: "h2", followup_handled_at: "2026-12-12T08:00:00.000Z" }),
      ],
      NOW,
    );
    expect(open.map((i) => i.registrationId)).toEqual(["soon", "late"]);
    expect(handled.map((i) => i.registrationId)).toEqual(["h2", "h1"]);
  });

  it("tells whether the customer already continued, pays, or moved to free - so nobody is called for nothing", () => {
    const outcomes = buildFollowupList(
      [row({ business_registration_id: "a", has_card: true }), row({ business_registration_id: "b", subscription_status: "active" }), row({ business_registration_id: "c", subscription_status: "expired" })],
      NOW,
    ).open.map((i) => [i.registrationId, i.outcome]);
    expect(outcomes).toEqual(expect.arrayContaining([["a", "continued"], ["b", "paying"], ["c", "moved-to-free"]]));
  });

  it("a row without a follow-up is not listed; missing details stay empty, never invented", () => {
    expect(buildFollowupList([row({ owner_followup_at: null })], NOW).open).toEqual([]);
    const [item] = buildFollowupList([row({ business_name: " ", contact_name: null, phone: "", plan_id: null, price_amount_ils: null, trial_ends_at: null })], NOW).open;
    expect(item).toMatchObject({ businessName: "(ללא שם)", contactName: null, phone: null, planLabel: "לא ידוע", daysLeft: null });
  });
});

describe("telHref", () => {
  it("keeps digits and a leading +, refuses what is not a phone number", () => {
    expect(telHref("050-123 4567")).toBe("tel:0501234567");
    expect(telHref("+972 50-123-4567")).toBe("tel:+972501234567");
    expect(telHref("abc")).toBeNull();
    expect(telHref(null)).toBeNull();
  });
});
