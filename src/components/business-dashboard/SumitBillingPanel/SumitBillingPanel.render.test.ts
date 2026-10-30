import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SumitBillingPanelData } from "@/lib/billing/customer-page-data";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));
vi.mock("@/app/business/dashboard/sumit-subscription-actions", () => ({
  updateSumitCardAction: async () => ({ status: "success" }),
  confirmSumitResumeAction: async () => ({ status: "success" }),
  cancelSumitSubscriptionAction: async () => ({ status: "success" }),
}));
vi.mock("@/app/business/dashboard/sumit-payment-actions", () => ({ saveSumitPaymentMethodForRegistrationAction: async () => ({ status: "success" }) }));

const { SumitBillingPanel } = await import("./SumitBillingPanel");

const data = (overrides: Partial<SumitBillingPanelData> = {}): SumitBillingPanelData => ({
  registrationId: "11111111-1111-4111-8111-111111111111",
  status: "grace-period",
  cardLast4: "0772",
  canUpdateCard: true,
  canCancel: true,
  recovery: { kind: "needs-card" },
  resumeAmountLabel: null,
  accessUntilIfCanceled: "2026-12-01T10:35:00.000Z",
  nextChargeAt: null,
  graceEndsAt: "2026-12-01T10:35:00.000Z",
  canceled: false,
  cardForm: { companyId: 1, apiPublicKey: "public-key" },
  ...overrides,
});
const html = (d: SumitBillingPanelData) => renderToStaticMarkup(createElement(SumitBillingPanel, { data: d }));

describe("the SUMIT billing panel renders every state the customer can be in", () => {
  it("after a failed charge with the old card: step 1 (replace the card), no charge button, the grace date, update and cancel", () => {
    const out = html(data());
    expect(out).toContain("שלב 1 מתוך 2");
    expect(out).toContain("עדכון כרטיס אשראי");
    expect(out).toContain("לא נחייב שוב מעצמנו");
    expect(out).toContain("ביטול המנוי");
    expect(out).not.toContain("אישור וחיוב");
    expect(out).toContain("0772");
  });

  it("after the card was replaced: step 2 shows the exact amount, a consent box and a DISABLED confirm button", () => {
    const out = html(data({ recovery: { kind: "ready", amountAgorot: 3900 }, resumeAmountLabel: "39 ₪" }));
    expect(out).toContain("שלב 2 מתוך 2");
    expect(out).toContain("אני מאשר/ת חיוב של 39 ₪");
    expect(out).toMatch(/<button[^>]*disabled[^>]*>(?:(?!<\/button>)[\s\S])*אישור וחיוב 39 ₪/);
  });

  it("past-due says the page is hidden and the content is kept", () => {
    const out = html(data({ status: "past-due", graceEndsAt: null, accessUntilIfCanceled: null }));
    expect(out).toContain("העמוד אינו מוצג כרגע");
    expect(out).toContain("התוכן שלכם שמור");
  });

  it("every other recovery state explains itself in words and offers no charge", () => {
    for (const kind of ["in-progress", "unavailable", "price-hold", "needs-person"] as const) {
      const out = html(data({ recovery: { kind } }));
      expect(out, kind).not.toContain("אישור וחיוב");
      expect(out, kind).toMatch(/נחזור אליכם|אינו פעיל|טרם נקבע|דורש טיפול/);
    }
  });

  it("a healthy subscription shows the next charge date, a replace-card button and cancel - and no recovery block", () => {
    const out = html(data({ status: "active", recovery: { kind: "not-needed" }, nextChargeAt: "2026-12-24T10:30:41.274Z", graceEndsAt: null }));
    expect(out).toContain("החיוב הבא מתוכנן");
    expect(out).toContain("החלפת כרטיס אשראי");
    expect(out).not.toContain("שלב 1 מתוך 2");
  });

  it("a canceled subscription says until when the page stays, and offers no card or cancel actions", () => {
    const out = html(data({ status: "canceled", canceled: true, canUpdateCard: false, canCancel: false, recovery: { kind: "not-needed" } }));
    expect(out).toContain("המנוי בוטל");
    expect(out).toContain("לא יתבצעו חיובים נוספים");
    expect(out).not.toContain("ביטול המנוי</button>");
    expect(out).not.toContain("עדכון כרטיס אשראי");
  });

  it("without the card-form configuration (not an allow-listed owner) there is no card button, and nothing leaks", () => {
    const out = html(data({ cardForm: null }));
    expect(out).not.toContain("עדכון כרטיס אשראי");
    expect(out).not.toMatch(/public-key|2503329106/);
  });
});
