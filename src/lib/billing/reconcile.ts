import type { PaymentProvider, PaymentResult } from "@/domain/payments/payment-provider";
import type { BillingStore, OpenAttempt, ReconciliationRecord } from "./billing-store";

/**
 * Reconciliation of UNCERTAIN attempts - read-only towards the provider (getPayment / listPayments), never a charge.
 *
 * It gathers EVIDENCE and records what it found on the attempt; it changes no status. Recording a payment as paid, or releasing the
 * attempt for a new one, is a person's decision after looking at SUMIT (the evidence rules say a read-back is never "succeeded", and
 * an absence in a list is never proof that nothing was charged).
 *   - an attempt whose provider payment id was recorded (the provider answered before the crash): that payment is READ BACK by id;
 *   - otherwise the customer's payments in the window around the request are listed, and matched on customer, amount and time.
 * Results: "payment-found" (exactly one matching valid payment), "ambiguous" (several), "payment-not-found" (a COMPLETE list without one:
 * still not proof), "inconclusive" (the provider could not tell us, or the list may be incomplete).
 */

const WINDOW_BEFORE_MS = 10 * 60_000;

export type ReconcileReport = { examined: number; found: number; notFound: number; ambiguous: number; inconclusive: number };

export function matchPayments(attempt: Pick<OpenAttempt, "providerCustomerId" | "amountAgorot" | "requestSentAt" | "claimedAt">, payments: PaymentResult[]): PaymentResult[] {
  const since = (attempt.requestSentAt ?? attempt.claimedAt).getTime() - WINDOW_BEFORE_MS;
  return payments.filter(
    (payment) =>
      payment.customerId === attempt.providerCustomerId &&
      payment.amountAgorot === attempt.amountAgorot &&
      payment.reportedValid &&
      (payment.occurredAt === null || new Date(payment.occurredAt).getTime() >= since),
  );
}

export async function reconcileOneAttempt(attempt: OpenAttempt, provider: PaymentProvider, now: Date): Promise<ReconciliationRecord> {
  try {
    if (attempt.providerPaymentId) {
      const payment = await provider.getPayment(attempt.providerPaymentId);
      const agrees = payment.customerId === attempt.providerCustomerId && payment.amountAgorot === attempt.amountAgorot && payment.reportedValid;
      return {
        attemptId: attempt.attemptId,
        result: agrees ? "payment-found" : "inconclusive",
        paymentId: payment.paymentId,
        note: agrees ? "the payment the provider answered with was read back and agrees (customer, amount, valid)" : "the payment the provider answered with was read back but does NOT agree (customer, amount or validity)",
      };
    }
    // The request is marked BEFORE it is sent. An attempt whose request was never marked was never sent by the runner (there is nothing to look for).
    if (!attempt.requestSentAt) {
      return { attemptId: attempt.attemptId, result: "payment-not-found", paymentId: null, note: "the request of this attempt was never marked as sent, so the runner never sent it - still verify in SUMIT before releasing" };
    }
    if (!attempt.providerCustomerId) return { attemptId: attempt.attemptId, result: "inconclusive", paymentId: null, note: "no provider customer id was recorded for this attempt" };
    const start = new Date((attempt.requestSentAt ?? attempt.claimedAt).getTime() - WINDOW_BEFORE_MS);
    const listed = await provider.listPayments({ customerId: attempt.providerCustomerId, from: start, to: now });
    const matches = matchPayments(attempt, listed.payments);
    if (matches.length === 1) return { attemptId: attempt.attemptId, result: "payment-found", paymentId: matches[0].paymentId, note: "exactly one valid payment of this customer for this amount, after the request" };
    if (matches.length > 1) return { attemptId: attempt.attemptId, result: "ambiguous", paymentId: null, note: `${matches.length} valid payments of this customer for this amount after the request` };
    if (!listed.complete) return { attemptId: attempt.attemptId, result: "inconclusive", paymentId: null, note: "the list may be incomplete: no payment was found, which proves nothing" };
    return {
      attemptId: attempt.attemptId,
      result: "payment-not-found",
      paymentId: null,
      note: "no matching payment in a complete list - NOT proof that nothing was charged",
    };
  } catch {
    return { attemptId: attempt.attemptId, result: "inconclusive", paymentId: null, note: "the provider could not be read" };
  }
}

export async function reconcileOpenAttempts(deps: { store: BillingStore; provider: PaymentProvider; now: () => Date }): Promise<ReconcileReport> {
  const report: ReconcileReport = { examined: 0, found: 0, notFound: 0, ambiguous: 0, inconclusive: 0 };
  const attempts = (await deps.store.listOpenAttempts()).filter((attempt) => attempt.status === "uncertain" && attempt.mode === "capture");
  for (const attempt of attempts) {
    report.examined += 1;
    const record = await reconcileOneAttempt(attempt, deps.provider, deps.now());
    await deps.store.recordReconciliation(record);
    if (record.result === "payment-found") report.found += 1;
    else if (record.result === "payment-not-found") report.notFound += 1;
    else if (record.result === "ambiguous") report.ambiguous += 1;
    else report.inconclusive += 1;
  }
  return report;
}
