import { describe, expect, it } from "vitest";
import { TRIAL_NOTICE_KINDS } from "@/domain/billing/trial-notices";
import { mapPendingNotice } from "./customer-rows";

describe("mapPendingNotice - every notice kind the database can hand out is accepted", () => {
  const row = (kind: string) => ({ id: "n1", kind, subscription_id: "s1", business_registration_id: "r1", owner_id: "o1", business_name: "עסק", payload: {}, attempts: 0, request_epoch: 0 });

  for (const kind of ["charge_failed", "grace_ended", "subscription_canceled", ...TRIAL_NOTICE_KINDS]) {
    it(kind, () => {
      expect(mapPendingNotice(row(kind)).kind).toBe(kind);
    });
  }

  it("still refuses a kind it does not know", () => {
    expect(() => mapPendingNotice(row("something_else"))).toThrow();
  });
});
