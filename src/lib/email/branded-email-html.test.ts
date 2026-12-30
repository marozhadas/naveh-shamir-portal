import { describe, expect, it } from "vitest";
import { renderBrandedEmailHtml } from "./branded-email-html";
import { renderTrialNotice } from "@/domain/billing/trial-notices";

const ORIGIN = "https://neveshamir.co.il";

describe("the branded email wrapper", () => {
  it("is RTL Hebrew with the site's logo and a footer link", () => {
    const html = renderBrandedEmailHtml({ subject: "נושא", text: "היי,\n\nשלום", siteOrigin: `${ORIGIN}/` });
    expect(html).toContain('lang="he" dir="rtl"');
    expect(html).toContain(`src="${ORIGIN}/images/logo-white.png"`);
    expect(html).toContain("פורטל נווה שמיר");
    expect(html).toContain("<title>נושא</title>");
  });

  it("turns a link that stands alone on its line into a button, and an inline link into a link", () => {
    const html = renderBrandedEmailHtml({ subject: "s", text: `לניהול העסק: ${ORIGIN}/business/dashboard\n${ORIGIN}/business/dashboard/subscription/continue`, siteOrigin: ORIGIN });
    expect(html).toContain(`<a href="${ORIGIN}/business/dashboard" style="color:`);
    expect(html).toContain("להמשך בקישור");
    expect(html).toContain(`href="${ORIGIN}/business/dashboard/subscription/continue"`);
  });

  it("escapes text, so a business name can never inject markup", () => {
    const html = renderBrandedEmailHtml({ subject: "<b>x</b>", text: 'שלום <script>alert("x")</script> & עוד', siteOrigin: ORIGIN });
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>x</b>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&amp; עוד");
  });

  it("dresses every real trial notice without losing its wording", () => {
    for (const kind of ["trial_welcome", "trial_payment_link", "trial_moved_to_free", "trial_purge_warning"] as const) {
      const { subject, text } = renderTrialNotice({ kind, businessName: "העסק של שושנה", payload: { planId: "plus", trialEndsAt: "2027-01-13T00:00:00Z", purgeAt: "2027-02-12T00:00:00Z" }, siteOrigin: ORIGIN });
      const html = renderBrandedEmailHtml({ subject, text, siteOrigin: ORIGIN });
      expect(html).toContain("העסק של שושנה");
      expect(html).toContain("צוות נווה שמיר".slice(0, 4));
    }
  });
});
