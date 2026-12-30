import type { OfferCode } from "@/data/subscription-offers";

export type BusinessRegistrationStatus = "pending" | "approved" | "rejected";

/** Mirrors the public.business_registrations table (see the "create_business_registrations" migration). */
export type BusinessRegistrationRow = {
  id: string;
  slug: string;
  business_name: string;
  category_id: string;
  description: string;
  short_description: string | null;
  contact_name: string;
  phone: string | null;
  whatsapp_phone: string | null;
  email: string | null;
  website_url: string | null;
  address: string | null;
  service_area: string | null;
  status: BusinessRegistrationStatus;
  featured: boolean;
  verified: boolean;
  created_at: string;
  reviewed_at: string | null;
  rejection_reason: string | null;
  /** Set once the owner claims this registration via the magic-link callback (email match) — see /auth/callback. Null until then. */
  owner_id: string | null;
  /** Which /business/plans tier the registrant chose (see the "add_plan_tier_to_business_registrations" migration) — defaults to "free" at the DB level. NEVER overwritten downstream — this is `selectedPlanId` in BusinessPlanState terms (see src/types/business-plan.ts). "free" maps to "basic" at the map-registration-to-business.ts boundary. */
  plan_tier: "free" | "plus" | "premium";
  /**
   * The plan tier actually live on the site right now — `activePlanId` in BusinessPlanState terms
   * (see the "add_active_plan_id_to_business_registrations" migration). Starts at "basic" even for
   * a plus/premium registration until a trial/subscription starts (startRealBusinessTrial sets
   * this) or an admin explicitly activates it (changeBusinessPlanAction). This — not plan_tier, and
   * not business_subscriptions.plan_id — is what getBusinessListingAccess() gates display on.
   */
  active_plan_id: "basic" | "plus" | "premium";
  /**
   * Fields collected only by the Plus/Premium wizard (see the "add_plus_registration_fields"
   * migration) — always null for a "free" registration, which never sets them.
   */
  category_ids: string[] | null;
  business_type: string | null;
  public_phone: string | null;
  public_whatsapp: string | null;
  public_email: string | null;
  address_type: "physical" | "service-area" | "both" | null;
  cover_image: { url: string; alt: string } | null;
  gallery: { url: string; alt: string; order: number }[] | null;
  services: { title: string; description?: string; priceLabel?: string }[] | null;
  /** Plus/Premium-only customer testimonials shown in a carousel on the profile page (see the "add_testimonials_to_business_registrations" migration) — always null for a "free" registration. */
  testimonials: { authorName: string; text: string; roleOrContext?: string; imageUrl?: string }[] | null;
  /** The owner's own photo, shown next to the "אודות העסק" heading (see the "owner_photo" migration). Null = no photo, the section looks as it always did. */
  owner_photo: { url: string; alt: string } | null;
  opening_hours:
    | {
        day: "sunday" | "monday" | "tuesday" | "wednesday" | "thursday" | "friday" | "saturday";
        closed: boolean;
        intervals: { opensAt: string; closesAt: string }[];
      }[]
    | null;
  social_links: { instagramUrl?: string; facebookUrl?: string; tiktokUrl?: string } | null;
  promotion: { title: string; description?: string; validUntil?: string } | null;
  /** Never flipped by the registration submission itself — only by the (not-yet-built) secure trial-activation flow. See PlusBusinessRegistrationInput's doc comment. */
  trial_status: "not-started" | "active" | "ended";
  publication_consent: boolean;
  terms_accepted: boolean;
  trial_consent: boolean;
  /** Premium-only consent to receive a secure personal-area access link by email. Always false for free/Plus. */
  dashboard_access_consent: boolean;
  /**
   * Hash of the secret self-edit management-link token (see business-management-token.ts) —
   * mirrors marketplace_listings.management_token_hash. Only ever set by an admin, via the
   * "generate management link" action (never at registration or approval time), and only ever for
   * an approved, active-Premium registration that gave dashboard_access_consent. The raw token
   * itself is never persisted — only this hash.
   */
  management_token_hash: string | null;
  management_token_created_at: string | null;
  management_token_last_used_at: string | null;
  /** Set by updateProfileAction after a successful owner self-edit save — never by admin edits (updateRegistrationFields). Drives the Plus once-per-calendar-month self-edit limit; see getBusinessSelfEditAccess. */
  last_self_edit_at: string | null;
  /** The billing track the owner picked at registration. The price is only snapshotted onto the subscription when the trial starts (see startRealBusinessTrial). */
  selected_billing_interval: "monthly" | "yearly";
  /** Benefit group of THIS business (not of the user) — set only by an admin, frozen once a subscription exists. See subscription-offers.ts. */
  offer_code: OfferCode;
  /** Explicit privacy-policy consent given at submission — whether, when, and which policy version. Rows from before the checkbox existed are false / null. */
  privacy_consent: boolean;
  privacy_consent_at: string | null;
  privacy_policy_version: string | null;
  /** Admin-only: lets this business run PayMe flows while PAYME_ENV=sandbox. Never exposed publicly or to the owner. */
  billing_test_enabled: boolean;
};

/** Fields the public registration form is allowed to submit — status/featured/verified are never client-supplied (RLS also enforces this server-side). */
export type BusinessRegistrationInsert = Pick<
  BusinessRegistrationRow,
  | "slug"
  | "business_name"
  | "category_id"
  | "description"
  | "short_description"
  | "contact_name"
  | "phone"
  | "whatsapp_phone"
  | "email"
  | "website_url"
  | "address"
  | "service_area"
>;
