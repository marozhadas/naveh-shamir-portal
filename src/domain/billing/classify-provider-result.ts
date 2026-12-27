import { PaymentProviderError, type PaymentResult } from "@/domain/payments/payment-provider";
import type { ChargeOutcome } from "./decide-charge-outcome";

/**
 * What a provider's answer to ONE charge request means for the attempt. Pure.
 *
 * The attempt was opened as a real charge ("capture") or as a dry run ("authorise-only"); the answer is judged against THAT, never
 * against the current configuration:
 *   - only a provider result that says "succeeded" (a proven capture, exact VAT-included amount) is a paid charge - and only for a
 *     capture attempt; an authorise-only attempt can only ever be "authorised";
 *   - a provider business error (kind "rejected") is a failed-unverified charge;
 *   - EVERYTHING else is uncertain: a thrown network / provider / unreadable-reply error, an "unconfirmed" result, a result whose mode
 *     or amount disagrees with the attempt. Uncertain means: reconcile, never retry.
 */
export type AttemptMode = "capture" | "authorise-only";

export function classifyProviderAnswer(input: { attemptMode: AttemptMode; attemptAmountAgorot: number; result: PaymentResult | null; error: unknown }): ChargeOutcome {
  const { attemptMode, attemptAmountAgorot, result, error } = input;

  if (!result) {
    if (error instanceof PaymentProviderError && error.kind === "rejected") return { kind: "rejected", reason: error.detail ?? error.message };
    const kind = error instanceof PaymentProviderError ? error.kind : "unexpected-error";
    return { kind: "uncertain", detail: kind };
  }

  if (result.mode !== attemptMode) return { kind: "uncertain", detail: `mode-mismatch: asked ${attemptMode}, answered ${result.mode}` };
  if (result.amountAgorot !== attemptAmountAgorot) return { kind: "uncertain", detail: "amount-mismatch" };

  if (attemptMode === "authorise-only") {
    return result.status === "authorised" ? { kind: "authorised", providerPaymentId: result.paymentId, providerDocumentId: result.documentId } : { kind: "uncertain", detail: `unexpected-status: ${result.status}` };
  }
  if (result.status === "succeeded") return { kind: "succeeded", providerPaymentId: result.paymentId, providerDocumentId: result.documentId };
  return { kind: "uncertain", detail: `unconfirmed: ${result.unconfirmedReason ?? "unknown"}` };
}
