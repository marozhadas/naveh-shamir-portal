import { describe, expect, it } from "vitest";
import type { OpenAttempt } from "@/lib/billing/billing-store";
import { buildAttemptRows, formatAge, formatAgorot } from "./billing-attention-view";

const NOW = new Date("2026-11-27T10:00:00.000Z");
const attempt = (overrides: Partial<OpenAttempt> = {}): OpenAttempt => ({
  attemptId: "a1",
  subscriptionId: "s1",
  registrationId: "r1",
  status: "uncertain",
  mode: "capture",
  kind: "renewal",
  cycleIndex: 2,
  dueAt: NOW,
  periodStart: NOW,
  periodEnd: NOW,
  amountAgorot: 3900,
  claimedAt: new Date("2026-11-24T10:00:00.000Z"),
  requestSentAt: new Date("2026-11-24T10:00:01.000Z"),
  answeredAt: null,
  providerCustomerId: null,
  providerPaymentId: null,
  providerValid: null,
  providerAmountAgorot: null,
  correlationRef: null,
  providerDocumentId: null,
  escalatedAt: null,
  reconciledAt: null,
  reconciliationResult: null,
  reconciliationPaymentId: null,
  reconciliationNote: null,
  resolvedBy: null,
  resolutionNote: null,
  resolutionEvidence: null,
  ...overrides,
});

describe("billing attention view", () => {
  it("formats shekels and ages", () => {
    expect(formatAgorot(3900)).toBe("39 ₪");
    expect(formatAgorot(3950)).toContain("39.5");
    expect(formatAge(new Date(NOW.getTime() - 10 * 60_000), NOW)).toBe("פחות משעה");
    expect(formatAge(new Date(NOW.getTime() - 5 * 3_600_000), NOW)).toBe("5 שעות");
    expect(formatAge(new Date(NOW.getTime() - 72 * 3_600_000), NOW)).toBe("3 ימים");
  });

  it("shows an escalated attempt first, as urgent, and keeps a dry run out of the list", () => {
    const rows = buildAttemptRows(
      [attempt({ attemptId: "plain" }), attempt({ attemptId: "esc", escalatedAt: NOW }), attempt({ attemptId: "dry", mode: "authorise-only" })],
      new Map([["r1", "עסק"]]),
      NOW,
    );
    expect(rows.map((row) => row.attemptId)).toEqual(["esc", "plain"]);
    expect(rows[0].urgent).toBe(true);
    expect(rows[0].statusLabel).toContain("הוסלם");
  });

  it("a stuck claim can be reconciled or recorded only when it is uncertain", () => {
    const [stuck] = buildAttemptRows([attempt({ status: "claimed" })], new Map(), NOW);
    expect(stuck.canReconcile).toBe(false);
    expect(stuck.canRecordPayment).toBe(false);
    expect(stuck.businessName).toBe("עסק לא מזוהה");
    const [unc] = buildAttemptRows([attempt()], new Map(), NOW);
    expect(unc.canReconcile).toBe(true);
    expect(unc.canRecordPayment).toBe(true);
  });

  it("says plainly when nothing was found and does not call it proof", () => {
    const [row] = buildAttemptRows([attempt({ reconciliationResult: "payment-not-found", reconciliationNote: "הערה" })], new Map(), NOW);
    expect(row.reconciliationLabel).toContain("אינו הוכחה");
    expect(row.reconciliationNote).toBe("הערה");
    const [none] = buildAttemptRows([attempt()], new Map(), NOW);
    expect(none.reconciliationLabel).toBe("טרם הורצה התאמה");
    expect(none.reconciliationNote).toBeNull();
  });

  it("a request that was never marked as sent is shown as such", () => {
    const [row] = buildAttemptRows([attempt({ requestSentAt: null })], new Map(), NOW);
    expect(row.requestSentLabel).toContain("מעולם");
  });
});
