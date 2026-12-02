import { trialLifecycleDates } from "@/domain/trial-lifecycle";

/**
 * Pure: what the "continue the subscription" page (the link in the day-10 / day-14 / day-37 emails) may offer a business owner, under the
 * business model of 2026-12-02. The database function attach_card_to_trial() re-checks the same conditions under a lock before anything
 * changes; this decides what the page SHOWS and whether the card form is offered at all.
 *
 *   in-trial            still in the free trial, no card yet: save a card, the first charge is at the end of the trial
 *   already-continuing  a card is already saved during the trial: nothing to do, the first charge is at the end of the trial
 *   restorable          the trial ended, the business dropped to free and its content is still kept: save a card, it is charged at once
 *                       (by the billing runner) and the full page comes back
 *   purged              the content was already deleted: there is nothing to restore - the owner contacts the portal
 *   not-applicable      anything else (a paying subscription, a legacy trial, no subscription): the page just links back
 */
export type ContinueOption =
  | { kind: "in-trial"; firstChargeAt: Date }
  | { kind: "already-continuing"; firstChargeAt: Date }
  | { kind: "restorable"; purgeAt: Date }
  | { kind: "purged" }
  | { kind: "not-applicable" };

export type ContinueInput = {
  subscription: { status: string; trialStartedAt: string | null; trialEndsAt: string | null } | null;
  activePlanId: string;
  hasSavedCard: boolean;
  /** The trial_lifecycle row - only trials started at registration have one. */
  lifecycle: { contentPurgedAt: string | null; purgeDueAt: string | null } | null;
  now: Date;
};

export function decideContinueSubscription(input: ContinueInput): ContinueOption {
  const { subscription, lifecycle } = input;
  if (!subscription || !lifecycle) return { kind: "not-applicable" };
  if (lifecycle.contentPurgedAt) return { kind: "purged" };
  const dates = trialLifecycleDates(subscription.trialStartedAt, subscription.trialEndsAt, lifecycle.purgeDueAt);
  if (!dates) return { kind: "not-applicable" };

  if (subscription.status === "trialing" && input.now.getTime() < dates.trialEndsAt.getTime()) {
    return input.hasSavedCard ? { kind: "already-continuing", firstChargeAt: dates.trialEndsAt } : { kind: "in-trial", firstChargeAt: dates.trialEndsAt };
  }
  if (subscription.status === "expired" && input.activePlanId === "basic" && input.now.getTime() < dates.purgeAt.getTime()) {
    return { kind: "restorable", purgeAt: dates.purgeAt };
  }
  return { kind: "not-applicable" };
}
