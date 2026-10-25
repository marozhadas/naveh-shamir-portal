import type { SubscriptionStatus } from "@/types/subscription";
import type { AttemptMode } from "@/domain/billing/classify-provider-result";
import type { AttentionReason, BusinessEventType, SubscriptionPatch, OutcomeTransaction } from "@/domain/billing/decide-charge-outcome";
import type { BillingInterval } from "@/domain/billing/billing-schedule";

/**
 * Everything the charge runner and the reconciliation need from the database, as ONE interface. The production implementation calls
 * the SQL functions of the 2C-2 / 2C-3 migrations (supabase-billing-store.ts); the isolated tests use the same functions through a
 * direct Postgres connection. No method here charges anything: only the runner talks to the payment provider.
 */

export type BillingSettings = {
  automaticBillingEnabled: boolean;
  pilotOnly: boolean;
  customerFailureNoticesReady: boolean;
  maxChargesPerRun: number;
  maxAmountAgorot: number;
};

/** A subscription that MAY be due (the runner's pure logic decides). */
export type ChargeCandidate = {
  subscriptionId: string;
  registrationId: string;
  status: SubscriptionStatus;
  planId: string;
  billingInterval: BillingInterval | null;
  trialEndsAt: Date | null;
  paidCycles: number;
  cancelAtPeriodEnd: boolean;
  paymentFailedAt: Date | null;
  priceAmountIls: number | null;
  priceVersion: string | null;
  isLaunchPrice: boolean | null;
  launchPriceEndsAt: Date | null;
  providerCustomerId: string | null;
  pilotAllowed: boolean;
};

export type ClaimRequest = {
  subscriptionId: string;
  runId: string;
  environment: "test" | "production";
  cycleIndex: number;
  kind: "charge" | "renewal";
  amountAgorot: number;
  dueAt: Date;
  periodStart: Date;
  periodEnd: Date;
  mode: AttemptMode;
  afterCustomerConfirmation: boolean;
};

export type ClaimResult = { attemptId: string | null; refusedReason: string | null };

/** What to send, returned the instant the attempt is marked as about to be sent. */
export type SentAttempt = { providerCustomerId: string; correlationRef: string; requestSentAt: Date };

export type ProviderAnswerRecord = { attemptId: string; providerPaymentId: string; providerDocumentId: string | null; providerStatus: string | null; providerValid: boolean; providerAmountAgorot: number };

export type ApplyOutcomeRequest = {
  attemptId: string;
  outcome: "succeeded" | "rejected" | "uncertain" | "authorised";
  providerPaymentId: string | null;
  providerDocumentId: string | null;
  providerDocumentNumber: string | null;
  providerStatus: string | null;
  error: string | null;
  patch: SubscriptionPatch | Record<string, never>;
  transaction: OutcomeTransaction | null;
  businessEvent: BusinessEventType | null;
  activatePlan: boolean;
  attention: AttentionReason | null;
  /** Only when a PERSON resolves an uncertain attempt as paid: who, why, and whether the proof is their own check in SUMIT. */
  resolvedBy?: string | null;
  resolutionNote?: string | null;
  manualEvidence?: boolean;
};

export type AttentionEventRequest = { providerEventId: string; eventType: string; registrationId: string; subscriptionId: string; message: string; summary: Record<string, unknown> };

export type AttemptStatus = "claimed" | "succeeded" | "failed" | "uncertain" | "abandoned" | "authorised";

/** An attempt and the evidence we hold about it. */
export type AttemptRecord = {
  attemptId: string;
  subscriptionId: string;
  registrationId: string;
  status: AttemptStatus;
  mode: AttemptMode;
  kind: "charge" | "renewal";
  cycleIndex: number;
  dueAt: Date;
  periodStart: Date;
  periodEnd: Date;
  amountAgorot: number;
  claimedAt: Date;
  requestSentAt: Date | null;
  answeredAt: Date | null;
  providerCustomerId: string | null;
  providerPaymentId: string | null;
  providerValid: boolean | null;
  providerAmountAgorot: number | null;
  correlationRef: string | null;
  providerDocumentId: string | null;
  escalatedAt: Date | null;
  reconciledAt: Date | null;
  reconciliationResult: string | null;
  reconciliationPaymentId: string | null;
  reconciliationNote: string | null;
  resolvedBy: string | null;
  resolutionNote: string | null;
  resolutionEvidence: string | null;
};

/** An attempt that needs a person. */
export type OpenAttempt = AttemptRecord & { status: "claimed" | "uncertain" };

/** One attempt with the state of its subscription - what a person needs to resolve it. */
export type AttemptDetail = AttemptRecord & {
  businessName: string | null;
  subscriptionStatus: SubscriptionStatus;
  subscriptionPaymentFailedAt: Date | null;
  subscriptionGracePeriodEndsAt: Date | null;
};

export type ReconciliationRecord = { attemptId: string; result: "payment-found" | "payment-not-found" | "ambiguous" | "inconclusive"; paymentId: string | null; note: string };

export interface BillingStore {
  getSettings(): Promise<BillingSettings>;
  listCandidates(limit: number): Promise<ChargeCandidate[]>;
  claim(request: ClaimRequest): Promise<ClaimResult>;
  /** Once per attempt, immediately before the request. Throws when the attempt's request was already sent. */
  markRequestSent(attemptId: string): Promise<SentAttempt>;
  /** Right after the provider answered, before anything is decided or applied. */
  recordProviderAnswer(record: ProviderAnswerRecord): Promise<void>;
  /** The whole outcome in ONE transaction. */
  applyOutcome(request: ApplyOutcomeRequest): Promise<void>;
  /** An idempotent item for the admin's "needs attention" list. */
  recordAttentionEvent(request: AttentionEventRequest): Promise<void>;
  /** claimed -> uncertain for claims older than the lease; returns how many. */
  sweepStaleClaims(leaseMinutes: number): Promise<number>;
  escalateUncertainAttempts(): Promise<number>;
  listOpenAttempts(): Promise<OpenAttempt[]>;
  getAttempt(attemptId: string): Promise<AttemptDetail | null>;
  recordReconciliation(record: ReconciliationRecord): Promise<void>;
  /** A person confirms (after checking SUMIT) that nothing was charged: the only way to release an open attempt. Needs who and a note. */
  abandonAttempt(request: { attemptId: string; resolvedBy: string; note: string }): Promise<void>;
}
