import { decideChargeOutcome } from "@/domain/billing/decide-charge-outcome";
import type { PaymentProvider } from "@/domain/payments/payment-provider";
import type { AttemptDetail, BillingStore } from "./billing-store";
import { toApplyRequest } from "./charge-runner";
import { reconcileOneAttempt } from "./reconcile";

/**
 * What a PERSON can do with an unresolved (uncertain) charge. Nothing here charges: the three actions read the provider, record a payment
 * that is proven, or release an attempt after the person confirmed that nothing was charged. Every resolution is documented (who, why)
 * and a payment is recorded only with proof; the database enforces both again.
 */

export type ActionResult = { ok: true; message: string } | { ok: false; message: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail = (message: string): ActionResult => ({ ok: false, message });

async function loadUncertain(store: BillingStore, attemptId: string): Promise<{ ok: false; result: ActionResult } | { ok: true; attempt: AttemptDetail }> {
  if (!UUID.test(attemptId)) return { ok: false, result: fail("מזהה הניסיון אינו תקין.") };
  const attempt = await store.getAttempt(attemptId);
  if (!attempt) return { ok: false, result: fail("הניסיון לא נמצא.") };
  if (attempt.status !== "uncertain" || attempt.mode !== "capture") return { ok: false, result: fail("אפשר לטפל רק בניסיון חיוב לא ודאי.") };
  return { ok: true, attempt };
}

/** Reads the provider (read-only) and records what was found on the attempt. It changes no status. */
export async function reconcileAttemptNow(deps: { store: BillingStore; provider: PaymentProvider; now: () => Date; attemptId: string }): Promise<ActionResult> {
  const loaded = await loadUncertain(deps.store, deps.attemptId);
  if (!loaded.ok) return loaded.result;
  const record = await reconcileOneAttempt({ ...loaded.attempt, status: "uncertain" }, deps.provider, deps.now());
  await deps.store.recordReconciliation(record);
  const messages: Record<typeof record.result, string> = {
    "payment-found": "נמצא תשלום תואם אצל הספק. אפשר לרשום אותו (הוא לא נרשם עדיין).",
    ambiguous: "נמצאו כמה תשלומים תואמים. יש לבדוק ב-SUMIT ולרשום ידנית עם מזהה התשלום.",
    "payment-not-found": "לא נמצא תשלום תואם. זו אינה הוכחה שלא חויב: יש לוודא ב-SUMIT לפני שחרור.",
    inconclusive: "ההתאמה לא הייתה חד-משמעית (הספק לא ענה או שהרשימה אינה שלמה).",
  };
  return { ok: true, message: messages[record.result] };
}

/** Records the payment of an uncertain attempt as PAID - with proof (a reconciliation that found it, or the person's own check in SUMIT) and a documented resolver. */
export async function confirmPaymentRecorded(deps: { store: BillingStore; now: () => Date; attemptId: string; adminId: string; note: string; manualEvidence: boolean; manualPaymentId: string | null }): Promise<ActionResult> {
  if (!UUID.test(deps.adminId)) return fail("זהות המנהל אינה תקינה.");
  const note = deps.note.trim();
  if (note.length < 10) return fail("יש לכתוב הערה של לפחות 10 תווים.");
  const loaded = await loadUncertain(deps.store, deps.attemptId);
  if (!loaded.ok) return loaded.result;
  const attempt = loaded.attempt;

  const foundByReconciliation = attempt.reconciliationResult === "payment-found" && attempt.reconciliationPaymentId;
  const paymentId = foundByReconciliation ? attempt.reconciliationPaymentId : deps.manualEvidence ? (deps.manualPaymentId?.trim() || null) : null;
  if (!paymentId) return fail("אי אפשר לרשום תשלום בלי הוכחה: הריצו התאמה שמוצאת את התשלום, או אשרו שבדקתם ב-SUMIT וציינו את מזהה התשלום.");
  const manual = !foundByReconciliation;
  if (manual && (note.length < 30 || !note.includes(paymentId))) return fail("באישור ידני יש לכתוב הערה של לפחות 30 תווים שמציינת את מזהה התשלום.");

  const outcome = { kind: "succeeded", providerPaymentId: paymentId, providerDocumentId: attempt.providerDocumentId } as const;
  const decision = decideChargeOutcome({
    subscription: { status: attempt.subscriptionStatus, paymentFailedAt: attempt.subscriptionPaymentFailedAt, gracePeriodEndsAt: attempt.subscriptionGracePeriodEndsAt },
    cycle: { cycleIndex: attempt.cycleIndex, dueAt: attempt.dueAt, nextDueAt: attempt.periodEnd, amountAgorot: attempt.amountAgorot },
    attemptId: attempt.attemptId,
    outcome,
    now: deps.now(),
  });
  try {
    await deps.store.applyOutcome({ ...toApplyRequest({ attemptId: attempt.attemptId, outcome, decision, result: null }), resolvedBy: deps.adminId, resolutionNote: note, manualEvidence: manual });
  } catch (error) {
    return fail(`הרישום נכשל ולא נשמר דבר: ${error instanceof Error ? error.message : "שגיאה"}`);
  }
  const ended = decision.kind === "payment-succeeded" && decision.attention === "charged-after-cancel";
  return { ok: true, message: ended ? "התשלום נרשם. המנוי כבר הסתיים, ולכן לא חודש: יש לבדוק ידנית." : "התשלום נרשם והמנוי עודכן." };
}

/** The person confirms (after checking SUMIT) that nothing was charged. This is the ONLY way an open attempt is released, and it is not a retry: a later run may charge again. */
export async function abandonAttemptNothingCharged(deps: { store: BillingStore; attemptId: string; adminId: string; note: string }): Promise<ActionResult> {
  if (!UUID.test(deps.adminId)) return fail("זהות המנהל אינה תקינה.");
  const note = deps.note.trim();
  if (note.length < 10) return fail("יש לכתוב הערה של לפחות 10 תווים.");
  if (!UUID.test(deps.attemptId)) return fail("מזהה הניסיון אינו תקין.");
  const attempt = await deps.store.getAttempt(deps.attemptId);
  if (!attempt) return fail("הניסיון לא נמצא.");
  if (attempt.status !== "uncertain" && attempt.status !== "claimed") return fail("אפשר לשחרר רק ניסיון פתוח.");
  try {
    await deps.store.abandonAttempt({ attemptId: deps.attemptId, resolvedBy: deps.adminId, note });
  } catch (error) {
    return fail(`השחרור נכשל: ${error instanceof Error ? error.message : "שגיאה"}`);
  }
  return { ok: true, message: "הניסיון שוחרר: נרשם שלא חויב. הריצה הבאה עשויה לחייב שוב." };
}
