import type { SubscriptionStatus } from "@/types/subscription";
import { dueDateOfCycle, type BillingInterval } from "./billing-schedule";
import { decideDueCharge } from "./decide-due-charge";
import { decideChargePrice } from "./price-decision";

/**
 * What a customer of a SUMIT subscription can do on the subscription page, and what to tell them. Pure.
 *
 * Owner-approved policy encoded here (D, E): after a failure (grace or past-due) nothing is charged again until the customer has BOTH
 * replaced the card AND confirmed the amount - this view says which half is missing; cancelling keeps access to the end of what was
 * paid. It decides nothing about money: the charge itself re-checks everything in decideDueCharge and under the database lock.
 */

export type CustomerBillingInput = {
  status: SubscriptionStatus;
  billingInterval: BillingInterval | null;
  trialEndsAt: Date | null;
  currentPeriodEndsAt: Date | null;
  gracePeriodEndsAt: Date | null;
  paidCycles: number;
  cancelAtPeriodEnd: boolean;
  paymentFailedAt: Date | null;
  lastPaymentFailedAt: Date | null;
  priceAmountIls: number | null;
  priceVersion: string | null;
  isLaunchPrice: boolean | null;
  launchPriceEndsAt: Date | null;
  providerCustomerId: string | null;
  cardUpdatedAt: Date | null;
  pilotAllowed: boolean;
  hasOpenAttempt: boolean;
};

export type RecoveryState =
  | { kind: "not-needed" }
  /** The card was replaced after the failure: the customer can confirm this amount and the charge is made right away. */
  | { kind: "ready"; amountAgorot: number }
  /** The card has not been replaced since the last failure. */
  | { kind: "needs-card" }
  /** A charge is in progress or its result is unknown: nothing more can be done until it is resolved. */
  | { kind: "in-progress" }
  /** Automatic billing is off, or this business is outside the pilot. */
  | { kind: "unavailable" }
  /** Our hold: the price after the launch year is not defined. Not the customer's failure. */
  | { kind: "price-hold" }
  /** A person has to look (more than a whole period missed, an inconsistent record, a price problem). */
  | { kind: "needs-person" };

export type CustomerBillingView = {
  canUpdateCard: boolean;
  canCancel: boolean;
  recovery: RecoveryState;
  /** The date the customer keeps access to when they cancel (null = no access left to promise). */
  accessUntilIfCanceled: Date | null;
  /** The next planned charge (null when none is planned: canceled, failed, ended). */
  nextChargeAt: Date | null;
};

const LIVE: SubscriptionStatus[] = ["trialing", "active", "grace-period", "past-due"];

function latest(a: Date | null, b: Date | null): Date | null {
  if (a && b) return a.getTime() >= b.getTime() ? a : b;
  return a ?? b;
}

export function describeCustomerBilling(input: { subscription: CustomerBillingInput; billingEnabled: boolean; pilotOnly: boolean; maxChargeAgorot: number; now: Date }): CustomerBillingView {
  const { subscription: sub, now } = input;
  const live = LIVE.includes(sub.status);
  const canceling = sub.cancelAtPeriodEnd;

  let nextChargeAt: Date | null = null;
  if ((sub.status === "trialing" || sub.status === "active") && !canceling && sub.billingInterval && sub.trialEndsAt) {
    nextChargeAt = dueDateOfCycle(sub.trialEndsAt, sub.billingInterval, sub.paidCycles);
  }

  let accessUntilIfCanceled: Date | null = null;
  if (sub.status === "trialing") accessUntilIfCanceled = sub.trialEndsAt;
  else if (sub.status === "active") accessUntilIfCanceled = sub.currentPeriodEndsAt;
  else if (sub.status === "grace-period") accessUntilIfCanceled = sub.gracePeriodEndsAt;

  return {
    canUpdateCard: live && !canceling,
    canCancel: live && !canceling,
    recovery: describeRecovery(input),
    accessUntilIfCanceled,
    nextChargeAt,
  };
}

function describeRecovery(input: { subscription: CustomerBillingInput; billingEnabled: boolean; pilotOnly: boolean; maxChargeAgorot: number; now: Date }): RecoveryState {
  const { subscription: sub, now } = input;
  if (sub.status !== "grace-period" && sub.status !== "past-due") return { kind: "not-needed" };
  if (sub.cancelAtPeriodEnd) return { kind: "not-needed" };
  if (sub.hasOpenAttempt) return { kind: "in-progress" };
  if (!input.billingEnabled || (input.pilotOnly && !sub.pilotAllowed)) return { kind: "unavailable" };
  if (!sub.billingInterval || !sub.trialEndsAt) return { kind: "needs-person" };

  const dueAt = dueDateOfCycle(sub.trialEndsAt, sub.billingInterval, sub.paidCycles);
  const price = decideChargePrice({ snapshot: { amountIls: sub.priceAmountIls, priceVersion: sub.priceVersion, isLaunchPrice: sub.isLaunchPrice }, launchPriceEndsAt: sub.launchPriceEndsAt, periodStart: dueAt, maxChargeAgorot: input.maxChargeAgorot });
  if (price.kind === "hold") return { kind: "price-hold" };
  if (price.kind === "attention") return { kind: "needs-person" };

  // Ask the charge decision itself, as if the customer confirmed right now: whatever it would refuse is what this view reports.
  // The card's timestamp comes from the database's clock and "now" from the server's: a few milliseconds of difference between the two
  // clocks must not make a confirmation look older than the card update it follows, so the question is asked at the later of the two.
  // (The database re-checks the real, stored timestamps; this only decides what the page offers.)
  const failedAt = latest(sub.paymentFailedAt, sub.lastPaymentFailedAt);
  const at = sub.cardUpdatedAt && sub.cardUpdatedAt.getTime() >= now.getTime() ? new Date(sub.cardUpdatedAt.getTime() + 1) : now;
  const decision = decideDueCharge({
    now: at,
    billingEnabled: input.billingEnabled,
    pilotOnly: input.pilotOnly,
    pilotAllowed: sub.pilotAllowed,
    maxChargeAgorot: input.maxChargeAgorot,
    hasOpenAttempt: false,
    hasUsableCard: sub.providerCustomerId !== null,
    paymentMethodUpdatedAt: sub.cardUpdatedAt,
    customerConfirmation: { confirmedAt: at, amountAgorot: price.amountAgorot },
    subscription: {
      paymentProvider: "sumit",
      status: sub.status,
      billingInterval: sub.billingInterval,
      trialEndsAt: sub.trialEndsAt,
      paidCycles: sub.paidCycles,
      cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
      paymentFailedAt: failedAt,
      priceSnapshot: { amountIls: sub.priceAmountIls, priceVersion: sub.priceVersion, isLaunchPrice: sub.isLaunchPrice },
      launchPriceEndsAt: sub.launchPriceEndsAt,
    },
  });
  if (decision.action === "charge") return { kind: "ready", amountAgorot: decision.amountAgorot };
  switch (decision.reason) {
    case "card-not-updated-after-failure":
    case "no-usable-card":
      return { kind: "needs-card" };
    case "price-not-defined":
      return { kind: "price-hold" };
    case "billing-disabled":
    case "not-in-pilot":
    case "not-sumit":
      return { kind: "unavailable" };
    case "open-attempt":
      return { kind: "in-progress" };
    case "subscription-ended":
    case "cancel-scheduled":
      return { kind: "not-needed" };
    default:
      return { kind: "needs-person" };
  }
}
