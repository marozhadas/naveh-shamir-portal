import type { SubscriptionStatus } from "@/types/subscription";
import { TRIAL_NOTICE_KINDS } from "@/domain/billing/trial-notices";
import type { CancelRequest, ConfirmationResult, CancelResult, NoticeKind, PendingNotice, ReplaceCardRequest, ResumeContext } from "./customer-store";

/**
 * Translation between the customer store's types and the SQL functions of 20261028000000_billing_customer_flows.sql. Pure, shared by
 * the production store (PostgREST rpc) and the isolated tests (a direct connection), so both talk to the database the same way.
 */

type Row = Record<string, unknown>;

const toDate = (value: unknown): Date => (value instanceof Date ? new Date(value.getTime()) : new Date(String(value)));
const date = (value: unknown): Date | null => (value === null || value === undefined ? null : toDate(value));
const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const num = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

export function mapResumeContext(row: Row): ResumeContext {
  const confirmedAt = date(row.confirmation_confirmed_at);
  const expiresAt = date(row.confirmation_expires_at);
  const amount = num(row.confirmation_amount_agorot);
  return {
    subscriptionId: String(row.subscription_id),
    registrationId: String(row.business_registration_id),
    businessName: text(row.business_name),
    registrationStatus: String(row.registration_status),
    status: String(row.status) as SubscriptionStatus,
    planId: String(row.plan_id),
    billingInterval: row.billing_interval === "monthly" || row.billing_interval === "yearly" ? row.billing_interval : null,
    trialEndsAt: date(row.trial_ends_at),
    currentPeriodEndsAt: date(row.current_period_ends_at),
    paidCycles: Number(row.paid_cycles),
    cancelAtPeriodEnd: row.cancel_at_period_end === true,
    paymentFailedAt: date(row.payment_failed_at),
    lastPaymentFailedAt: date(row.last_payment_failed_at),
    gracePeriodEndsAt: date(row.grace_period_ends_at),
    priceAmountIls: num(row.price_amount_ils),
    priceVersion: text(row.price_version),
    isLaunchPrice: row.is_launch_price === null || row.is_launch_price === undefined ? null : row.is_launch_price === true,
    launchPriceEndsAt: date(row.launch_price_ends_at),
    providerCustomerId: text(row.provider_customer_id),
    cardMask: text(row.card_mask),
    cardUpdatedAt: date(row.card_updated_at),
    pilotAllowed: row.pilot_allowed === true,
    hasOpenAttempt: row.has_open_attempt === true,
    confirmation: confirmedAt && expiresAt && amount !== null ? { confirmedAt, amountAgorot: amount, expiresAt } : null,
  };
}

export function mapConfirmationResult(row: Row | undefined): ConfirmationResult {
  if (!row) return { confirmationId: null, confirmedAt: null, expiresAt: null, refusedReason: "no-answer" };
  return { confirmationId: text(row.confirmation_id), confirmedAt: date(row.confirmed_at), expiresAt: date(row.expires_at), refusedReason: text(row.refused_reason) };
}

export function mapCancelResult(row: Row | undefined): CancelResult {
  if (!row) return { canceled: false, refusedReason: "no-answer", openAttemptRemains: false };
  return { canceled: row.canceled === true, refusedReason: text(row.refused_reason), openAttemptRemains: row.open_attempt_remains === true };
}

// Every kind the database can hand out. The trial kinds MUST be here: a missing one makes the claim fail AFTER the database has already marked the notice 'sending', and it then waits there for nothing.
const NOTICE_KINDS: NoticeKind[] = ["charge_failed", "grace_ended", "subscription_canceled", ...TRIAL_NOTICE_KINDS];

export function mapPendingNotice(row: Row): PendingNotice {
  const kind = NOTICE_KINDS.find((candidate) => candidate === row.kind);
  if (!kind) throw new Error("the database returned an unknown notice kind");
  const payload = typeof row.payload === "string" ? (JSON.parse(row.payload) as unknown) : row.payload;
  return {
    id: String(row.id),
    kind,
    subscriptionId: String(row.subscription_id),
    registrationId: String(row.business_registration_id),
    ownerId: String(row.owner_id),
    businessName: text(row.business_name),
    payload: payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {},
    attempts: Number(row.attempts),
    requestEpoch: Number(row.request_epoch ?? 0),
  };
}

export const replaceCardArgs = (r: ReplaceCardRequest): Record<string, unknown> => ({
  p_registration_id: r.registrationId,
  p_owner_id: r.ownerId,
  p_customer_id: r.customerId,
  p_payment_method_id: r.paymentMethodId,
  p_card_mask: r.cardMask,
});

export const cancelArgs = (r: CancelRequest): Record<string, unknown> => ({
  p_registration_id: r.registrationId,
  p_owner_id: r.ownerId,
  p_expected_status: r.expectedStatus,
  p_patch: r.patch,
});

export const CUSTOMER_FUNCTIONS = {
  resumeContext: "get_resume_context",
  replaceCard: "replace_payment_method",
  recordConfirmation: "record_customer_confirmation",
  cancel: "cancel_sumit_subscription",
  enqueueDueNotices: "enqueue_due_notices",
  claimPendingNotices: "claim_pending_notices",
  finishNotice: "finish_notice",
  resolveNotice: "resolve_notice",
} as const;
