import { TRIAL_LIFECYCLE } from "@/data/trial-lifecycle";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The no-card trial lifecycle of the 2026-12-02 business model, as ONE pure decision. The database job
 * (supabase/pending-migrations/20261202000000_trial_lifecycle.sql, enqueue_trial_lifecycle()) implements the
 * same rules in SQL - a database test runs both over the same matrix and requires the same answer - and the
 * admin "to contact" list and the owner's subscription page read their dates from here.
 *
 * Every date is counted from the subscription's own trial_started_at / trial_ends_at (snapshotted when the
 * trial started), never from today's offer table.
 */

export type TrialLifecycleStep =
  /** Day 0: the welcome email. */
  | "welcome"
  /** Day 10: the customer's payment-link email. */
  | "payment-link"
  /** Day 10: the owner's email + a row in the admin "to contact" list. */
  | "owner-followup"
  /** Day 14, after the database job downgraded the business: the "you moved to free" email (with a link that restores everything). */
  | "moved-to-free"
  /** 7 days before the permanent deletion: the last warning. */
  | "purge-warning"
  /** 30 days after the downgrade: the hidden content is deleted permanently. */
  | "purge-content";

export type TrialLifecycleInput = {
  subscription: {
    status: string;
    trialStartedAt: string | null;
    trialEndsAt: string | null;
  };
  /** A card is saved for this business (the owner continued through the payment link). Read from billing_payment_methods. */
  hasSavedCard: boolean;
  /** business_registrations.active_plan_id - "basic" after the downgrade. */
  activePlanId: string;
  /** What already happened (the trial_lifecycle row); null = never. */
  done: {
    welcomeAt: string | null;
    paymentLinkAt: string | null;
    ownerFollowupAt: string | null;
    movedToFreeAt: string | null;
    purgeWarningAt: string | null;
    contentPurgedAt: string | null;
  };
  /** trial_lifecycle.purge_due_at - fixed at the downgrade (see trialLifecycleDates). */
  purgeDueAt?: string | null;
  now: Date;
};

export type TrialLifecycleDates = {
  paymentLinkAt: Date;
  trialEndsAt: Date;
  purgeWarningAt: Date;
  purgeAt: Date;
};

/**
 * The calendar of one trial, from its own snapshotted start and end. Null when the row has no trial dates.
 * `purgeDueAt` (trial_lifecycle.purge_due_at) wins when set: it is fixed at the downgrade, so a business that reopened its subscription
 * after the downgrade (attach_card_to_trial moves trial_ends_at to "now" so the first charge is due at once) keeps its ORIGINAL deletion
 * date if that charge then fails - the clock never restarts.
 */
export function trialLifecycleDates(trialStartedAt: string | null, trialEndsAt: string | null, purgeDueAt: string | null = null): TrialLifecycleDates | null {
  if (!trialStartedAt || !trialEndsAt) return null;
  const start = new Date(trialStartedAt).getTime();
  const end = new Date(trialEndsAt).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  const fixedPurge = purgeDueAt ? new Date(purgeDueAt).getTime() : NaN;
  const purgeAt = Number.isFinite(fixedPurge) ? fixedPurge : end + TRIAL_LIFECYCLE.purgeAfterDowngradeDays * DAY_MS;
  return {
    paymentLinkAt: new Date(end - TRIAL_LIFECYCLE.paymentLinkDaysBeforeEnd * DAY_MS),
    trialEndsAt: new Date(end),
    purgeWarningAt: new Date(purgeAt - TRIAL_LIFECYCLE.purgeWarningDaysBefore * DAY_MS),
    purgeAt: new Date(purgeAt),
  };
}

/**
 * Which steps are due NOW. Idempotent by construction: a step already done is never returned again, and every
 * step is bounded so a late run never sends something that no longer makes sense (no payment link after the
 * trial ended, no warning after the purge, nothing at all once the business pays).
 */
export function decideTrialLifecycle(input: TrialLifecycleInput): TrialLifecycleStep[] {
  const dates = trialLifecycleDates(input.subscription.trialStartedAt, input.subscription.trialEndsAt, input.purgeDueAt ?? null);
  if (!dates) return [];
  const now = input.now.getTime();
  const { status } = input.subscription;
  const steps: TrialLifecycleStep[] = [];

  if (status === "trialing") {
    const inTrial = now < dates.trialEndsAt.getTime();
    if (inTrial && !input.done.welcomeAt) steps.push("welcome");
    // Day 10 only for a trial still without a card: an owner who already continued needs no reminder.
    if (inTrial && now >= dates.paymentLinkAt.getTime() && !input.hasSavedCard) {
      if (!input.done.paymentLinkAt) steps.push("payment-link");
      if (!input.done.ownerFollowupAt) steps.push("owner-followup");
    }
    return steps;
  }

  // After the trial: only a business the database job actually downgraded (expired, back to basic) and that
  // has not paid since. Anything else (active, grace, canceled within a paid period...) is the billing side's.
  if (status !== "expired" || input.activePlanId !== "basic" || input.done.contentPurgedAt) return steps;

  const beforePurge = now < dates.purgeAt.getTime();
  if (beforePurge && now >= dates.trialEndsAt.getTime() && !input.done.movedToFreeAt) steps.push("moved-to-free");
  if (beforePurge && now >= dates.purgeWarningAt.getTime() && !input.done.purgeWarningAt) steps.push("purge-warning");
  if (!beforePurge) steps.push("purge-content");
  return steps;
}

/** The fields the permanent purge clears - everything that only the inner page shows. The card listing keeps its name, category, short description, phone and cover image. */
export const PURGED_CONTENT_FIELDS = ["description", "gallery", "services", "opening_hours", "testimonials", "promotion"] as const;
