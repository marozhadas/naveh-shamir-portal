import { PaymentProviderError, type PaymentProvider } from "@/domain/payments/payment-provider";
import { decideDueCharge } from "@/domain/billing/decide-due-charge";
import { decideSumitCancel } from "@/domain/billing/decide-cancel";
import { describeCustomerBilling, type CustomerBillingView } from "@/domain/billing/customer-billing-view";
import type { BillingStore } from "./billing-store";
import type { CustomerBillingStore, ResumeContext } from "./customer-store";
import { executeCharge } from "./charge-runner";

/**
 * What a CUSTOMER of a SUMIT subscription can do: replace the card, confirm a resume after a failed charge, cancel. The owner and the
 * business come from the signed-in session (never from the browser); every rule is enforced again by the database.
 *
 * Approved policy: after a failure nothing is charged again until the customer has replaced the card AND explicitly confirmed the
 * amount (D). The confirmation is stored in the database (single use, 24 hours, exactly this amount, newer than the card update); the
 * charge it authorises goes through the same executeCharge as the schedule - one request, no second attempt, an unclear result is
 * left for a person. Cancelling keeps access to the end of what was paid and refunds nothing (E).
 */

const toView = (ctx: ResumeContext, settings: { automaticBillingEnabled: boolean; pilotOnly: boolean; maxAmountAgorot: number }, now: Date): CustomerBillingView =>
  describeCustomerBilling({ subscription: ctx, billingEnabled: settings.automaticBillingEnabled, pilotOnly: settings.pilotOnly, maxChargeAgorot: settings.maxAmountAgorot, now });

// ---------------------------------------------------------------------------------------------------------------------------------
// replace the card
// ---------------------------------------------------------------------------------------------------------------------------------

export type UpdateCardResult =
  | { status: "updated"; recoveryNext: boolean }
  | { status: "refused"; reason: "not-found" | "not-live" | "invalid-input" | "rejected" | "provider-error" | "record-failed" };

const CARD_UPDATE_STATUSES = ["trialing", "active", "grace-period", "past-due"];

export async function updateCardForSubscription(
  deps: { customers: CustomerBillingStore; provider: PaymentProvider },
  input: { registrationId: string; ownerId: string; payer: { name: string; email: string | null; phone: string | null }; singleUseToken: string },
): Promise<UpdateCardResult> {
  const ctx = await deps.customers.getResumeContext(input.registrationId, input.ownerId);
  if (!ctx) return { status: "refused", reason: "not-found" };
  if (!CARD_UPDATE_STATUSES.includes(ctx.status) || ctx.cancelAtPeriodEnd) return { status: "refused", reason: "not-live" };
  if (!input.payer.name.trim() || !input.singleUseToken) return { status: "refused", reason: "invalid-input" };

  let saved;
  try {
    // the same SUMIT customer (found by our registration id) gets the new card attached
    saved = await deps.provider.savePaymentMethod({
      externalCustomerId: input.registrationId,
      customer: { name: input.payer.name.trim(), email: input.payer.email?.trim() || null, phone: input.payer.phone?.trim() || null },
      paymentToken: input.singleUseToken,
    });
  } catch (error) {
    return { status: "refused", reason: error instanceof PaymentProviderError && error.kind === "rejected" ? "rejected" : error instanceof PaymentProviderError && error.kind === "invalid-input" ? "invalid-input" : "provider-error" };
  }

  try {
    await deps.customers.replaceCard({
      registrationId: input.registrationId,
      ownerId: input.ownerId,
      customerId: saved.customerId,
      paymentMethodId: saved.paymentMethodId ?? null,
      cardMask: saved.cardMask ?? null,
    });
  } catch {
    // The card is at the provider but not recorded here. It is NOT removed again: the customer id is the one that already holds the previous card.
    return { status: "refused", reason: "record-failed" };
  }
  return { status: "updated", recoveryNext: ctx.status === "grace-period" || ctx.status === "past-due" };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// confirm a resume (the second half of a recovery) - and charge, once
// ---------------------------------------------------------------------------------------------------------------------------------

export type ResumeRefusal =
  | "not-found"
  | "not-needed"
  | "needs-card"
  | "in-progress"
  | "billing-off"
  | "price-hold"
  | "needs-person"
  | "amount-changed"
  | "notices-not-ready"
  | "confirmation-refused"
  | "not-chargeable"
  | "claim-refused";

export type ResumeResult =
  | { status: "paid" }
  /** The provider declined (or answered with an error). Not retried. */
  | { status: "declined" }
  /** The result is unknown: nothing is sent again; a person checks. */
  | { status: "uncertain" }
  /** Billing runs in test mode (authorise-only): the card was validated, nothing was charged. */
  | { status: "validated-only" }
  | { status: "refused"; reason: ResumeRefusal; detail?: string };

export async function confirmResume(
  deps: { billing: BillingStore; customers: CustomerBillingStore; provider: PaymentProvider; now: () => Date; environment: "test" | "production"; newRunId: () => string },
  input: { registrationId: string; ownerId: string; confirmedAmountAgorot: number },
): Promise<ResumeResult> {
  const refuse = (reason: ResumeRefusal, detail?: string): ResumeResult => ({ status: "refused", reason, ...(detail ? { detail } : {}) });

  const ctx = await deps.customers.getResumeContext(input.registrationId, input.ownerId);
  if (!ctx) return refuse("not-found");
  const settings = await deps.billing.getSettings();
  const recovery = toView(ctx, settings, deps.now()).recovery;
  switch (recovery.kind) {
    case "not-needed":
      return refuse("not-needed");
    case "needs-card":
      return refuse("needs-card");
    case "in-progress":
      return refuse("in-progress");
    case "unavailable":
      return refuse("billing-off");
    case "price-hold":
      return refuse("price-hold");
    case "needs-person":
      return refuse("needs-person");
    case "ready":
      break;
  }
  // The customer confirms the amount THEY SAW: if it is not the amount due now, nothing is stored and nothing is charged.
  if (!Number.isInteger(input.confirmedAmountAgorot) || input.confirmedAmountAgorot !== recovery.amountAgorot) return refuse("amount-changed");
  if (deps.environment === "production" && !settings.customerFailureNoticesReady) return refuse("notices-not-ready");

  const stored = await deps.customers.recordConfirmation(input.registrationId, input.ownerId, recovery.amountAgorot);
  if (stored.refusedReason || !stored.confirmedAt) return refuse("confirmation-refused", stored.refusedReason ?? undefined);

  // The decision is taken again with the STORED confirmation (the database's own timestamps), exactly as the schedule's logic would.
  const fresh = await deps.customers.getResumeContext(input.registrationId, input.ownerId);
  if (!fresh || !fresh.confirmation || !fresh.billingInterval || !fresh.trialEndsAt) return refuse("not-found");
  const at = new Date(Math.max(deps.now().getTime(), fresh.confirmation.confirmedAt.getTime())); // tolerate a few milliseconds of clock difference to the database
  const failedAt = fresh.paymentFailedAt && fresh.lastPaymentFailedAt ? (fresh.paymentFailedAt.getTime() >= fresh.lastPaymentFailedAt.getTime() ? fresh.paymentFailedAt : fresh.lastPaymentFailedAt) : (fresh.paymentFailedAt ?? fresh.lastPaymentFailedAt);
  const decision = decideDueCharge({
    now: at,
    billingEnabled: settings.automaticBillingEnabled,
    pilotOnly: settings.pilotOnly,
    pilotAllowed: fresh.pilotAllowed,
    maxChargeAgorot: settings.maxAmountAgorot,
    hasOpenAttempt: fresh.hasOpenAttempt,
    hasUsableCard: fresh.providerCustomerId !== null,
    paymentMethodUpdatedAt: fresh.cardUpdatedAt,
    customerConfirmation: { confirmedAt: fresh.confirmation.confirmedAt, amountAgorot: fresh.confirmation.amountAgorot },
    subscription: {
      paymentProvider: "sumit",
      status: fresh.status,
      billingInterval: fresh.billingInterval,
      trialEndsAt: fresh.trialEndsAt,
      paidCycles: fresh.paidCycles,
      cancelAtPeriodEnd: fresh.cancelAtPeriodEnd,
      paymentFailedAt: failedAt,
      priceSnapshot: { amountIls: fresh.priceAmountIls, priceVersion: fresh.priceVersion, isLaunchPrice: fresh.isLaunchPrice },
      launchPriceEndsAt: fresh.launchPriceEndsAt,
    },
  });
  if (decision.action === "skip") return refuse("not-chargeable", decision.reason);

  const executed = await executeCharge(
    { store: deps.billing, provider: deps.provider, now: deps.now, environment: deps.environment, runId: deps.newRunId() },
    { subscriptionId: fresh.subscriptionId, planId: fresh.planId, status: fresh.status, paymentFailedAt: fresh.paymentFailedAt, gracePeriodEndsAt: fresh.gracePeriodEndsAt },
    decision,
    true,
  );
  if (executed.refusedReason) return refuse("claim-refused", executed.refusedReason);
  if (executed.aborted === "could-not-mark-request") return refuse("in-progress");
  if (executed.aborted === "could-not-save-outcome") return { status: "uncertain" };
  switch (executed.outcome) {
    case "payment-succeeded":
      return { status: "paid" };
    case "payment-failed":
      return { status: "declined" };
    case "authorised":
      return { status: "validated-only" };
    default:
      return { status: "uncertain" };
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// cancel
// ---------------------------------------------------------------------------------------------------------------------------------

export type CancelOwnResult =
  | { status: "canceled"; accessUntil: Date | null; openAttemptRemains: boolean }
  | { status: "refused"; reason: "not-found" | "already-ended" | "needs-person" | "changed-meanwhile" };

export async function cancelOwnSubscription(deps: { customers: CustomerBillingStore; now: () => Date }, input: { registrationId: string; ownerId: string }): Promise<CancelOwnResult> {
  // The decision is computed for the state we read; the database re-checks that state under the lock. If it changed in between
  // (for example a payment went through), the decision is taken once more on the fresh state.
  for (let round = 0; round < 2; round += 1) {
    const ctx = await deps.customers.getResumeContext(input.registrationId, input.ownerId);
    if (!ctx) return { status: "refused", reason: "not-found" };
    const decision = decideSumitCancel({
      subscription: { status: ctx.status, trialEndsAt: ctx.trialEndsAt, currentPeriodEndsAt: ctx.currentPeriodEndsAt, gracePeriodEndsAt: ctx.gracePeriodEndsAt },
      hasOpenAttempt: ctx.hasOpenAttempt,
      now: deps.now(),
    });
    if (decision.kind === "no-change") return { status: "refused", reason: "already-ended" };
    if (decision.kind === "needs-attention") return { status: "refused", reason: "needs-person" };
    const result = await deps.customers.cancelSubscription({ registrationId: input.registrationId, ownerId: input.ownerId, expectedStatus: ctx.status, patch: decision.patch });
    if (result.canceled) return { status: "canceled", accessUntil: decision.accessUntil, openAttemptRemains: result.openAttemptRemains };
    if (result.refusedReason === "already-ended") return { status: "refused", reason: "already-ended" };
    if (result.refusedReason !== "stale") return { status: "refused", reason: "not-found" };
  }
  return { status: "refused", reason: "changed-meanwhile" };
}
