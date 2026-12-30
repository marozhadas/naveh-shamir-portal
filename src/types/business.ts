import type { OfferCode } from "@/data/subscription-offers";
import type { BusinessPublicationStatus } from "./business-status";
import type { BusinessPlanId } from "./business-plan";

export type BusinessCategory = "אוכל" | "חוגים" | 'גמ"ח' | "שירותים";

export type BusinessGalleryImage = {
  id: string;
  src: string;
  alt: string;
  order: number;
};

export type BusinessService = {
  id: string;
  name: string;
  description?: string;
  priceLabel?: string;
  visible: boolean;
  order: number;
};

export type Weekday = "sunday" | "monday" | "tuesday" | "wednesday" | "thursday" | "friday" | "saturday";

export type BusinessOpeningHours = {
  day: Weekday;
  closed: boolean;
  intervals: { opensAt: string; closesAt: string }[];
};

export type BusinessPromotion = {
  title: string;
  description?: string;
  validUntil?: string;
  ctaLabel?: string;
  ctaUrl?: string;
  visible: boolean;
};

/** A customer testimonial/recommendation — Plus/Premium-only, shown in a carousel on the profile page. */
export type BusinessTestimonial = {
  id: string;
  authorName: string;
  text: string;
  roleOrContext?: string;
  /** Optional photo of the recommender (owner-uploaded). */
  imageUrl?: string;
  order: number;
};

export type BusinessSocialLinks = {
  instagram?: string;
  facebook?: string;
  tiktok?: string;
  youtube?: string;
  linkedin?: string;
};

/** Richer contact/location shapes used only by the full profile page (/businesses/[slug]) — see the note on `Business` below for why these coexist with the flat archive fields instead of replacing them. */
export type BusinessContact = {
  phone?: string;
  whatsappUrl?: string;
  email?: string;
  websiteUrl?: string;
};

export type BusinessLocation = {
  address?: string;
  neighborhood: string;
  city?: string;
  serviceArea?: string;
  latitude?: number;
  longitude?: number;
};

/**
 * Fields from `categoryIds` through `createdAt` were added for the business archive
 * (/businesses) in an earlier phase; fields from `ownerId` on were added for the full profile
 * page (/businesses/[slug]) and the subscription/trial model in this phase. Both sets are
 * additive and optional on purpose: src/data/businesses.ts (the homepage's editor-curated
 * cards) and src/data/businesses-directory.ts (the archive) only ever set the flat fields
 * (`phone`, `whatsappUrl`, `websiteUrl`, `address`, `serviceArea`, `imageUrl`/`imageAlt`) and
 * keep working completely unchanged. The new nested `contact`/`location`/`image` are read only
 * by the profile-page components, with the flat fields as their fallback — see
 * src/utils/business-profile.ts. Duplicating a value in both places for a business that has a
 * full profile is expected and kept in sync by hand in the (still-static) demo data.
 */
export type Business = {
  id: string;
  slug: string;
  name: string;
  category: BusinessCategory;
  description: string;
  imageUrl: string;
  imageAlt: string;
  phone?: string;
  whatsappUrl?: string;
  categoryIds?: string[];
  shortDescription?: string;
  websiteUrl?: string;
  address?: string;
  serviceArea?: string;
  featured?: boolean;
  verified?: boolean;
  visible?: boolean;
  createdAt?: string;

  ownerId?: string;
  status?: BusinessPublicationStatus;
  /** What the owner chose at registration — never overwritten downstream (see src/types/business-plan.ts). */
  selectedPlanId?: BusinessPlanId;
  /** What's actually live on the site right now — the only field getBusinessListingAccess() gates display on. */
  activePlanId?: BusinessPlanId;
  /** The billing track chosen at registration (monthly/yearly). The price itself is only assigned to the subscription when the trial starts. */
  selectedBillingInterval?: "monthly" | "yearly";
  /** Benefit group of this business (standard / pilot) — decides the trial length. Admin-set; never user-supplied. */
  offerCode?: OfferCode;
  /** Last successful owner self-edit save (never set by admin edits). See getBusinessSelfEditAccess. */
  lastSelfEditAt?: string;
  fullDescription?: string;
  image?: { src: string; alt: string };
  gallery?: BusinessGalleryImage[];
  contact?: BusinessContact;
  location?: BusinessLocation;
  openingHours?: BusinessOpeningHours[];
  services?: BusinessService[];
  testimonials?: BusinessTestimonial[];
  /** The owner's photo, shown beside the "אודות העסק" heading. Absent = no photo. */
  ownerPhoto?: { src: string; alt: string };
  socialLinks?: BusinessSocialLinks;
  highlights?: string[];
  promotion?: BusinessPromotion;
  updatedAt?: string;
  publishedAt?: string;
};
