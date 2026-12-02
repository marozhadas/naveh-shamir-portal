export type BusinessListingTier = "basic" | "plus" | "premium";

export type BusinessListingAccessReason =
  | "basic-listing"
  | "trial-active"
  | "subscription-active"
  | "subscription-expired"
  | "subscription-past-due"
  | "subscription-grace-period"
  | "business-not-approved"
  | "business-suspended"
  /** activePlanId is plus/premium but there's no subscription in a recognized "live" state — an admin granted this tier directly (see changeBusinessPlanAction). */
  | "admin-granted";

/**
 * The single source of truth for what a business is allowed to show, computed fresh by
 * getBusinessListingAccess() from the business's approval status plus its subscription/trial
 * state — never stored, never inferred from a stored flag, so it can't drift out of
 * sync with the subscription record the way a cached boolean could.
 */
export type BusinessListingAccess = {
  canAppearInArchive: boolean;
  canOpenProfile: boolean;
  canShowFullContactDetails: boolean;
  canShowGallery: boolean;
  canShowServices: boolean;
  canShowOpeningHours: boolean;
  /** Basic never shows the reviews section at all — writing a review, and the "מה אומרים על העסק?" carousel, are both Plus/Premium-only. */
  canShowReviews: boolean;
  /** Plus explicitly does not get this — self-editing (magic-link login, /business/dashboard/profile) is Premium-only. */
  canSelfEdit: boolean;
  /** Premium AND paying (or admin-granted): shown on the homepage and first on the businesses page. Never during a free trial (owner decision 2026-12-02). */
  isPromoted: boolean;
  tier: BusinessListingTier;
  reason: BusinessListingAccessReason;
};
