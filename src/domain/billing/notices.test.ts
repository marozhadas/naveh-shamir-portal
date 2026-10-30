import { describe, expect, it } from "vitest";
import { renderBillingNotice } from "./notices";

const ORIGIN = "https://neveshamir.example/";

describe("renderBillingNotice", () => {
  it("a failed charge: names the business and the amount, says until when the page stays, promises NO automatic retry and links to the subscription page", () => {
    const notice = renderBillingNotice({ kind: "charge_failed", businessName: "מאפיית הדוגמה", payload: { amountAgorot: 3900, graceEndsAt: "2026-12-01T10:35:00.000Z", afterConfirmation: false }, siteOrigin: ORIGIN });
    expect(notice.subject).toContain("מאפיית הדוגמה");
    expect(notice.text).toContain("39 ₪");
    expect(notice.text).toContain("1 בדצמבר 2026");
    expect(notice.text).toContain("לא נבצע ניסיון חיוב נוסף מעצמנו");
    expect(notice.text).toContain("https://neveshamir.example/business/dashboard/subscription");
    expect(notice.text).not.toMatch(/ננסה שוב|ניסיון נוסף אוטומטי|החזר/);
  });

  it("a failed confirmed retry says it failed and asks the customer to tell us about any charge that still shows (a rejection is not proof of no charge)", () => {
    const notice = renderBillingNotice({ kind: "charge_failed", businessName: "עסק", payload: { amountAgorot: 4900, graceEndsAt: null, afterConfirmation: true }, siteOrigin: ORIGIN });
    expect(notice.text).toContain("שאישרתם");
    expect(notice.text).toContain("אם בכל זאת מופיע חיוב");
    expect(notice.text).not.toContain("לא חויבתם");
    expect(notice.text).toContain("49 ₪");
  });

  it("the end of the grace period says the page is hidden, the content is kept and nothing is charged without explicit approval", () => {
    const notice = renderBillingNotice({ kind: "grace_ended", businessName: "עסק", payload: {}, siteOrigin: ORIGIN });
    expect(notice.text).toContain("אינו מוצג");
    expect(notice.text).toContain("שמור");
    expect(notice.text).toContain("לא נחייב ללא אישור מפורש");
  });

  it("a cancellation says access lasts to the paid date, content is kept and there is no automatic refund", () => {
    const notice = renderBillingNotice({ kind: "subscription_canceled", businessName: "עסק", payload: { accessUntil: "2026-12-24T10:30:41.274Z" }, siteOrigin: ORIGIN });
    expect(notice.text).toContain("24 בדצמבר 2026");
    expect(notice.text).toContain("לא יתבצעו חיובים נוספים");
    expect(notice.text).toContain("לא מתבצע החזר כספי אוטומטי");
  });

  it("copes with missing facts and never contains card data, tokens or ids", () => {
    for (const kind of ["charge_failed", "grace_ended", "subscription_canceled"] as const) {
      const notice = renderBillingNotice({ kind, businessName: null, payload: { amountAgorot: "x", graceEndsAt: "not a date", providerCustomerId: "2503329106", cardMask: "XXXX0772" }, siteOrigin: ORIGIN });
      expect(notice.subject).toContain("העסק שלכם");
      expect(notice.text).not.toMatch(/Invalid|NaN|undefined|null/);
      expect(notice.text).not.toMatch(/2503329106|0772|token/i);
    }
  });
});
