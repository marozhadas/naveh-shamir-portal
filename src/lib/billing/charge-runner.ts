import type { PaymentProvider, PaymentResult } from "@/domain/payments/payment-provider";
import { decideDueCharge, type DueChargeDecision } from "@/domain/billing/decide-due-charge";
import { decideChargeOutcome, type ChargeOutcome, type OutcomeDecision } from "@/domain/billing/decide-charge-outcome";
import { classifyProviderAnswer, type AttemptMode } from "@/domain/billing/classify-provider-result";
import type { SubscriptionStatus } from "@/types/subscription";
import type { ApplyOutcomeRequest, BillingStore, ChargeCandidate } from "./billing-store";

/**
 * One run of the charge schedule. It decides with the pure logic of domain/billing and does exactly ONE thing that moves money: for
 * each due subscription it calls provider.charge ONCE - and only after the database has
 *   1. CLAIMED an attempt (one open attempt per subscription, re-validated under a row lock, so parallel runs cannot double-claim), and
 *   2. MARKED the request as about to be sent (the database refuses to mark the same attempt twice).
 * Then, in this order and with no retry anywhere:
 *   3. the provider's answer is written down at once (record_provider_answer), before anything else is decided;
 *   4. the whole outcome is applied in ONE database transaction (apply_charge_outcome).
 * If the process dies at any moment after 1, the attempt is left open (claimed -> uncertain by the sweep) holding the evidence it
 * had gathered; the next run cannot claim that subscription again and nothing is ever re-sent automatically.
 *
 * It never decides policy: no retry schedule, no grace beyond the one decideChargeOutcome opens, nothing for a customer's
 * confirmation (a recovery after a failure is a separate, customer-initiated action, not part of the schedule).
 */

export type RunReport = {
  /** The kill switch is off: nothing was examined. */
  disabled?: true;
  /** A guard stopped the whole run before anything was claimed. */
  blocked?: "production-notices-not-ready" | "dry-run-in-production";
  /** The run stopped early: it could not mark the request, or could not save an outcome (the attempt stays open; nothing is re-sent). */
  aborted?: "could-not-mark-request" | "could-not-save-outcome";
  examined: number;
  charged: number;
  authorised: number;
  failed: number;
  uncertain: number;
  skipped: Record<string, number>;
  claimRefused: Record<string, number>;
  /** How many requests were sent to the provider in this run. */
  providerCalls: number;
};

export type RunDeps = {
  store: BillingStore;
  provider: PaymentProvider;
  now: () => Date;
  environment: "test" | "production";
  runId: string;
  limit?: number;
};

const PLAN_NAME: Record<string, string> = { plus: "Plus", premium: "Premium" };

function emptyReport(): RunReport {
  return { examined: 0, charged: 0, authorised: 0, failed: 0, uncertain: 0, skipped: {}, claimRefused: {}, providerCalls: 0 };
}

const bump = (counts: Record<string, number>, key: string) => {
  counts[key] = (counts[key] ?? 0) + 1;
};

export async function runDueCharges(deps: RunDeps): Promise<RunReport> {
  const { store, provider, now, environment, runId } = deps;
  const report = emptyReport();

  const settings = await store.getSettings();
  if (!settings.automaticBillingEnabled) return { ...report, disabled: true };
  if (environment === "production" && !settings.customerFailureNoticesReady) return { ...report, blocked: "production-notices-not-ready" };
  const mode: AttemptMode = provider.dryRun ? "authorise-only" : "capture";
  if (environment === "production" && mode === "authorise-only") return { ...report, blocked: "dry-run-in-production" };

  const candidates = await store.listCandidates(Math.min(deps.limit ?? settings.maxChargesPerRun, settings.maxChargesPerRun));
  for (const candidate of candidates) {
    report.examined += 1;
    const decision = decideDueCharge({
      now: now(),
      billingEnabled: true,
      pilotOnly: settings.pilotOnly,
      pilotAllowed: candidate.pilotAllowed,
      maxChargeAgorot: settings.maxAmountAgorot,
      hasOpenAttempt: false, // listed candidates have none; the database re-checks under the lock
      hasUsableCard: candidate.providerCustomerId !== null,
      paymentMethodUpdatedAt: null,
      customerConfirmation: null, // the schedule never charges after a failure
      subscription: {
        paymentProvider: "sumit",
        status: candidate.status,
        billingInterval: candidate.billingInterval,
        trialEndsAt: candidate.trialEndsAt,
        paidCycles: candidate.paidCycles,
        cancelAtPeriodEnd: candidate.cancelAtPeriodEnd,
        paymentFailedAt: candidate.paymentFailedAt,
        priceSnapshot: { amountIls: candidate.priceAmountIls, priceVersion: candidate.priceVersion, isLaunchPrice: candidate.isLaunchPrice },
        launchPriceEndsAt: candidate.launchPriceEndsAt,
      },
    });

    if (decision.action === "skip") {
      bump(report.skipped, decision.reason);
      if (decision.attention) await raiseAttention(store, candidate, decision.reason, decision.ourHold, decision.detail);
      continue;
    }

    const executed = await executeCharge(
      { store, provider, now, environment, runId },
      { subscriptionId: candidate.subscriptionId, planId: candidate.planId, status: candidate.status, paymentFailedAt: candidate.paymentFailedAt, gracePeriodEndsAt: null },
      decision,
      false,
    );
    if (executed.refusedReason) {
      bump(report.claimRefused, executed.refusedReason);
      continue;
    }
    if (executed.providerCalled) report.providerCalls += 1;
    if (executed.aborted) {
      report.aborted = executed.aborted;
      break;
    }
    if (executed.outcome === "payment-succeeded") report.charged += 1;
    else if (executed.outcome === "authorised") report.authorised += 1;
    else if (executed.outcome === "payment-failed") report.failed += 1;
    else report.uncertain += 1;
  }
  return report;
}

export type ChargeSubject = { subscriptionId: string; planId: string; status: SubscriptionStatus; paymentFailedAt: Date | null; gracePeriodEndsAt: Date | null };
export type ChargeToExecute = Extract<DueChargeDecision, { action: "charge" }>;
export type ExecutedCharge = {
  /** The database refused the claim (nothing was sent). */
  refusedReason?: string;
  /** A step failed that makes continuing unsafe; the attempt stays open and nothing is re-sent. */
  aborted?: "could-not-mark-request" | "could-not-save-outcome";
  providerCalled: boolean;
  outcome?: OutcomeDecision["kind"];
};

/**
 * THE ONE PLACE a charge request is sent, for the schedule and for a customer who confirmed a resume alike: claim -> mark the request
 * as sent -> ONE provider.charge -> write the answer down -> apply the whole outcome in one transaction. No loop, no timer, no second
 * request: whatever happens after the claim leaves the attempt open for a person.
 */
export async function executeCharge(deps: { store: BillingStore; provider: PaymentProvider; now: () => Date; environment: "test" | "production"; runId: string }, subject: ChargeSubject, decision: ChargeToExecute, afterCustomerConfirmation: boolean): Promise<ExecutedCharge> {
  const { store, provider, now, environment, runId } = deps;
  const mode: AttemptMode = provider.dryRun ? "authorise-only" : "capture";

  // 1. the database claims the attempt (and re-validates every rule under the row lock)
  const claim = await store.claim({
    subscriptionId: subject.subscriptionId,
    runId,
    environment,
    cycleIndex: decision.cycleIndex,
    kind: decision.kind,
    amountAgorot: decision.amountAgorot,
    dueAt: decision.dueAt,
    periodStart: decision.periodStart,
    periodEnd: decision.periodEnd,
    mode,
    afterCustomerConfirmation,
  });
  if (!claim.attemptId) return { refusedReason: claim.refusedReason ?? "unknown", providerCalled: false };
  const attemptId = claim.attemptId;

  // 2. the request is about to be sent - recorded first; refused if it was already sent. If this fails NOTHING was sent.
  let sent;
  try {
    sent = await store.markRequestSent(attemptId);
  } catch {
    return { aborted: "could-not-mark-request", providerCalled: false };
  }

  // THE ONE REQUEST. No retry, no loop, no timer.
  let result: PaymentResult | null = null;
  let error: unknown = null;
  try {
    result = await provider.charge({
      customerId: sent.providerCustomerId,
      amountAgorot: decision.amountAgorot,
      description: `${PLAN_NAME[subject.planId] ?? subject.planId} - Naveh Shamir`,
      uniqueKey: sent.correlationRef,
      vatIncluded: true,
      sendDocumentByEmail: true,
    });
  } catch (caught) {
    error = caught;
  }

  // 3. the answer is written down at once; if that fails we still try to save the whole outcome below
  if (result) {
    try {
      await store.recordProviderAnswer({
        attemptId,
        providerPaymentId: result.paymentId,
        providerDocumentId: result.documentId,
        providerStatus: result.providerStatusText,
        providerValid: result.reportedValid,
        providerAmountAgorot: result.amountAgorot,
      });
    } catch {
      // keep going
    }
  }

  // 4. decide and apply, atomically
  const outcome = classifyProviderAnswer({ attemptMode: mode, attemptAmountAgorot: decision.amountAgorot, result, error });
  const outcomeDecision = decideChargeOutcome({
    subscription: { status: subject.status, paymentFailedAt: subject.paymentFailedAt, gracePeriodEndsAt: subject.gracePeriodEndsAt },
    cycle: { cycleIndex: decision.cycleIndex, dueAt: decision.dueAt, nextDueAt: decision.periodEnd, amountAgorot: decision.amountAgorot },
    attemptId,
    outcome,
    now: now(),
  });
  try {
    await store.applyOutcome(toApplyRequest({ attemptId, outcome, decision: outcomeDecision, result }));
  } catch {
    return { aborted: "could-not-save-outcome", providerCalled: true };
  }
  return { providerCalled: true, outcome: outcomeDecision.kind };
}

/** The database request that records an outcome decision (also used when a person confirms a reconciled payment). */
export function toApplyRequest(input: { attemptId: string; outcome: ChargeOutcome; decision: OutcomeDecision; result: PaymentResult | null }): ApplyOutcomeRequest {
  const { attemptId, outcome, decision, result } = input;
  const paid = outcome.kind === "succeeded" || outcome.kind === "authorised";
  return {
    attemptId,
    outcome: outcome.kind === "succeeded" ? "succeeded" : outcome.kind === "authorised" ? "authorised" : outcome.kind === "rejected" ? "rejected" : "uncertain",
    providerPaymentId: paid ? outcome.providerPaymentId : (result?.paymentId ?? null),
    providerDocumentId: paid ? outcome.providerDocumentId : (result?.documentId ?? null),
    providerDocumentNumber: null,
    providerStatus: result?.providerStatusText ?? null,
    error: outcome.kind === "rejected" ? outcome.reason : outcome.kind === "uncertain" ? outcome.detail : null,
    patch: decision.patch,
    transaction: decision.transaction,
    businessEvent: decision.businessEvent,
    activatePlan: decision.activatePlan,
    attention: decision.attention,
  };
}

async function raiseAttention(store: BillingStore, candidate: ChargeCandidate, reason: string, ourHold: boolean, detail: string | undefined): Promise<void> {
  const cycle = `cycle-${candidate.paidCycles}`;
  await store.recordAttentionEvent({
    providerEventId: `${ourHold ? "price-hold" : `skip-${reason}`}:${candidate.subscriptionId}:${cycle}`,
    eventType: ourHold ? "price-not-defined" : `charge-skipped-${reason}`,
    registrationId: candidate.registrationId,
    subscriptionId: candidate.subscriptionId,
    message: ourHold
      ? "The price after the launch year is not defined: nothing was charged and the business stays live (our hold, not a failure of the customer)."
      : `A due charge was not attempted: ${reason}${detail ? ` (${detail})` : ""}.`,
    summary: { cycle, reason, ...(detail ? { detail } : {}), ourHold },
  });
}

/** Marks claims whose run died as uncertain (never free) and escalates the uncertain ones that stayed unresolved. Reads and bookkeeping only. */
export async function sweepAndEscalate(store: BillingStore, leaseMinutes = 30): Promise<{ staleClaims: number; escalated: number }> {
  const staleClaims = await store.sweepStaleClaims(leaseMinutes);
  const escalated = await store.escalateUncertainAttempts();
  return { staleClaims, escalated };
}
