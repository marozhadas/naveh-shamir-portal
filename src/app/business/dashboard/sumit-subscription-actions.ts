"use server";

import { revalidatePath } from "next/cache";
import { authAdapter } from "@/adapters/mock-auth-adapter";
import { getSupabaseSessionUser } from "@/lib/supabase/server-client";
import { checkRateLimit } from "@/lib/rate-limit";
import { isSupabaseBusinessId } from "@/utils/business-id";
import { getPaymentProvider } from "@/lib/payments/get-payment-provider";
import { PAYMENTS_TEMPORARILY_UNAVAILABLE, PAYMENTS_TEMPORARILY_UNAVAILABLE_MESSAGE } from "@/lib/payments/payments-unavailable";
import { getSumitConfig } from "@/lib/sumit/config";
import { getSumitRegistrationPayment } from "@/lib/sumit/registration-access";
import { isPlausibleSumitToken } from "@/lib/sumit/token-shape";
import { validatePayer } from "@/components/business-dashboard/PaymentMethodTrialForm/tokenize-payer";
import { createSupabaseBillingStore } from "@/lib/billing/supabase-billing-store";
import { createSupabaseCustomerStore } from "@/lib/billing/supabase-customer-store";
import { cancelOwnSubscription, confirmResume, updateCardForSubscription, type ResumeRefusal } from "@/lib/billing/customer-actions";
import { formatAgorotLabel } from "@/lib/billing/format-agorot";

/**
 * What the owner of a SUMIT subscription does on "המנוי שלי": replace the card, confirm a resume after a failed charge, cancel.
 *
 * Who the owner is and which business is theirs come from the signed-in session on the server - never from the browser (the card form
 * passes the business id only as a pointer that must equal the session's own). Nothing here reads or returns a token, a card detail or
 * a customer id: the browser sends SUMIT's one-time token, the payer's name / email / phone and the consent, and gets a status and a
 * Hebrew message back. Replacing the card and resuming are limited to the same allow-list as the SUMIT experiment (the approved test
 * organization and SUMIT_TEST_EMAILS); cancelling is open to every owner of a SUMIT subscription.
 */

export type SumitActionState = { status: "idle" | "error" | "success"; message?: string; code?: typeof PAYMENTS_TEMPORARILY_UNAVAILABLE };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOP_LEVEL_KEYS = ["registrationId", "token", "payer", "consent"];
const PAYER_KEYS = ["firstName", "lastName", "email", "phone"];
const hasOnlyKeys = (value: object, allowed: string[]) => Object.keys(value).every((key) => allowed.includes(key));

const GENERIC_ERROR = "אירעה תקלה. לא בוצע חיוב. נסו שוב בעוד כמה רגעים.";
const environment = (): "test" | "production" => (getSumitConfig()?.environment === "production" ? "production" : "test");

async function owner(): Promise<{ userId: string; email: string | null; registrationId: string } | null> {
  const sessionUser = await getSupabaseSessionUser();
  if (!sessionUser) return null;
  const current = await authAdapter.getCurrentUser();
  const registrationId = current?.ownedBusinessIds[0];
  if (!registrationId || !isSupabaseBusinessId(registrationId) || !UUID_PATTERN.test(registrationId)) return null;
  return { userId: sessionUser.id, email: sessionUser.email ?? null, registrationId };
}

function done(): void {
  revalidatePath("/business/dashboard");
  revalidatePath("/business/dashboard/subscription");
}

// ---------------------------------------------------------------------------------------------------------------------------------

/** Replace the card of the owner's own SUMIT subscription. Charges nothing; after a failed charge it is the first half of resuming. */
export async function updateSumitCardAction(input: { registrationId: string; token: string; payer: { firstName: string; lastName: string; email: string; phone: string }; consent: boolean }): Promise<SumitActionState> {
  const me = await owner();
  if (!me) return { status: "error", message: "ההתחברות פגה. יש להתחבר מחדש." };
  if (!getSumitRegistrationPayment(me.email)) return { status: "error", message: PAYMENTS_TEMPORARILY_UNAVAILABLE_MESSAGE, code: PAYMENTS_TEMPORARILY_UNAVAILABLE };

  // An unexpected shape (extra properties, e.g. card fields) is refused without being read or echoed.
  if (!input || typeof input !== "object" || !hasOnlyKeys(input, TOP_LEVEL_KEYS) || !input.payer || typeof input.payer !== "object" || !hasOnlyKeys(input.payer, PAYER_KEYS)) {
    return { status: "error", message: "הפרטים שנשלחו אינם תקינים. בדקו אותם ונסו שוב. לא בוצע חיוב." };
  }
  if (input.consent !== true) return { status: "error", message: "יש לאשר את שמירת אמצעי התשלום כדי להמשיך." };
  if (typeof input.registrationId !== "string" || input.registrationId !== me.registrationId) return { status: "error", message: "לא ניתן לעדכן אמצעי תשלום למנוי הזה." };
  if (typeof input.token !== "string" || !isPlausibleSumitToken(input.token)) return { status: "error", message: "הפרטים שנשלחו אינם תקינים. בדקו אותם ונסו שוב. לא בוצע חיוב." };
  const { firstName, lastName, email, phone } = input.payer;
  if ([firstName, lastName, email, phone].some((field) => typeof field !== "string") || Object.keys(validatePayer({ firstName, lastName, email, phone })).length > 0) {
    return { status: "error", message: "הפרטים שנשלחו אינם תקינים. בדקו אותם ונסו שוב. לא בוצע חיוב." };
  }
  if (!(await checkRateLimit(`payment-method:${me.userId}`, 8, 3600))) return { status: "error", message: "בוצעו יותר מדי ניסיונות. נסו שוב בעוד כמה דקות." };

  let provider;
  try {
    provider = getPaymentProvider();
  } catch {
    return { status: "error", message: PAYMENTS_TEMPORARILY_UNAVAILABLE_MESSAGE, code: PAYMENTS_TEMPORARILY_UNAVAILABLE };
  }
  const result = await updateCardForSubscription(
    { customers: createSupabaseCustomerStore(), provider },
    { registrationId: me.registrationId, ownerId: me.userId, payer: { name: `${firstName.trim()} ${lastName.trim()}`, email: email.trim(), phone: phone.replace(/[\s\-.()]/g, "") }, singleUseToken: input.token },
  );
  if (result.status === "refused") {
    const message: Record<typeof result.reason, string> = {
      "not-found": "לא נמצא מנוי שניתן לעדכן.",
      "not-live": "אי אפשר לעדכן אמצעי תשלום למנוי שהסתיים או בוטל.",
      "invalid-input": "הפרטים שנשלחו אינם תקינים. בדקו אותם ונסו שוב. לא בוצע חיוב.",
      rejected: "לא הצלחנו לשמור את אמצעי התשלום. לא בוצע חיוב. בדקו את פרטי הכרטיס ונסו שוב.",
      "provider-error": GENERIC_ERROR,
      "record-failed": "הכרטיס התקבל אצל חברת הסליקה אך לא נרשם אצלנו. לא בוצע חיוב. נסו שוב.",
    };
    return { status: "error", message: message[result.reason] };
  }
  done();
  return { status: "success", message: result.recoveryNext ? "הכרטיס עודכן. עכשיו אפשר לאשר את החיוב ולהחזיר את המנוי." : "הכרטיס עודכן. לא בוצע חיוב." };
}

const RESUME_MESSAGE: Record<ResumeRefusal, string> = {
  "not-found": "לא נמצא מנוי להחזרה.",
  "not-needed": "המנוי אינו דורש חידוש כרגע.",
  "needs-card": "כדי לחדש, יש קודם לעדכן את כרטיס האשראי.",
  "in-progress": "חיוב קודם עדיין בבדיקה, ולכן לא ניתן לבצע חיוב נוסף כרגע. נחזור אליכם.",
  "billing-off": "החיוב האוטומטי אינו פעיל כרגע. לא בוצע חיוב.",
  "price-hold": "המחיר למנוי שלכם בתקופה הבאה טרם נקבע. לא בוצע חיוב. ניצור איתכם קשר.",
  "needs-person": "המנוי דורש טיפול של הצוות שלנו. לא בוצע חיוב. פנו אלינו.",
  "amount-changed": "הסכום שהוצג השתנה. רעננו את העמוד ובדקו את הסכום לפני האישור. לא בוצע חיוב.",
  "notices-not-ready": "החיוב אינו זמין כרגע. לא בוצע חיוב.",
  "confirmation-refused": "לא ניתן לאשר את החיוב כרגע. לא בוצע חיוב. נסו לעדכן את הכרטיס ולאשר שוב.",
  "not-chargeable": "לא ניתן לבצע את החיוב כרגע. לא בוצע חיוב.",
  "claim-refused": "לא ניתן לבצע את החיוב כרגע. לא בוצע חיוב.",
};

/**
 * "I confirm a charge of exactly this amount to resume my subscription." The amount is the one the page showed; the server recomputes
 * it and refuses a different one. The confirmation is stored by the database (single use, 24 hours), and ONE charge follows - there is
 * never a second attempt behind the customer's back: an unclear result is left for the team.
 */
export async function confirmSumitResumeAction(input: { confirmedAmountAgorot: number; consent: boolean }): Promise<SumitActionState> {
  const me = await owner();
  if (!me) return { status: "error", message: "ההתחברות פגה. יש להתחבר מחדש." };
  if (!getSumitRegistrationPayment(me.email)) return { status: "error", message: PAYMENTS_TEMPORARILY_UNAVAILABLE_MESSAGE, code: PAYMENTS_TEMPORARILY_UNAVAILABLE };
  if (!input || typeof input !== "object" || !hasOnlyKeys(input, ["confirmedAmountAgorot", "consent"]) || input.consent !== true || !Number.isInteger(input.confirmedAmountAgorot) || input.confirmedAmountAgorot <= 0) {
    return { status: "error", message: "יש לסמן את האישור כדי להמשיך. לא בוצע חיוב." };
  }
  if (!(await checkRateLimit(`sumit-resume:${me.userId}`, 6, 3600))) return { status: "error", message: "בוצעו יותר מדי ניסיונות. נסו שוב בעוד כמה דקות. לא בוצע חיוב." };

  let provider;
  try {
    provider = getPaymentProvider();
  } catch {
    return { status: "error", message: PAYMENTS_TEMPORARILY_UNAVAILABLE_MESSAGE, code: PAYMENTS_TEMPORARILY_UNAVAILABLE };
  }
  let result;
  try {
    result = await confirmResume(
      { billing: createSupabaseBillingStore(), customers: createSupabaseCustomerStore(), provider, now: () => new Date(), environment: environment(), newRunId: () => globalThis.crypto.randomUUID() },
      { registrationId: me.registrationId, ownerId: me.userId, confirmedAmountAgorot: input.confirmedAmountAgorot },
    );
  } catch {
    // The failure happened before or while talking to the database: whether a request left is NOT known here, so nothing is promised.
    done();
    return { status: "error", message: "אירעה תקלה. אל תנסו שוב עכשיו: נבדוק את המצב ונחזור אליכם." };
  }
  done();
  switch (result.status) {
    case "paid":
      return { status: "success", message: `התשלום (${formatAgorotLabel(input.confirmedAmountAgorot)}) התקבל והמנוי חודש. חשבונית מס/קבלה תישלח אליכם מחברת הסליקה.` };
    case "declined":
      return { status: "error", message: "החיוב לא הצליח. לא נבצע ניסיון נוסף מעצמנו. אפשר לעדכן כרטיס ולאשר שוב. אם מופיע חיוב בכרטיס שלכם, פנו אלינו." };
    case "uncertain":
      return { status: "error", message: "לא הצלחנו לוודא את תוצאת החיוב. אל תנסו שוב: נבדוק מול חברת הסליקה ונחזור אליכם." };
    case "validated-only":
      return { status: "success", message: "מצב בדיקה: הכרטיס אומת ולא בוצע חיוב." };
    default:
      return { status: "error", message: RESUME_MESSAGE[result.reason] ?? GENERIC_ERROR };
  }
}

/** Cancel the owner's own SUMIT subscription: access stays to the end of what was paid, content is kept, nothing is refunded automatically. */
export async function cancelSumitSubscriptionAction(): Promise<SumitActionState> {
  const me = await owner();
  if (!me) return { status: "error", message: "ההתחברות פגה. יש להתחבר מחדש." };
  if (!(await checkRateLimit(`sumit-cancel:${me.userId}`, 10, 3600))) return { status: "error", message: "בוצעו יותר מדי ניסיונות. נסו שוב בעוד כמה דקות." };
  let result;
  try {
    result = await cancelOwnSubscription({ customers: createSupabaseCustomerStore(), now: () => new Date() }, { registrationId: me.registrationId, ownerId: me.userId });
  } catch {
    return { status: "error", message: "לא הצלחנו לבטל את המנוי כרגע. נסו שוב בעוד רגע." };
  }
  if (result.status === "refused") {
    return {
      status: "error",
      message: result.reason === "already-ended" ? "המנוי כבר בוטל או הסתיים." : result.reason === "changed-meanwhile" ? "המנוי השתנה בזמן הביטול. רעננו את העמוד ונסו שוב." : "לא ניתן לבטל את המנוי הזה כאן. פנו אלינו.",
    };
  }
  done();
  return {
    status: "success",
    message: result.openAttemptRemains ? "המנוי בוטל. חיוב קודם עדיין בבדיקה, ואם יתברר שבוצע נעדכן אתכם." : "המנוי בוטל. לא יתבצעו חיובים נוספים והתוכן נשמר.",
  };
}
