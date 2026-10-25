import { GRACE_PERIOD_DAYS } from "@/domain/subscription-grace-period";
import type { SubscriptionStatus } from "@/types/subscription";
import type { BillingTransactionKind, BillingTransactionStatus } from "@/types/billing";

/**
 * What changes locally once the provider has ANSWERED (or failed to answer) ONE charge request. Pure: no I/O - the runner applies it
 * in one database transaction.
 *
 * Owner-approved policy encoded here:
 *  - success: the subscription is `active`; the paid period is the cycle's own calendar period [due, next due) - anchored, so a late
 *    payment shifts nothing; grace is cleared;
 *  - a confirmed failure opens the existing 7-day grace period (the page stays live) and schedules NOTHING: there is no automatic
 *    retry (C) - the field `autoRetry` is the literal `false` in every non-success decision;
 *  - an uncertain result changes nothing and demands a reconciliation by a person; never a retry;
 *  - authorise-only / dry run: the card was only VALIDATED. The decision changes NOTHING: no subscription change, no revenue row, no
 *    paid cycle, no activation, no event - the attempt is just recorded as "authorised" (the database enforces the same rule);
 *  - cancel (E): a charge that goes through for a subscription that was canceled meanwhile is recorded and flagged for review - it
 *    never reactivates the subscription, and nothing is refunded automatically.
 * Money never comes from the provider's text: the amount is the one we asked for (the attempt's snapshot price).
 */

export const AUTOMATIC_RETRY_ENABLED = false as const;

export type ChargeOutcome =
  | { kind: "succeeded"; providerPaymentId: string; providerDocumentId: string | null }
  /** An authorise-only request (a dry run) that the provider validated. Never a charge. */
  | { kind: "authorised"; providerPaymentId: string | null; providerDocumentId: string | null }
  /** The provider answered with a business error. It is NOT proven that nothing was charged: treated as a failed-unverified charge. */
  | { kind: "rejected"; reason: string | null }
  /** Timeout, network error, 5xx, TechnicalError, unreadable / inconsistent reply, ValidPayment=false, VAT unproven. */
  | { kind: "uncertain"; detail: string | null };

export type OutcomeSubscription = {
  status: SubscriptionStatus;
  paymentFailedAt: Date | null;
  gracePeriodEndsAt: Date | null;
};

export type OutcomeCycle = {
  cycleIndex: number;
  dueAt: Date;
  /** The next cycle's due date = the end of the period this payment covers. */
  nextDueAt: Date;
  amountAgorot: number;
};

export type SubscriptionPatch = {
  status?: SubscriptionStatus;
  payment_failed_at?: string | null;
  grace_period_ends_at?: string | null;
  last_payment_succeeded_at?: string | null;
  last_payment_failed_at?: string | null;
  payment_failure_reason?: string | null;
  provider_last_transaction_id?: string | null;
  current_period_started_at?: string | null;
  current_period_ends_at?: string | null;
  next_billing_at?: string | null;
};

export type AttemptStatus = "succeeded" | "failed" | "uncertain" | "authorised";
export type BusinessEventType = "subscription_activated" | "payment_recovered" | "payment_failed";

export type AttentionReason = "failed-unverified" | "uncertain-needs-reconciliation" | "charged-after-cancel";

export type OutcomeTransaction = {
  providerTransactionId: string;
  providerPaymentId: string | null;
  providerDocumentId: string | null;
  kind: BillingTransactionKind;
  status: BillingTransactionStatus;
  amountAgorot: number;
  occurredAt: string;
  failureReason: string | null;
};

export type OutcomeDecision =
  | {
      kind: "authorised";
      attemptStatus: "authorised";
      patch: Record<string, never>;
      transaction: null;
      businessEvent: null;
      activatePlan: false;
      attention: null;
    }
  | {
      kind: "payment-succeeded";
      attemptStatus: "succeeded";
      patch: SubscriptionPatch;
      transaction: OutcomeTransaction;
      businessEvent: BusinessEventType | null;
      /** True when the paid tier must be (re)activated on the business. */
      activatePlan: boolean;
      attention: AttentionReason | null;
    }
  | {
      kind: "payment-failed";
      attemptStatus: "failed";
      patch: SubscriptionPatch;
      transaction: OutcomeTransaction;
      businessEvent: BusinessEventType | null;
      activatePlan: false;
      attention: AttentionReason;
      autoRetry: false;
    }
  | {
      kind: "uncertain";
      attemptStatus: "uncertain";
      patch: Record<string, never>;
      transaction: null;
      businessEvent: null;
      activatePlan: false;
      attention: AttentionReason;
      autoRetry: false;
    };

function safeReason(text: string | null): string | null {
  if (!text) return null;
  const trimmed = text.replace(/\s+/g, " ").trim().slice(0, 160);
  return trimmed.length > 0 ? trimmed : null;
}

export function decideChargeOutcome(input: { subscription: OutcomeSubscription; cycle: OutcomeCycle; attemptId: string; outcome: ChargeOutcome; now: Date }): OutcomeDecision {
  const { subscription: sub, cycle, attemptId, outcome, now } = input;
  const nowIso = now.toISOString();
  const wasCanceled = sub.status === "canceled" || sub.status === "expired";
  const wasInTrouble = sub.status === "grace-period" || sub.status === "past-due";

  if (outcome.kind === "authorised") {
    return { kind: "authorised", attemptStatus: "authorised", patch: {}, transaction: null, businessEvent: null, activatePlan: false, attention: null };
  }

  if (outcome.kind === "uncertain") {
    return { kind: "uncertain", attemptStatus: "uncertain", patch: {}, transaction: null, businessEvent: null, activatePlan: false, attention: "uncertain-needs-reconciliation", autoRetry: AUTOMATIC_RETRY_ENABLED };
  }

  if (outcome.kind === "succeeded") {
    const patch: SubscriptionPatch = {
      // a subscription canceled meanwhile stays canceled (access through the period that was paid); nothing is reactivated
      ...(wasCanceled ? {} : { status: "active" as const }),
      payment_failed_at: null,
      grace_period_ends_at: null,
      payment_failure_reason: null,
      last_payment_succeeded_at: nowIso,
      current_period_started_at: cycle.dueAt.toISOString(),
      current_period_ends_at: cycle.nextDueAt.toISOString(),
      next_billing_at: wasCanceled ? null : cycle.nextDueAt.toISOString(),
      provider_last_transaction_id: outcome.providerPaymentId,
    };
    return {
      kind: "payment-succeeded",
      attemptStatus: "succeeded",
      patch,
      transaction: {
        providerTransactionId: outcome.providerPaymentId,
        providerPaymentId: outcome.providerPaymentId,
        providerDocumentId: outcome.providerDocumentId,
        kind: cycle.cycleIndex === 0 ? "charge" : "renewal",
        status: "succeeded",
        amountAgorot: cycle.amountAgorot,
        occurredAt: nowIso,
        failureReason: null,
      },
      businessEvent: wasCanceled ? null : sub.status === "trialing" ? "subscription_activated" : wasInTrouble ? "payment_recovered" : null,
      activatePlan: !wasCanceled,
      attention: wasCanceled ? "charged-after-cancel" : null,
    };
  }

  // rejected: a failed-unverified charge. No retry is scheduled.
  const reason = safeReason(outcome.reason);
  const patch: SubscriptionPatch = { last_payment_failed_at: nowIso, payment_failure_reason: reason };
  let businessEvent: BusinessEventType | null = null;
  if (!wasCanceled && !wasInTrouble) {
    patch.status = "grace-period";
    patch.payment_failed_at = nowIso;
    patch.grace_period_ends_at = new Date(now.getTime() + GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1000).toISOString();
    businessEvent = "payment_failed";
  }
  return {
    kind: "payment-failed",
    attemptStatus: "failed",
    patch,
    transaction: {
      providerTransactionId: `attempt:${attemptId}`,
      providerPaymentId: null,
      providerDocumentId: null,
      kind: "failed",
      status: "failed",
      amountAgorot: cycle.amountAgorot,
      occurredAt: nowIso,
      failureReason: reason,
    },
    businessEvent,
    activatePlan: false,
    attention: "failed-unverified",
    autoRetry: AUTOMATIC_RETRY_ENABLED,
  };
}
