import { z } from "zod";
import { BUSINESS_CATEGORIES } from "@/data/business-categories";
import { isSafeHrefOrEmpty } from "@/utils/validate-href";
import { PRIVACY_CONSENT_ERROR } from "@/data/privacy-policy";

export const BUSINESS_TYPE_OPTIONS = [
  { id: "store", label: "חנות" },
  { id: "service-provider", label: "נותן שירות" },
  { id: "home-business", label: "עסק ביתי" },
  { id: "clinic", label: "קליניקה" },
  { id: "restaurant", label: "מסעדה או מזון" },
  { id: "other", label: "עסק אחר" },
] as const;

export const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
export const WEEKDAY_LABEL: Record<(typeof WEEKDAYS)[number], string> = {
  sunday: "ראשון",
  monday: "שני",
  tuesday: "שלישי",
  wednesday: "רביעי",
  thursday: "חמישי",
  friday: "שישי",
  saturday: "שבת",
};

const PHONE_PATTERN = /^\+?[0-9-\s]{6,}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Every schema below is exported and reused as-is by the wizard's per-step/per-item client
 * validators (see PlusRegistrationWizard.tsx) — the actual rules (min lengths, regexes, cross-field
 * refinements) live here once. The client never re-implements a rule; it only re-parses the same
 * schema against a subset of the data to get step-scoped / item-scoped error messages, and the
 * server (actions.ts) parses the full combined schema as the final source of truth.
 */
export const mediaSchema = z.object({ url: z.string().min(1), alt: z.string().trim().max(200) });
export const gallerySchema = mediaSchema.extend({ order: z.number().int().min(0) });

export const serviceSchema = z.object({
  title: z.string().trim().min(1, "יש להזין שם שירות").max(120, "שם השירות ארוך מדי"),
  description: z.string().trim().max(300, "התיאור ארוך מדי").optional(),
  priceLabel: z.string().trim().max(60, "התווית ארוכה מדי").optional(),
});

export const testimonialSchema = z.object({
  authorName: z.string().trim().min(1, "יש להזין שם ממליץ/ה").max(80, "השם ארוך מדי"),
  text: z.string().trim().min(1, "יש להזין את תוכן ההמלצה").max(500, "ההמלצה ארוכה מדי — עד 500 תווים"),
  roleOrContext: z.string().trim().max(80, "השדה ארוך מדי").optional(),
  /** Optional avatar/photo of the recommender — a Storage URL uploaded through the owner editor (checked to live in the business's own media folder on save). */
  imageUrl: z.string().trim().max(500).optional(),
});

export const intervalSchema = z
  .object({
    opensAt: z.string().regex(TIME_PATTERN, "שעת פתיחה אינה תקינה"),
    closesAt: z.string().regex(TIME_PATTERN, "שעת סגירה אינה תקינה"),
  })
  .refine((value) => value.opensAt < value.closesAt, { message: "שעת הסגירה חייבת להיות אחרי שעת הפתיחה" });

export const openingHoursDaySchema = z
  .object({
    day: z.enum(WEEKDAYS),
    closed: z.boolean(),
    intervals: z.array(intervalSchema).max(3, "יותר מדי טווחי שעות ליום אחד"),
  })
  .superRefine((value, ctx) => {
    if (value.closed) return;
    if (value.intervals.length === 0) {
      ctx.addIssue({ code: "custom", path: ["intervals"], message: "יש לבחור שעת סיום" });
      return;
    }
    const sorted = [...value.intervals].sort((a, b) => a.opensAt.localeCompare(b.opensAt));
    for (let i = 1; i < sorted.length; i += 1) {
      if (sorted[i].opensAt < sorted[i - 1].closesAt) {
        ctx.addIssue({ code: "custom", path: ["intervals"], message: "שני טווחי השעות חופפים" });
        break;
      }
    }
  });

export const promotionSchema = z.object({
  title: z.string().trim().min(1, "יש להזין כותרת למבצע").max(120, "הכותרת ארוכה מדי"),
  description: z.string().trim().max(300, "התיאור ארוך מדי").optional(),
  validUntil: z.string().trim().optional(),
});

/** The raw object shape (no cross-field refinements yet) — kept separate so both the full
 * server-side schema below AND the wizard's step-scoped schemas can `.pick()` fields from it
 * without losing that ability (ZodEffects, what `.superRefine()` returns, has no `.pick()`). */
export const plusBusinessRegistrationObjectSchema = z.object({
  registrationId: z.string().uuid(),
  planId: z.enum(["plus", "premium"]),
  billingInterval: z.enum(["monthly", "yearly"]).optional(),

  businessName: z.string().trim().min(1, "יש להזין שם עסק").max(120, "שם העסק ארוך מדי — עד 120 תווים"),
  categoryIds: z
    .array(z.string())
    .min(1, "יש לבחור לפחות קטגוריה אחת")
    .refine((ids) => ids.every((id) => BUSINESS_CATEGORIES.some((category) => category.id === id)), {
      message: "יש לבחור קטגוריות מהרשימה בלבד",
    }),
  businessType: z.string().refine((value) => BUSINESS_TYPE_OPTIONS.some((option) => option.id === value), {
    message: "יש לבחור סוג עסק מהרשימה",
  }),

  contactName: z.string().trim().min(1, "יש להזין שם איש/אשת קשר").max(120, "השם ארוך מדי"),
  contactPhone: z.string().trim().regex(PHONE_PATTERN, "מספר הטלפון אינו תקין"),
  contactEmail: z.string().trim().regex(EMAIL_PATTERN, "כתובת המייל אינה תקינה"),

  publicPhone: z.string().trim().regex(PHONE_PATTERN, "מספר הטלפון הציבורי אינו תקין"),
  publicWhatsapp: z.string().trim().refine((value) => !value || PHONE_PATTERN.test(value), { message: "מספר הוואטסאפ אינו תקין" }),
  publicEmail: z.string().trim().refine((value) => !value || EMAIL_PATTERN.test(value), { message: "כתובת המייל הציבורית אינה תקינה" }),

  shortDescription: z.string().trim().min(1, "יש להזין תיאור קצר").max(300, "התיאור הקצר ארוך מדי — עד 300 תווים"),
  fullDescription: z.string().trim().min(100, "התיאור המלא קצר מדי — לפחות 100 תווים").max(2000, "התיאור המלא ארוך מדי"),

  addressType: z.enum(["physical", "service-area", "both"]),
  address: z.string().trim().max(200).optional(),
  serviceArea: z.string().trim().max(200).optional(),

  coverImage: mediaSchema,
  gallery: z.array(gallerySchema).max(7, "עד 7 תמונות גלריה נוספות (8 בסך הכול כולל התמונה הראשית)"),

  services: z.array(serviceSchema).min(1, "יש להוסיף לפחות שירות אחד").max(12, "עד 12 שירותים"),
  // No minimum — testimonials are optional marketing content, unlike services.
  testimonials: z.array(testimonialSchema).max(10, "עד 10 המלצות"),
  openingHours: z.array(openingHoursDaySchema).length(7, "יש להגדיר את כל ימות השבוע"),

  websiteUrl: z.string().trim().refine((value) => !value || isSafeHrefOrEmpty(value), { message: "כתובת האתר אינה תקינה" }),
  instagramUrl: z.string().trim().refine((value) => !value || isSafeHrefOrEmpty(value), { message: "קישור האינסטגרם אינו תקין" }),
  facebookUrl: z.string().trim().refine((value) => !value || isSafeHrefOrEmpty(value), { message: "קישור הפייסבוק אינו תקין" }),
  tiktokUrl: z.string().trim().refine((value) => !value || isSafeHrefOrEmpty(value), { message: "קישור הטיקטוק אינו תקין" }),

  promotion: promotionSchema.nullable(),

  // z.literal(true, { message }) silently drops the custom message in this Zod version (it falls
  // back to the raw "Invalid literal value, expected true") — z.boolean().refine() is the reliable
  // way to get our own Hebrew message through, here and for the other three consent fields below.
  publicationConsent: z.boolean().refine((v) => v === true, { message: "יש לאשר את פרסום הפרטים" }),
  termsAccepted: z.boolean().refine((v) => v === true, { message: "יש לאשר את תנאי השימוש" }),
  // Its own explicit checkbox (stored with a timestamp + policy version) — not folded into the terms checkbox.
  privacyConsent: z.boolean().refine((v) => v === true, { message: PRIVACY_CONSENT_ERROR }),
  // Plus offers a free trial month; Premium (spec: no promised free month) does not — required
  // only for planId="plus", see the superRefine below.
  trialConsent: z.boolean().optional(),
  // Required only for planId="premium" — see the superRefine below. Optional here so the exact
  // same schema/object shape validates both plans.
  dashboardAccessConsent: z.boolean().optional(),
});

function crossFieldRefine(values: z.infer<typeof plusBusinessRegistrationObjectSchema>, ctx: z.RefinementCtx) {
  if (values.addressType !== "service-area" && !values.address) {
    ctx.addIssue({ code: "custom", path: ["address"], message: "יש להזין כתובת" });
  }
  if (values.addressType !== "physical" && !values.serviceArea) {
    ctx.addIssue({ code: "custom", path: ["serviceArea"], message: "יש להזין אזור שירות" });
  }
  if (values.planId === "plus" && values.trialConsent !== true) {
    ctx.addIssue({ code: "custom", path: ["trialConsent"], message: "יש לאשר את תחילת ימי הניסיון" });
  }
  if (values.planId === "premium" && values.dashboardAccessConsent !== true) {
    ctx.addIssue({
      code: "custom",
      path: ["dashboardAccessConsent"],
      message: "יש לאשר קבלת גישה מאובטחת לאזור האישי במייל",
    });
  }
}

/** The wizard steps the owner may skip entirely (2 = images and description, 3 = services, 4 = hours and contact details). Step 1 and the last step are always required. */
export const SKIPPABLE_STEPS = [2, 3, 4] as const;

/**
 * Full schema — the server's single source of truth (actions.ts). The fields of a step the owner explicitly skipped
 * (`skippedSteps`) may be empty; for every step that was NOT skipped the strict rules of plusBusinessRegistrationObjectSchema
 * apply unchanged, so a registration without `skippedSteps` is validated exactly as before.
 */
const plusBusinessRegistrationSkippableObjectSchema = plusBusinessRegistrationObjectSchema.extend({
  skippedSteps: z.array(z.number().int().min(2).max(4)).max(3).optional(),
  coverImage: mediaSchema.nullable(),
  shortDescription: z.string().trim().max(300, "התיאור הקצר ארוך מדי — עד 300 תווים"),
  fullDescription: z.string().trim().max(2000, "התיאור המלא ארוך מדי"),
  services: z.array(serviceSchema).max(12, "עד 12 שירותים"),
  openingHours: z.array(openingHoursDaySchema).max(7, "יש להגדיר את כל ימות השבוע"),
});

export const plusBusinessRegistrationSchema = plusBusinessRegistrationSkippableObjectSchema.superRefine((values, ctx) => {
  crossFieldRefine(values as z.infer<typeof plusBusinessRegistrationObjectSchema>, ctx);
  const skipped = new Set(values.skippedSteps ?? []);
  if (!skipped.has(2)) {
    if (!values.coverImage) ctx.addIssue({ code: "custom", path: ["coverImage"], message: "יש להעלות תמונה ראשית" });
    if (values.shortDescription.length < 1) ctx.addIssue({ code: "custom", path: ["shortDescription"], message: "יש להזין תיאור קצר" });
    if (values.fullDescription.length < 100) ctx.addIssue({ code: "custom", path: ["fullDescription"], message: "התיאור המלא קצר מדי — לפחות 100 תווים" });
  } else if (values.fullDescription.length > 0 && values.fullDescription.length < 100) {
    // A skipped step may be left empty, but a half-written description is still refused.
    ctx.addIssue({ code: "custom", path: ["fullDescription"], message: "התיאור המלא קצר מדי — לפחות 100 תווים" });
  }
  if (!skipped.has(3) && values.services.length < 1) ctx.addIssue({ code: "custom", path: ["services"], message: "יש להוסיף לפחות שירות אחד" });
  if (!skipped.has(4) && values.openingHours.length !== 7) ctx.addIssue({ code: "custom", path: ["openingHours"], message: "יש להגדיר את כל ימות השבוע" });
});

export type PlusRegistrationFormValues = z.infer<typeof plusBusinessRegistrationSchema>;

// ---- Per-step schemas, all derived from plusBusinessRegistrationObjectSchema above (`.pick()`),
// so a step's validation rules can never drift from the full/server schema's rules. Only the
// address/serviceArea cross-field pair from crossFieldRefine is re-applied at step 1 — everything
// else here is a plain pick, no re-implemented rules. ----

export const plusStepOneSchema = plusBusinessRegistrationObjectSchema
  .pick({
    businessName: true,
    categoryIds: true,
    businessType: true,
    contactName: true,
    contactPhone: true,
    contactEmail: true,
    addressType: true,
    address: true,
    serviceArea: true,
  })
  .superRefine((values, ctx) => {
    if (values.addressType !== "service-area" && !values.address) {
      ctx.addIssue({ code: "custom", path: ["address"], message: "יש להזין כתובת" });
    }
    if (values.addressType !== "physical" && !values.serviceArea) {
      ctx.addIssue({ code: "custom", path: ["serviceArea"], message: "יש להזין אזור שירות" });
    }
  });

export const plusStepTwoSchema = plusBusinessRegistrationObjectSchema.pick({
  coverImage: true,
  shortDescription: true,
  fullDescription: true,
});

/** Just the array-level rules (min/max count) — each service's/testimonial's own fields are checked per-item via `serviceSchema`/`testimonialSchema` directly, for index-specific messages. */
export const plusStepThreeSchema = plusBusinessRegistrationObjectSchema.pick({ services: true, testimonials: true });

export const plusStepFourSchema = plusBusinessRegistrationObjectSchema.pick({
  publicPhone: true,
  publicWhatsapp: true,
  publicEmail: true,
  websiteUrl: true,
  instagramUrl: true,
  facebookUrl: true,
  tiktokUrl: true,
});

export function plusStepFiveSchema(planId: "plus" | "premium") {
  const base = plusBusinessRegistrationObjectSchema.pick({ publicationConsent: true, termsAccepted: true, privacyConsent: true, trialConsent: true, dashboardAccessConsent: true });
  return base.superRefine((values, ctx) => {
    if (planId === "plus" && values.trialConsent !== true) {
      ctx.addIssue({ code: "custom", path: ["trialConsent"], message: "יש לאשר את תחילת ימי הניסיון" });
    }
    if (planId === "premium" && values.dashboardAccessConsent !== true) {
      ctx.addIssue({ code: "custom", path: ["dashboardAccessConsent"], message: "יש לאשר קבלת גישה מאובטחת לאזור האישי במייל" });
    }
  });
}
