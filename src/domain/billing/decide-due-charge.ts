import type { SubscriptionStatus } from "@/types/subscription";
import { dueDateOfCycle, type BillingInterval } from "./billing-schedule";
import { decideChargePrice, type PriceSnapshotInput } from "./price-decision";

/**
 * Is a SUMIT subscription due for a charge right now, and for what? Pure: it decides, it never charges (the caller claims the
 * attempt in the database and calls the provider exactly once).
 *
 * Owner-approved policy encoded here:
 *  - no automatic retry after a confirmed failed charge (C): a subscription in grace is never re-charged by the schedule;
 *  - after the 7 grace days (`past-due`) charging STOPS (D); it resumes only after the card was updated AND the customer explicitly
 *    confirmed the amount and the payment - the card change alone never triggers a charge;
 *  - a missing price after the launch year is our own hold (F): no charge, no grace, the business stays live, an admin is alerted;
 *  - a canceled / ending subscription is never charged (E);
 *  - an open attempt (claimed or uncertain) blocks everything until a person resolves it;
 *  - one cycle at a time: a subscription that missed more than a whole period is sent to a person, never charged twice in a row.
 * The schedule is anchored to the original calendar (B): cycle n is due n intervals after the first charge, whenever it was paid.
 */

export const DEFAULT_CONFIRMATION_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export type DueChargeSubscription = {
  paymentProvider: string | null;
  status: SubscriptionStatus;
  billingInterval: BillingInterval | null;
  /** The first charge: cycle 0 is due at the end of the trial. */
  trialEndsAt: Date | null;
  /** Cycles already PAID (succeeded). The cycle to bill next has this index. */
  paidCycles: number;
  cancelAtPeriodEnd: boolean;
  paymentFailedAt: Date | null;
  priceSnapshot: PriceSnapshotInput;
  launchPriceEndsAt: Date | null;
};

export type CustomerConfirmation = { confirmedAt: Date; amountAgorot: number };

export type DueChargeInput = {
  now: Date;
  billingEnabled: boolean;
  pilotOnly: boolean;
  pilotAllowed: boolean;
  maxChargeAgorot: number;
  subscription: DueChargeSubscription;
  hasOpenAttempt: boolean;
  hasUsableCard: boolean;
  /** When the saved card was last replaced (null = never). */
  paymentMethodUpdatedAt: Date | null;
  /** The customer's explicit confirmation of the amount and the payment, for a charge after a failure. */
  customerConfirmation: CustomerConfirmation | null;
  confirmationMaxAgeMs?: number;
};

export type SkipReason =
  | "billing-disabled"
  | "not-sumit"
  | "not-in-pilot"
  | "subscription-ended"
  | "cancel-scheduled"
  | "open-attempt"
  | "not-due-yet"
  | "in-grace-no-automatic-retry"
  | "past-due-charges-stopped"
  | "confirmation-missing"
  | "card-not-updated-after-failure"
  | "confirmation-before-card-update"
  | "confirmation-stale"
  | "confirmation-amount-mismatch"
  | "no-usable-card"
  | "price-not-defined"
  | "invalid-schedule"
  | "inconsistent-state"
  | "missed-more-than-one-period"
  | "price-problem";

export type DueChargeDecision =
  | {
      action: "charge";
      kind: "charge" | "renewal";
      cycleIndex: number;
      cycleKey: string;
      dueAt: Date;
      periodStart: Date;
      periodEnd: Date;
      amountAgorot: number;
      priceVersion: string;
      isLaunchPrice: boolean;
      /** True when this charge follows a failure and was authorised by the customer's explicit confirmation. */
      afterCustomerConfirmation: boolean;
    }
  | {
      action: "skip";
      reason: SkipReason;
      /** True when a person (the admin queue) must look at it. */
      attention: boolean;
      /** True when the stop is OURS (a price we have not defined), not the customer's failure: it never opens grace or past-due. */
      ourHold: boolean;
      detail?: string;
    };

function skip(reason: SkipReason, extra: { attention?: boolean; ourHold?: boolean; detail?: string } = {}): DueChargeDecision {
  return { action: "skip", reason, attention: extra.attention ?? false, ourHold: extra.ourHold ?? false, ...(extra.detail ? { detail: extra.detail } : {}) };
}

export function decideDueCharge(input: DueChargeInput): DueChargeDecision {
  const { now, subscription: sub } = input;
  if (!input.billingEnabled) return skip("billing-disabled");
  if (sub.paymentProvider !== "sumit") return skip("not-sumit");
  if (input.pilotOnly && !input.pilotAllowed) return skip("not-in-pilot");
  if (sub.status === "canceled" || sub.status === "expired" || sub.status === "paused") return skip("subscription-ended");
  if (sub.cancelAtPeriodEnd) return skip("cancel-scheduled");
  if (input.hasOpenAttempt) return skip("open-attempt", { attention: true });

  if (!sub.billingInterval || !sub.trialEndsAt || Number.isNaN(sub.trialEndsAt.getTime()) || !Number.isInteger(sub.paidCycles) || sub.paidCycles < 0) {
    return skip("invalid-schedule", { attention: true });
  }
  const cycleIndex = sub.paidCycles;
  if ((sub.status === "trialing" && cycleIndex !== 0) || (sub.status === "active" && cycleIndex === 0)) return skip("inconsistent-state", { attention: true });

  const dueAt = dueDateOfCycle(sub.trialEndsAt, sub.billingInterval, cycleIndex);
  const periodEnd = dueDateOfCycle(sub.trialEndsAt, sub.billingInterval, cycleIndex + 1);
  const afterFailure = sub.status === "grace-period" || sub.status === "past-due";

  if (!afterFailure && now.getTime() < dueAt.getTime()) return skip("not-due-yet");

  // The price of the period that STARTS at its due date (launch price in full, or our hold after the launch year).
  const price = decideChargePrice({ snapshot: sub.priceSnapshot, launchPriceEndsAt: sub.launchPriceEndsAt, periodStart: dueAt, maxChargeAgorot: input.maxChargeAgorot });
  if (price.kind === "hold") return skip("price-not-defined", { attention: true, ourHold: true });
  if (price.kind === "attention") return skip("price-problem", { attention: true, detail: price.reason });

  if (afterFailure) {
    // Never automatic: the schedule alone does not charge after a failure. It resumes only on the customer's explicit confirmation.
    const confirmation = input.customerConfirmation;
    if (!confirmation) return skip(sub.status === "grace-period" ? "in-grace-no-automatic-retry" : "past-due-charges-stopped");
    if (!sub.paymentFailedAt || !input.paymentMethodUpdatedAt || input.paymentMethodUpdatedAt.getTime() <= sub.paymentFailedAt.getTime()) return skip("card-not-updated-after-failure");
    if (confirmation.confirmedAt.getTime() <= input.paymentMethodUpdatedAt.getTime()) return skip("confirmation-before-card-update");
    const maxAge = input.confirmationMaxAgeMs ?? DEFAULT_CONFIRMATION_MAX_AGE_MS;
    if (confirmation.confirmedAt.getTime() > now.getTime() || now.getTime() - confirmation.confirmedAt.getTime() > maxAge) return skip("confirmation-stale");
    if (confirmation.amountAgorot !== price.amountAgorot) return skip("confirmation-amount-mismatch");
  }

  if (!input.hasUsableCard) return skip("no-usable-card", { attention: true });
  // One cycle at a time: if a whole period has passed unpaid, a person decides - never two charges back to back.
  if (now.getTime() >= periodEnd.getTime()) return skip("missed-more-than-one-period", { attention: true });

  return {
    action: "charge",
    kind: cycleIndex === 0 ? "charge" : "renewal",
    cycleIndex,
    cycleKey: `cycle-${cycleIndex}`,
    dueAt,
    periodStart: dueAt,
    periodEnd,
    amountAgorot: price.amountAgorot,
    priceVersion: price.priceVersion,
    isLaunchPrice: price.isLaunchPrice,
    afterCustomerConfirmation: afterFailure,
  };
}
