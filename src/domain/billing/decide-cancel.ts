import type { SubscriptionStatus } from "@/types/subscription";

/**
 * What cancelling a SUMIT subscription changes locally. Pure; LOCAL only - there is no provider subscription to cancel.
 *
 * Owner-approved policy (E): cancel leaves access until the end of the period that was PAID, with no automatic refund; nothing is
 * deleted. Removing the saved card at SUMIT is NOT part of cancelling - it is a separate step, taken only after checking that the card
 * is not used by another subscription, and it never touches access that was already paid for.
 *
 * Access until:
 *   trialing     -> the end of the trial;
 *   active       -> the end of the current paid period;
 *   grace-period -> the end of the grace period (the page is live until then);
 *   past-due     -> none: the last period is over and unpaid.
 * The planned billing date is cleared, so the schedule can never charge a canceled subscription.
 */

export type CancelSubscription = {
  status: SubscriptionStatus;
  trialEndsAt: Date | null;
  currentPeriodEndsAt: Date | null;
  gracePeriodEndsAt: Date | null;
};

export type CancelDecision =
  | {
      kind: "canceled";
      patch: {
        status: "canceled";
        cancel_at_period_end: true;
        canceled_at: string;
        current_period_ends_at: string | null;
        next_billing_at: null;
      };
      accessUntil: Date | null;
      /** An attempt that is claimed / uncertain keeps its own life: its result is recorded and nothing further is charged. */
      openAttemptRemains: boolean;
    }
  | { kind: "no-change"; reason: "already-ended" }
  | { kind: "needs-attention"; reason: "unsupported-status" | "no-paid-period-end" };

export function decideSumitCancel(input: { subscription: CancelSubscription; hasOpenAttempt: boolean; now: Date }): CancelDecision {
  const { subscription: sub, now } = input;
  if (sub.status === "canceled" || sub.status === "expired") return { kind: "no-change", reason: "already-ended" };

  let accessUntil: Date | null;
  switch (sub.status) {
    case "trialing":
      accessUntil = sub.trialEndsAt;
      break;
    case "active":
      accessUntil = sub.currentPeriodEndsAt;
      if (!accessUntil) return { kind: "needs-attention", reason: "no-paid-period-end" };
      break;
    case "grace-period":
      accessUntil = sub.gracePeriodEndsAt;
      break;
    case "past-due":
      accessUntil = null;
      break;
    default:
      return { kind: "needs-attention", reason: "unsupported-status" };
  }

  return {
    kind: "canceled",
    patch: { status: "canceled", cancel_at_period_end: true, canceled_at: now.toISOString(), current_period_ends_at: accessUntil ? accessUntil.toISOString() : null, next_billing_at: null },
    accessUntil,
    openAttemptRemains: input.hasOpenAttempt,
  };
}
