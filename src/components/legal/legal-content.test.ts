import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TermsContent } from "./TermsContent/TermsContent";
import { PrivacyContent } from "./PrivacyContent/PrivacyContent";
import { PRIVACY_POLICY_VERSION, LEGAL_PAGES_UPDATED } from "@/data/privacy-policy";

const text = (component: () => React.ReactElement) => renderToStaticMarkup(createElement(component)).replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/\s+/g, " ");
const terms = text(TermsContent);
const privacy = text(PrivacyContent);

describe("the terms of use say what the product does (business model of 2026-12-02)", () => {
  it("states the prices, read from the pricing constants", () => {
    for (const price of ["39 ₪ לחודש", "390 ₪ לשנה", "49 ₪ לחודש", "490 ₪ לשנה"]) expect(terms).toContain(price);
    expect(terms).toContain("כוללים מע״מ");
    expect(terms).toContain("מחירי השקה");
  });

  it("states the trial: 14 days, no card, live at once, link on day 10, first charge at the end", () => {
    expect(terms).toContain("14 ימים");
    expect(terms).toContain("ללא כרטיס אשראי וללא חיוב");
    expect(terms).toContain("העסק עולה לאתר מיד");
    expect(terms).toContain("ביום ה-10 לניסיון");
    expect(terms).toContain("החיוב הראשון יתבצע ביום ה-14");
  });

  it("states what happens without a subscription: free card only, content hidden, deleted for good after 30 days, warning 7 days before, restored if they join", () => {
    expect(terms).toContain("מוצג רק כרטיס העסק");
    expect(terms).toContain("30 ימים מיום המעבר");
    expect(terms).toContain("נמחק לצמיתות");
    expect(terms).toContain("7 ימים לפני המחיקה");
    expect(terms).toContain("התוכן יוחזר כפי שהיה");
  });

  it("states automatic renewal, cancellation, the grace period of a failed charge and that cards stay at SUMIT", () => {
    expect(terms).toContain("מתחדש אוטומטית");
    expect(terms).toContain("לבטל את המנוי בכל עת");
    expect(terms).toContain("תקופת חסד");
    expect(terms).toContain("7 ימים (תקופת חסד)");
    expect(terms).toContain("SUMIT");
    expect(terms).toContain("אינם נשמרים בפורטל");
  });

  it("states that registrations are published without prior review, and the Premium promotion starts with the first payment", () => {
    expect(terms).toContain("ללא בדיקה מוקדמת");
    expect(terms).toContain("הקידום מתחיל עם התשלום הראשון ואינו חל בתקופת הניסיון");
  });

  it("promises nothing the product no longer has: no verified badge, no manual approval step", () => {
    expect(terms).not.toMatch(/מאומת|תג/);
    expect(terms).not.toContain("את הזכות לאשר, לדחות");
  });
});

describe("the privacy policy says what the system really collects and does", () => {
  it("covers billing data, the card staying with SUMIT, and the providers the data goes to", () => {
    expect(privacy).toContain("אינם עוברים בשרתי הפורטל");
    expect(privacy).toContain("ארבע הספרות האחרונות");
    for (const provider of ["Supabase", "SUMIT", "Resend", "Vercel", "Google"]) expect(privacy).toContain(provider);
    expect(privacy).toContain("אינו נמכר");
  });

  it("warns that a registration is public at once, and explains the 30-day deletion and the short-lived IP key", () => {
    expect(privacy).toContain("הרשמה מתפרסמת באתר מיד עם שליחתה, ללא בדיקה מוקדמת");
    expect(privacy).toContain("נמחק לצמיתות אחרי 30 ימים");
    // The files are deleted by repositories/purged-media-cleanup.ts (switched on at launch - see the approval package); the cover stays on the card.
    expect(privacy).toContain("כולל קובצי התמונות שהועלו");
    expect(privacy).toContain("פרט לתמונה הראשית");
    expect(privacy).toContain("עד שעה");
    expect(privacy).toContain("ללא IP");
  });

  it("explains the service emails, that they are not marketing, and how to ask for access or deletion", () => {
    expect(privacy).toContain("ביום ה-10 לניסיון");
    expect(privacy).toContain("לא דיוור שיווקי");
    expect(privacy).toContain("לעיין במידע");
  });

  it("no longer says that every registration waits for approval", () => {
    expect(privacy).not.toContain("נשמרים לצורך בדיקה ואישור");
  });
});

describe("versions", () => {
  it("the privacy policy version was bumped with the text, and the pages carry a date", () => {
    expect(PRIVACY_POLICY_VERSION).toBe("2026-v2");
    expect(LEGAL_PAGES_UPDATED).toMatch(/2026/);
  });
});
