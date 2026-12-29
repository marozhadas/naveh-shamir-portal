import { describe, expect, it } from "vitest";
import { renderBillingNotice } from "./notices";
import { CONTINUE_SUBSCRIPTION_PATH, TRIAL_NOTICE_KINDS, renderTrialNotice } from "./trial-notices";

const ORIGIN = "https://neveshamir.co.il";
const base = { businessName: "הסטודיו של נועה", siteOrigin: ORIGIN };
const TRIAL_ENDS = "2026-12-16T10:00:00.000Z";
const PURGE_AT = "2027-01-15T10:00:00.000Z";

describe("the no-card trial emails", () => {
  it("welcome: the page is live, no card, when the link comes, and what happens without continuing", () => {
    const { subject, text } = renderTrialNotice({ ...base, kind: "trial_welcome", payload: { trialEndsAt: TRIAL_ENDS, paymentLinkAt: "2026-12-12T10:00:00.000Z", planId: "premium" } });
    expect(subject).toContain("הסטודיו של נועה");
    expect(text).toContain("במסלול Premium");
    expect(text).toContain("בלי כרטיס אשראי ובלי חיוב");
    expect(text).toContain("16 בדצמבר 2026");
    expect(text).toContain("12 בדצמבר 2026");
    expect(text).toContain("יישמר עוד 30 יום");
  });

  it("payment link: the link, the launch price, and that the first charge is only at the end of the trial", () => {
    const { text } = renderTrialNotice({ ...base, kind: "trial_payment_link", payload: { trialEndsAt: TRIAL_ENDS, planId: "plus", billingInterval: "monthly", amountIls: 39 } });
    expect(text).toContain(`${ORIGIN}${CONTINUE_SUBSCRIPTION_PATH}`);
    expect(text).toContain("39 ₪ לחודש, מחיר השקה");
    expect(text).toContain("החיוב הראשון יתבצע רק ב-16 בדצמבר 2026");
  });

  it("moved to free: only the card shows, content kept until the purge date, the link restores everything", () => {
    const { subject, text } = renderTrialNotice({ ...base, kind: "trial_moved_to_free", payload: { purgeAt: PURGE_AT } });
    expect(subject).toContain("עבר למסלול החינמי");
    expect(text).toContain("כרטיס העסק ממשיך להופיע");
    expect(text).toContain("15 בינואר 2027");
    expect(text).toContain("הכל חוזר בדיוק כמו שהיה");
    expect(text).toContain(CONTINUE_SUBSCRIPTION_PATH);
  });

  it("purge warning: the date, that it cannot be restored, and that the free card stays", () => {
    const { subject, text } = renderTrialNotice({ ...base, kind: "trial_purge_warning", payload: { purgeAt: PURGE_AT } });
    expect(subject).toContain("בעוד 7 ימים");
    expect(text).toContain("15 בינואר 2027");
    expect(text).toContain("לא נוכל לשחזר");
    expect(text).toContain("כרטיס העסק במסלול החינמי ימשיך להופיע");
  });

  it("owner follow-up: who to call and where in the panel", () => {
    const { subject, text } = renderTrialNotice({
      ...base,
      kind: "owner_trial_followup",
      payload: { trialEndsAt: TRIAL_ENDS, planId: "premium", billingInterval: "yearly", amountIls: 490, registrationId: "reg-1", contactName: "נועה כהן", phone: "050-1234567", email: "noa@example.com" },
    });
    expect(subject).toContain("לפנות ללקוח");
    expect(text).toContain("Premium, 490 ₪ לשנה");
    expect(text).toContain("איש קשר: נועה כהן");
    expect(text).toContain("טלפון: 050-1234567");
    expect(text).toContain("מייל: noa@example.com");
    expect(text).toContain(`${ORIGIN}/admin/businesses/reg-1`);
  });

  it("never invents a date, price or contact it was not given", () => {
    for (const kind of TRIAL_NOTICE_KINDS) {
      const { text } = renderTrialNotice({ ...base, kind, payload: {} });
      expect(text, kind).not.toMatch(/undefined|null|NaN|Invalid Date|₪/);
    }
    expect(renderTrialNotice({ ...base, kind: "owner_trial_followup", payload: {} }).text).toContain("טלפון: לא צוין");
  });

  it("customer texts carry no ids, tokens or card data; an empty business name falls back to 'העסק שלכם'", () => {
    for (const kind of TRIAL_NOTICE_KINDS.filter((k) => k !== "owner_trial_followup")) {
      const { text } = renderTrialNotice({ ...base, businessName: "  ", kind, payload: { trialEndsAt: TRIAL_ENDS, purgeAt: PURGE_AT, registrationId: "reg-1", phone: "050" } });
      expect(text, kind).toContain("העסק שלכם");
      expect(text, kind).not.toMatch(/reg-1|050|token|XXXX/);
    }
  });

  it("renderBillingNotice routes the trial kinds to these texts", () => {
    expect(renderBillingNotice({ ...base, kind: "trial_purge_warning", payload: { purgeAt: PURGE_AT } }).subject).toContain("בעוד 7 ימים");
  });
});
