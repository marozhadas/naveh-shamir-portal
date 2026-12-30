export type BusinessMediaInput = { url: string; alt: string };

export type BusinessGalleryImageInput = BusinessMediaInput & { order: number };

export type BusinessServiceInput = {
  title: string;
  description?: string;
  priceLabel?: string;
};

export type BusinessOpeningHoursInterval = { opensAt: string; closesAt: string };

export type BusinessOpeningHoursInput = {
  day: "sunday" | "monday" | "tuesday" | "wednesday" | "thursday" | "friday" | "saturday";
  closed: boolean;
  intervals: BusinessOpeningHoursInterval[];
};

export type BusinessTestimonialInput = {
  authorName: string;
  text: string;
  roleOrContext?: string;
  imageUrl?: string;
};

export type BusinessPromotionInput = {
  title: string;
  description?: string;
  validUntil?: string;
};

export type BusinessSocialLinksInput = {
  instagramUrl?: string;
  facebookUrl?: string;
  tiktokUrl?: string;
};

/**
 * What the Plus (and, reusing the same shape, Premium) registration wizard collects — an
 * extension of the free flow's fields (businessRegistrationSchema in business/register/schema.ts),
 * never a parallel/disconnected model. `registrationId` is generated client-side at wizard start so
 * uploaded images can be stored under a stable folder before the row itself exists (see
 * business-media-service.ts), then reused as the actual business_registrations.id at submit time.
 */
export type PlusBusinessRegistrationInput = {
  registrationId: string;
  planId: "plus" | "premium";
  /** The billing track the owner picked (30-day trial applies to both). Optional so older clients/drafts default to monthly. */
  billingInterval?: "monthly" | "yearly";

  businessName: string;
  categoryIds: string[];
  businessType: string;

  contactName: string;
  contactPhone: string;
  contactEmail: string;

  publicPhone: string;
  publicWhatsapp: string;
  publicEmail: string;

  shortDescription: string;
  fullDescription: string;

  addressType: "physical" | "service-area" | "both";
  address: string;
  serviceArea: string;

  /** Wizard steps (2-4) the owner explicitly skipped: their fields may be empty. Step 1 and the final step are never skippable. */
  skippedSteps?: number[];

  coverImage: BusinessMediaInput | null;
  gallery: BusinessGalleryImageInput[];

  services: BusinessServiceInput[];
  testimonials: BusinessTestimonialInput[];
  openingHours: BusinessOpeningHoursInput[];

  websiteUrl: string;
  socialLinks: BusinessSocialLinksInput;

  promotion: BusinessPromotionInput | null;

  publicationConsent: boolean;
  termsAccepted: boolean;
  /** Explicit privacy-policy consent — required; stored server-side with a timestamp and the policy version. */
  privacyConsent: boolean;
  trialConsent: boolean;
  /** Premium-only — "I consent to receiving a secure personal-area access link by email." Ignored for Plus. */
  dashboardAccessConsent?: boolean;
};
