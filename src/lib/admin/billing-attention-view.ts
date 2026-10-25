import type { OpenAttempt } from "@/lib/billing/billing-store";

/** The view model of the admin's "charges that need a person" screen. Pure: labels, ages and flags only - never an id that is not needed, never a secret. */

export type AttemptRow = {
  attemptId: string;
  registrationId: string;
  businessName: string;
  cycleLabel: string;
  amountLabel: string;
  statusLabel: string;
  urgent: boolean;
  ageLabel: string;
  requestSentLabel: string;
  providerPaymentId: string | null;
  reconciliationLabel: string;
  reconciliationNote: string | null;
  canRecordPayment: boolean;
  canReconcile: boolean;
};

const RECONCILIATION_LABEL: Record<string, string> = {
  "payment-found": "נמצא תשלום תואם אצל הספק",
  ambiguous: "נמצאו כמה תשלומים תואמים",
  "payment-not-found": "לא נמצא תשלום (אינו הוכחה שלא חויב)",
  inconclusive: "ההתאמה לא הייתה חד-משמעית",
};

export function formatAgorot(agorot: number): string {
  return `${(agorot / 100).toLocaleString("he-IL", { minimumFractionDigits: agorot % 100 === 0 ? 0 : 2, maximumFractionDigits: 2 })} ₪`;
}

export function formatAge(since: Date, now: Date): string {
  const hours = Math.max(0, Math.floor((now.getTime() - since.getTime()) / 3_600_000));
  if (hours < 1) return "פחות משעה";
  if (hours < 48) return `${hours} שעות`;
  return `${Math.floor(hours / 24)} ימים`;
}

export function buildAttemptRows(attempts: OpenAttempt[], names: Map<string, string>, now: Date): AttemptRow[] {
  return attempts
    .filter((attempt) => attempt.mode === "capture")
    .map((attempt) => ({
      attemptId: attempt.attemptId,
      registrationId: attempt.registrationId,
      businessName: names.get(attempt.registrationId) ?? "עסק לא מזוהה",
      cycleLabel: attempt.kind === "charge" ? "חיוב ראשון" : `חידוש (מחזור ${attempt.cycleIndex})`,
      amountLabel: formatAgorot(attempt.amountAgorot),
      statusLabel: attempt.status === "claimed" ? "ניסיון תקוע (טרם הוכרע)" : attempt.escalatedAt ? "לא ודאי - הוסלם" : "לא ודאי - ממתין לבירור",
      urgent: attempt.escalatedAt !== null,
      ageLabel: formatAge(attempt.claimedAt, now),
      requestSentLabel: attempt.requestSentAt ? "הבקשה סומנה כנשלחה" : "הבקשה מעולם לא סומנה כנשלחה",
      providerPaymentId: attempt.providerPaymentId,
      reconciliationLabel: attempt.reconciliationResult ? (RECONCILIATION_LABEL[attempt.reconciliationResult] ?? attempt.reconciliationResult) : "טרם הורצה התאמה",
      reconciliationNote: attempt.reconciliationResult ? attempt.reconciliationNote : null,
      canRecordPayment: attempt.status === "uncertain",
      canReconcile: attempt.status === "uncertain",
    }))
    .sort((a, b) => Number(b.urgent) - Number(a.urgent));
}
