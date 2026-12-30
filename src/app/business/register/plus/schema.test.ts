import { describe, expect, it } from "vitest";
import { plusBusinessRegistrationSchema, WEEKDAYS } from "./schema";

function makeValidInput(overrides: Record<string, unknown> = {}) {
  return {
    registrationId: "11111111-1111-1111-1111-111111111111",
    planId: "plus",
    businessName: "מספרת קו הבית",
    categoryIds: ["beauty"],
    businessType: "service-provider",
    contactName: "נועה כהן",
    contactPhone: "0501234567",
    contactEmail: "noa@example.com",
    publicPhone: "0501234567",
    publicWhatsapp: "0501234567",
    publicEmail: "",
    shortDescription: "מספרה שכונתית לכל המשפחה",
    fullDescription: "מספרה שכונתית לכל המשפחה עם ניסיון של שנים רבות, מציעה טיפולי שיער איכותיים ושירות אישי לכל לקוח ולקוחה בסביבה נעימה וביתית.",
    addressType: "physical",
    address: "רחוב הדקל 4",
    serviceArea: "",
    coverImage: { url: "https://example.com/cover.jpg", alt: "תמונה ראשית" },
    gallery: [],
    services: [{ title: "תספורת", description: "", priceLabel: "150 ₪" }],
    testimonials: [],
    openingHours: WEEKDAYS.map((day) => ({ day, closed: day === "saturday", intervals: day === "saturday" ? [] : [{ opensAt: "09:00", closesAt: "18:00" }] })),
    websiteUrl: "",
    instagramUrl: "",
    facebookUrl: "",
    tiktokUrl: "",
    promotion: null,
    publicationConsent: true,
    termsAccepted: true,
    privacyConsent: true,
    trialConsent: true,
    ...overrides,
  };
}

describe("plusBusinessRegistrationSchema", () => {
  it("accepts a fully valid Plus registration", () => {
    const result = plusBusinessRegistrationSchema.safeParse(makeValidInput());
    expect(result.success).toBe(true);
  });

  it("rejects planId values other than plus/premium", () => {
    const result = plusBusinessRegistrationSchema.safeParse(makeValidInput({ planId: "free" }));
    expect(result.success).toBe(false);
  });

  it("requires at least one category", () => {
    const result = plusBusinessRegistrationSchema.safeParse(makeValidInput({ categoryIds: [] }));
    expect(result.success).toBe(false);
  });

  it("requires a cover image", () => {
    const result = plusBusinessRegistrationSchema.safeParse(makeValidInput({ coverImage: undefined }));
    expect(result.success).toBe(false);
  });

  it("requires at least one service", () => {
    const result = plusBusinessRegistrationSchema.safeParse(makeValidInput({ services: [] }));
    expect(result.success).toBe(false);
  });

  it("accepts zero testimonials — unlike services, they're optional", () => {
    const result = plusBusinessRegistrationSchema.safeParse(makeValidInput({ testimonials: [] }));
    expect(result.success).toBe(true);
  });

  it("accepts a valid testimonial with an optional roleOrContext", () => {
    const result = plusBusinessRegistrationSchema.safeParse(
      makeValidInput({ testimonials: [{ authorName: "דנה לוי", text: "שירות מעולה ומקצועי!", roleOrContext: "לקוחה קבועה" }] }),
    );
    expect(result.success).toBe(true);
  });

  it("rejects a testimonial with no author name", () => {
    const result = plusBusinessRegistrationSchema.safeParse(makeValidInput({ testimonials: [{ authorName: "", text: "שירות מעולה!" }] }));
    expect(result.success).toBe(false);
  });

  it("rejects a testimonial with no text", () => {
    const result = plusBusinessRegistrationSchema.safeParse(makeValidInput({ testimonials: [{ authorName: "דנה לוי", text: "" }] }));
    expect(result.success).toBe(false);
  });

  it("rejects more than 10 testimonials", () => {
    const testimonials = Array.from({ length: 11 }, (_, i) => ({ authorName: `לקוח ${i}`, text: "שירות מצוין" }));
    const result = plusBusinessRegistrationSchema.safeParse(makeValidInput({ testimonials }));
    expect(result.success).toBe(false);
  });

  it("rejects a full description shorter than 100 characters", () => {
    const result = plusBusinessRegistrationSchema.safeParse(makeValidInput({ fullDescription: "תיאור קצר מדי" }));
    expect(result.success).toBe(false);
  });

  it("requires all 7 weekdays in openingHours", () => {
    const result = plusBusinessRegistrationSchema.safeParse(makeValidInput({ openingHours: [] }));
    expect(result.success).toBe(false);
  });

  it("rejects an opening-hours interval where closesAt is before opensAt", () => {
    const badHours = WEEKDAYS.map((day) => ({ day, closed: false, intervals: [{ opensAt: "18:00", closesAt: "09:00" }] }));
    const result = plusBusinessRegistrationSchema.safeParse(makeValidInput({ openingHours: badHours }));
    expect(result.success).toBe(false);
  });

  it("rejects more than 10 gallery images (in addition to the cover)", () => {
    const gallery = Array.from({ length: 11 }, (_, i) => ({ url: `https://example.com/${i}.jpg`, alt: "", order: i }));
    const result = plusBusinessRegistrationSchema.safeParse(makeValidInput({ gallery }));
    expect(result.success).toBe(false);
  });

  it("accepts exactly 10 gallery images", () => {
    const gallery = Array.from({ length: 10 }, (_, i) => ({ url: `https://example.com/${i}.jpg`, alt: "", order: i }));
    const result = plusBusinessRegistrationSchema.safeParse(makeValidInput({ gallery }));
    expect(result.success).toBe(true);
  });

  it("rejects an invalid phone number", () => {
    const result = plusBusinessRegistrationSchema.safeParse(makeValidInput({ contactPhone: "abc" }));
    expect(result.success).toBe(false);
  });

  it("rejects an invalid email", () => {
    const result = plusBusinessRegistrationSchema.safeParse(makeValidInput({ contactEmail: "not-an-email" }));
    expect(result.success).toBe(false);
  });

  it("rejects an unsafe website URL", () => {
    const result = plusBusinessRegistrationSchema.safeParse(makeValidInput({ websiteUrl: "javascript:alert(1)" }));
    expect(result.success).toBe(false);
  });

  it("requires address when addressType is physical", () => {
    const result = plusBusinessRegistrationSchema.safeParse(makeValidInput({ addressType: "physical", address: "" }));
    expect(result.success).toBe(false);
  });

  it("requires serviceArea when addressType is service-area", () => {
    const result = plusBusinessRegistrationSchema.safeParse(makeValidInput({ addressType: "service-area", address: "", serviceArea: "" }));
    expect(result.success).toBe(false);
  });

  it("requires all three consent checkboxes to be true for Plus", () => {
    expect(plusBusinessRegistrationSchema.safeParse(makeValidInput({ publicationConsent: false })).success).toBe(false);
    expect(plusBusinessRegistrationSchema.safeParse(makeValidInput({ termsAccepted: false })).success).toBe(false);
    // The server refuses a submission without the explicit privacy consent (cannot be bypassed via the action).
    expect(plusBusinessRegistrationSchema.safeParse(makeValidInput({ privacyConsent: false })).success).toBe(false);
    expect(plusBusinessRegistrationSchema.safeParse(makeValidInput({ trialConsent: false })).success).toBe(false);
  });

  it("accepts a fully valid Premium registration (dashboardAccessConsent instead of trialConsent)", () => {
    const result = plusBusinessRegistrationSchema.safeParse(
      makeValidInput({ planId: "premium", trialConsent: undefined, dashboardAccessConsent: true }),
    );
    expect(result.success).toBe(true);
  });

  it("requires dashboardAccessConsent for Premium, not trialConsent", () => {
    const missingDashboardConsent = plusBusinessRegistrationSchema.safeParse(
      makeValidInput({ planId: "premium", trialConsent: undefined, dashboardAccessConsent: false }),
    );
    expect(missingDashboardConsent.success).toBe(false);

    // Premium doesn't need trialConsent at all — omitting it entirely must not block a valid submission.
    const withoutTrialConsent = plusBusinessRegistrationSchema.safeParse(
      makeValidInput({ planId: "premium", trialConsent: undefined, dashboardAccessConsent: true }),
    );
    expect(withoutTrialConsent.success).toBe(true);
  });

  it("rejects a Plus submission missing trialConsent even if dashboardAccessConsent is set", () => {
    const result = plusBusinessRegistrationSchema.safeParse(
      makeValidInput({ trialConsent: false, dashboardAccessConsent: true }),
    );
    expect(result.success).toBe(false);
  });
});

describe("plusBusinessRegistrationSchema - skipped steps", () => {
  const emptyStep2 = { coverImage: null, shortDescription: "", fullDescription: "", gallery: [] };
  const emptyStep3 = { services: [], testimonials: [] };
  const emptyStep4 = { openingHours: [], websiteUrl: "", publicEmail: "", publicWhatsapp: "" };

  it("accepts empty steps 2, 3 and 4 when they are listed as skipped", () => {
    const result = plusBusinessRegistrationSchema.safeParse(makeValidInput({ ...emptyStep2, ...emptyStep3, ...emptyStep4, skippedSteps: [2, 3, 4] }));
    expect(result.success).toBe(true);
  });

  it("still refuses empty step content that was NOT skipped", () => {
    expect(plusBusinessRegistrationSchema.safeParse(makeValidInput({ ...emptyStep2, skippedSteps: [3, 4] })).success).toBe(false);
    expect(plusBusinessRegistrationSchema.safeParse(makeValidInput({ ...emptyStep3, skippedSteps: [2, 4] })).success).toBe(false);
    expect(plusBusinessRegistrationSchema.safeParse(makeValidInput({ ...emptyStep4, skippedSteps: [2, 3] })).success).toBe(false);
  });

  it("never lets step 1 or the consent step be skipped", () => {
    expect(plusBusinessRegistrationSchema.safeParse(makeValidInput({ businessName: "", skippedSteps: [1] })).success).toBe(false);
    expect(plusBusinessRegistrationSchema.safeParse(makeValidInput({ privacyConsent: false, skippedSteps: [5] })).success).toBe(false);
    expect(plusBusinessRegistrationSchema.safeParse(makeValidInput({ skippedSteps: [1] })).success).toBe(false);
  });

  it("refuses a half-written description even in a skipped step", () => {
    expect(plusBusinessRegistrationSchema.safeParse(makeValidInput({ ...emptyStep2, fullDescription: "קצר מדי", skippedSteps: [2] })).success).toBe(false);
  });
});
