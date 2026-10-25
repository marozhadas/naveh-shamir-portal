import type { ApplyOutcomeRequest, AttentionEventRequest, BillingSettings, ChargeCandidate, ClaimRequest, ClaimResult, OpenAttempt, ProviderAnswerRecord, ReconciliationRecord, SentAttempt } from "./billing-store";

/**
 * The translation between the billing store's types and the SQL functions of the 2C-2 / 2C-3 migrations (named arguments, snake_case
 * rows). Pure, shared by the production store (PostgREST rpc) and the isolated tests (a direct Postgres connection), so both talk to
 * the database in exactly the same way.
 */

type Row = Record<string, unknown>;

/** A timestamp from either driver: a Date (a direct connection) keeps its milliseconds as they are; an ISO string (PostgREST) is parsed. */
const toDate = (value: unknown): Date => (value instanceof Date ? new Date(value.getTime()) : new Date(String(value)));
const date = (value: unknown): Date | null => (value === null || value === undefined ? null : toDate(value));
const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const num = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
const iso = (value: Date): string => value.toISOString();

export function mapSettings(row: Row): BillingSettings {
  return {
    automaticBillingEnabled: row.automatic_billing_enabled === true,
    pilotOnly: row.pilot_only !== false,
    customerFailureNoticesReady: row.customer_failure_notices_ready === true,
    maxChargesPerRun: Number(row.max_charges_per_run),
    maxAmountAgorot: Number(row.max_amount_agorot),
  };
}

/** What the store reports when the settings row is missing: everything off. */
export const SETTINGS_OFF: BillingSettings = { automaticBillingEnabled: false, pilotOnly: true, customerFailureNoticesReady: false, maxChargesPerRun: 1, maxAmountAgorot: 100 };

export function mapCandidate(row: Row): ChargeCandidate {
  return {
    subscriptionId: String(row.subscription_id),
    registrationId: String(row.business_registration_id),
    status: String(row.status) as ChargeCandidate["status"],
    planId: String(row.plan_id),
    billingInterval: row.billing_interval === "monthly" || row.billing_interval === "yearly" ? row.billing_interval : null,
    trialEndsAt: date(row.trial_ends_at),
    paidCycles: Number(row.paid_cycles),
    cancelAtPeriodEnd: row.cancel_at_period_end === true,
    paymentFailedAt: date(row.payment_failed_at),
    priceAmountIls: num(row.price_amount_ils),
    priceVersion: text(row.price_version),
    isLaunchPrice: row.is_launch_price === null || row.is_launch_price === undefined ? null : row.is_launch_price === true,
    launchPriceEndsAt: date(row.launch_price_ends_at),
    providerCustomerId: text(row.provider_customer_id),
    pilotAllowed: row.pilot_allowed === true,
  };
}

export function mapClaimResult(row: Row | undefined): ClaimResult {
  if (!row) return { attemptId: null, refusedReason: "no-answer" };
  return { attemptId: text(row.attempt_id), refusedReason: text(row.refused_reason) };
}

export function mapSentAttempt(row: Row | undefined): SentAttempt {
  if (!row || !row.out_customer_id || !row.out_correlation_ref || !row.out_request_sent_at) throw new Error("the database did not confirm the request");
  return { providerCustomerId: String(row.out_customer_id), correlationRef: String(row.out_correlation_ref), requestSentAt: toDate(row.out_request_sent_at) };
}

export function mapOpenAttempt(row: Row): OpenAttempt {
  return {
    attemptId: String(row.id),
    subscriptionId: String(row.subscription_id),
    registrationId: String(row.business_registration_id),
    status: row.status === "claimed" ? "claimed" : "uncertain",
    mode: row.mode === "authorise-only" ? "authorise-only" : "capture",
    amountAgorot: Number(row.amount_agorot),
    claimedAt: toDate(row.claimed_at),
    requestSentAt: date(row.request_sent_at),
    answeredAt: date(row.answered_at),
    providerCustomerId: text(row.provider_customer_id),
    providerPaymentId: text(row.provider_payment_id),
    providerValid: row.provider_valid === null || row.provider_valid === undefined ? null : row.provider_valid === true,
    providerAmountAgorot: num(row.provider_amount_agorot),
    correlationRef: text(row.correlation_ref),
    escalatedAt: date(row.escalated_at),
    reconciledAt: date(row.reconciled_at),
    reconciliationResult: text(row.reconciliation_result),
  };
}

// --- named arguments of the SQL functions ----------------------------------------------------------------------------------------

export const claimArgs = (r: ClaimRequest): Record<string, unknown> => ({
  p_subscription_id: r.subscriptionId,
  p_run_id: r.runId,
  p_environment: r.environment,
  p_cycle_index: r.cycleIndex,
  p_kind: r.kind,
  p_amount_agorot: r.amountAgorot,
  p_due_at: iso(r.dueAt),
  p_period_start: iso(r.periodStart),
  p_period_end: iso(r.periodEnd),
  p_mode: r.mode,
  p_after_customer_confirmation: r.afterCustomerConfirmation,
});

export const providerAnswerArgs = (r: ProviderAnswerRecord): Record<string, unknown> => ({
  p_attempt_id: r.attemptId,
  p_provider_payment_id: r.providerPaymentId,
  p_provider_document_id: r.providerDocumentId,
  p_provider_status: r.providerStatus,
  p_provider_valid: r.providerValid,
  p_provider_amount_agorot: r.providerAmountAgorot,
});

export const applyOutcomeArgs = (r: ApplyOutcomeRequest): Record<string, unknown> => ({
  p_attempt_id: r.attemptId,
  p_outcome: r.outcome,
  p_provider_payment_id: r.providerPaymentId,
  p_provider_document_id: r.providerDocumentId,
  p_provider_document_number: r.providerDocumentNumber,
  p_provider_status: r.providerStatus,
  p_error: r.error,
  p_patch: r.patch,
  p_transaction: r.transaction,
  p_business_event: r.businessEvent,
  p_activate_plan: r.activatePlan,
  p_attention: r.attention,
});

export const attentionEventArgs = (r: AttentionEventRequest): Record<string, unknown> => ({
  p_provider_event_id: r.providerEventId,
  p_event_type: r.eventType,
  p_registration_id: r.registrationId,
  p_subscription_id: r.subscriptionId,
  p_message: r.message,
  p_summary: r.summary,
});

export const reconciliationArgs = (r: ReconciliationRecord): Record<string, unknown> => ({
  p_attempt_id: r.attemptId,
  p_result: r.result,
  p_payment_id: r.paymentId,
  p_note: r.note,
});

/** The SQL function each store method calls - one place, so the two stores cannot drift apart. */
export const FUNCTIONS = {
  claim: "claim_charge_attempt",
  markRequestSent: "mark_request_sent",
  recordProviderAnswer: "record_provider_answer",
  applyOutcome: "apply_charge_outcome",
  listCandidates: "list_charge_candidates",
  recordAttentionEvent: "record_attention_event",
  sweepStaleClaims: "sweep_stale_claims",
  escalateUncertainAttempts: "escalate_uncertain_attempts",
  listOpenAttempts: "list_open_attempts",
  recordReconciliation: "record_reconciliation",
} as const;
