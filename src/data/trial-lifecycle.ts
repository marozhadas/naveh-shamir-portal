import { TRIAL_DAYS } from "@/data/subscription-pricing";

/**
 * The no-card trial lifecycle (owner decisions of 2026-12-02), defined once. Every number here is
 * counted in whole days from the moment the trial started (registration):
 *
 *   day 0                         welcome email
 *   day paymentLinkDay (10)       payment-link email to the customer + an email and a "to contact" row for the owner
 *   day TRIAL_DAYS (14)           trial ends: with a saved card -> first charge (by the billing runner);
 *                                 without one -> downgrade to free (only the card listing shows, content hidden)
 *                                 + a "you moved to free" email with a link that restores everything
 *   day 14 + 30 - 7 (37)          last warning: the hidden content will be deleted in 7 days
 *   day 14 + 30 (44)              hidden content is deleted permanently
 */
export const TRIAL_LIFECYCLE = {
  trialDays: TRIAL_DAYS,
  paymentLinkDay: 10,
  purgeAfterDowngradeDays: 30,
  purgeWarningDaysBefore: 7,
} as const;
