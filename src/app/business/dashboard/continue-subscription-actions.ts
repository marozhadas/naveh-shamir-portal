"use server";

import { getSupabaseSessionUser } from "@/lib/supabase/server-client";
import { checkRateLimit } from "@/lib/rate-limit";
import { getSumitRegistrationPayment } from "@/lib/sumit/registration-access";
import { isPlausibleSumitToken } from "@/lib/sumit/token-shape";
import { PAYMENTS_TEMPORARILY_UNAVAILABLE, PAYMENTS_TEMPORARILY_UNAVAILABLE_MESSAGE } from "@/lib/payments/payments-unavailable";
import { validatePayer } from "@/components/business-dashboard/PaymentMethodTrialForm/tokenize-payer";
import { continueSubscriptionWithSumitCard, type ContinueSubscriptionResult } from "@/repositories/continue-subscription-service";
import type { SaveSumitCardState } from "./sumit-payment-actions";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOP_LEVEL_KEYS = ["registrationId", "token", "payer", "consent"];
const PAYER_KEYS = ["firstName", "lastName", "email", "phone"];
const GENERIC_ERROR = "אירעה תקלה בשמירת אמצעי התשלום. לא בוצע חיוב. נסו שוב בעוד כמה רגעים.";

const MESSAGE: Record<Exclude<ContinueSubscriptionResult, { success: true }>["reason"], string> = {
  "sumit-not-configured": PAYMENTS_TEMPORARILY_UNAVAILABLE_MESSAGE,
  "invalid-input": "הפרטים שנשלחו אינם תקינים. בדקו אותם ונסו שוב. לא בוצע חיוב.",
  "no-business": "לא מצאנו עסק בתקופת ניסיון בחשבון הזה.",
  "not-eligible": "אי אפשר להמשיך את המנוי מכאן כרגע. אם זו טעות, פנו אלינו. לא בוצע חיוב.",
  rejected: "לא הצלחנו לשמור את אמצעי התשלום. לא בוצע חיוב. בדקו את פרטי הכרטיס ונסו שוב.",
  "provider-error": GENERIC_ERROR,
  "unknown-error": GENERIC_ERROR,
};

function hasOnlyKeys(value: object, allowed: string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

/**
 * The "continue the subscription" page (business model of 2026-12-02): saves the owner's card and hands the trial to the billing runner.
 * The same input rules as the registration card step: only the one-time token, the payer's name / email / phone and the consent are
 * accepted - anything else (a card number, an expiry, a CVV...) fails the whole call before it is read. `registrationId` is only checked
 * for shape: WHICH business is continued is decided on the server from the signed-in owner, never from the browser.
 */
export async function continueSubscriptionAction(input: { registrationId: string; token: string; payer: { firstName: string; lastName: string; email: string; phone: string }; consent: boolean }): Promise<SaveSumitCardState> {
  const sessionUser = await getSupabaseSessionUser();
  if (!sessionUser) return { status: "error", message: "ההתחברות פגה. יש להתחבר מחדש כדי להמשיך." };
  if (!getSumitRegistrationPayment(sessionUser.email)) return { status: "error", message: PAYMENTS_TEMPORARILY_UNAVAILABLE_MESSAGE, code: PAYMENTS_TEMPORARILY_UNAVAILABLE };

  if (!input || typeof input !== "object" || !hasOnlyKeys(input, TOP_LEVEL_KEYS) || !input.payer || typeof input.payer !== "object" || !hasOnlyKeys(input.payer, PAYER_KEYS)) {
    return { status: "error", message: MESSAGE["invalid-input"] };
  }
  if (input.consent !== true) return { status: "error", message: "יש לאשר את תנאי המנוי כדי להמשיך." };
  if (typeof input.registrationId !== "string" || !UUID_PATTERN.test(input.registrationId)) return { status: "error", message: MESSAGE["not-eligible"] };
  if (typeof input.token !== "string" || !isPlausibleSumitToken(input.token)) return { status: "error", message: MESSAGE["invalid-input"] };

  const { firstName, lastName, email, phone } = input.payer;
  if ([firstName, lastName, email, phone].some((field) => typeof field !== "string")) return { status: "error", message: MESSAGE["invalid-input"] };
  if (Object.keys(validatePayer({ firstName, lastName, email, phone })).length > 0) return { status: "error", message: MESSAGE["invalid-input"] };

  if (!(await checkRateLimit(`payment-method:${sessionUser.id}`, 8, 3600))) return { status: "error", message: "בוצעו יותר מדי ניסיונות. נסו שוב בעוד כמה דקות." };

  const result = await continueSubscriptionWithSumitCard({
    ownerId: sessionUser.id,
    ownerEmail: sessionUser.email,
    payer: { name: `${firstName.trim()} ${lastName.trim()}`, email: email.trim(), phone: phone.replace(/[\s\-.()]/g, "") },
    singleUseToken: input.token,
  });
  if (!result.success) {
    return result.reason === "sumit-not-configured" ? { status: "error", message: MESSAGE[result.reason], code: PAYMENTS_TEMPORARILY_UNAVAILABLE } : { status: "error", message: MESSAGE[result.reason] ?? GENERIC_ERROR };
  }
  return { status: "success" };
}
