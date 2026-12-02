import type { SubscriptionStatus } from "@/types/subscription";
import type { BillingInterval } from "@/domain/billing/billing-schedule";
import type { SubscriptionPatch } from "@/domain/billing/decide-charge-outcome";

/**
 * What the customer-facing flows (replace the card, confirm a resume, cancel) and the notice outbox need from the database. A second
 * interface next to BillingStore on purpose: the charge runner knows nothing of it. The production implementation calls the SQL
 * functions of 20261028000000_billing_customer_flows.sql; the isolated tests call the same functions over a direct connection.
 * No method here charges anything.
 */

/** One owner's SUMIT subscription with everything the page and the actions need. */
export type ResumeContext = {
  subscriptionId: string;
  registrationId: string;
  businessName: string | null;
  registrationStatus: string;
  status: SubscriptionStatus;
  planId: string;
  billingInterval: BillingInterval | null;
  trialEndsAt: Date | null;
  currentPeriodEndsAt: Date | null;
  paidCycles: number;
  cancelAtPeriodEnd: boolean;
  paymentFailedAt: Date | null;
  lastPaymentFailedAt: Date | null;
  gracePeriodEndsAt: Date | null;
  priceAmountIls: number | null;
  priceVersion: string | null;
  isLaunchPrice: boolean | null;
  launchPriceEndsAt: Date | null;
  providerCustomerId: string | null;
  cardMask: string | null;
  cardUpdatedAt: Date | null;
  pilotAllowed: boolean;
  hasOpenAttempt: boolean;
  confirmation: { confirmedAt: Date; amountAgorot: number; expiresAt: Date } | null;
};

export type ReplaceCardRequest = { registrationId: string; ownerId: string; customerId: string; paymentMethodId: string | null; cardMask: string | null };

export type ConfirmationResult = { confirmationId: string | null; confirmedAt: Date | null; expiresAt: Date | null; refusedReason: string | null };

export type CancelRequest = { registrationId: string; ownerId: string; expectedStatus: SubscriptionStatus; patch: CancelPatch };
export type CancelPatch = { status: "canceled"; cancel_at_period_end: true; canceled_at: string; current_period_ends_at: string | null; next_billing_at: null };
export type CancelResult = { canceled: boolean; refusedReason: string | null; openAttemptRemains: boolean };

export type { NoticeKind } from "@/domain/billing/notices";
import type { NoticeKind } from "@/domain/billing/notices";
export type NoticeResult = "sent" | "failed" | "uncertain" | "skipped";
export type NoticeResolution = "sent" | "resend" | "abandon";

export type PendingNotice = {
  id: string;
  kind: NoticeKind;
  subscriptionId: string;
  registrationId: string;
  ownerId: string;
  businessName: string | null;
  payload: Record<string, unknown>;
  attempts: number;
  /** Raised by a person who knowingly accepts a second copy: part of the provider idempotency key. */
  requestEpoch: number;
};

export interface CustomerBillingStore {
  getResumeContext(registrationId: string, ownerId: string): Promise<ResumeContext | null>;
  /** Records that the customer replaced the card (the provider call happened before). Returns the database's own timestamp. */
  replaceCard(request: ReplaceCardRequest): Promise<Date>;
  /** Stores the customer's explicit confirmation of an amount (single use, 24 hours) - or says why it cannot be stored. */
  recordConfirmation(registrationId: string, ownerId: string, amountAgorot: number): Promise<ConfirmationResult>;
  cancelSubscription(request: CancelRequest): Promise<CancelResult>;
}

export interface NoticeStore {
  /** Queues the "grace period ended" notices that are due (idempotent). Returns how many were queued. */
  enqueueDueNotices(): Promise<number>;
  claimPendingNotices(limit: number): Promise<PendingNotice[]>;
  finishNotice(id: string, result: NoticeResult, error: string | null): Promise<void>;
  /** A PERSON resolves a notice that stopped (uncertain / failed): they verified it was sent, accept a second copy, or give it up. Needs who and a note. */
  resolveNotice(request: { id: string; action: NoticeResolution; resolvedBy: string; note: string }): Promise<void>;
}

export type { SubscriptionPatch };
