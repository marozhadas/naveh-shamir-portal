import { TRIAL_DAYS } from "@/data/subscription-pricing";
import { TRIAL_LIFECYCLE } from "@/data/trial-lifecycle";

/**
 * Customer-facing wording of the no-card free trial (business model of 2026-12-02), kept in ONE place
 * so the registration pages, the success page and the emails can never contradict each other. The day
 * numbers come from TRIAL_LIFECYCLE, never typed by hand.
 */

export function noCardTrialPriceLine(planName: "Plus" | "Premium"): string {
  return `${TRIAL_DAYS} ימי ניסיון חינם, ללא התחייבות ובלי כרטיס אשראי. מחירי ${planName} הם מחירי השקה.`;
}

export const NO_CARD_TRIAL_DISCLAIMER =
  `ההרשמה בחינם ולא נדרש כרטיס אשראי. העסק עולה לאתר מיד והניסיון מתחיל ברגע ההרשמה. ` +
  `ביום ה-${TRIAL_LIFECYCLE.paymentLinkDay} לניסיון נשלח אליכם קישור לתשלום. ` +
  `מי שלא ממשיך עובר ביום ה-${TRIAL_DAYS} למסלול החינמי: רק כרטיס העסק נשאר מוצג, ` +
  `ושאר התוכן מוסתר ונמחק לצמיתות אחרי ${TRIAL_LIFECYCLE.purgeAfterDowngradeDays} יום, אלא אם תצטרפו לפני כן.`;

/** The success page right after registration, when the trial really started. */
export function trialStartedLines(trialEndsAt: string): string[] {
  const end = new Date(trialEndsAt).toLocaleDateString("he-IL", { timeZone: "Asia/Jerusalem", day: "numeric", month: "numeric", year: "numeric" });
  return [
    `העסק שלכם כבר באתר, ו-${TRIAL_DAYS} ימי הניסיון התחילו. הניסיון מסתיים ב-${end}.`,
    `ביום ה-${TRIAL_LIFECYCLE.paymentLinkDay} לניסיון נשלח אליכם מייל עם קישור להמשך המנוי. החיוב הראשון יתבצע רק בסוף הניסיון.`,
    `אם לא תמשיכו, העסק יעבור בסוף הניסיון למסלול החינמי.`,
  ];
}

const formatDay = (date: Date) => date.toLocaleDateString("he-IL", { timeZone: "Asia/Jerusalem", day: "numeric", month: "long", year: "numeric" });

/** The "continue the subscription" page: the texts around the card form, by state. */
export function continueCardCopy(option: { kind: "in-trial"; firstChargeAt: Date } | { kind: "restorable"; purgeAt: Date }, price: string | null): { lead: string; consent: string; submit: string } {
  if (option.kind === "in-trial") {
    const day = formatDay(option.firstChargeAt);
    return {
      lead: `הזינו כרטיס אשראי כדי שהעמוד ימשיך להופיע במלואו אחרי הניסיון. לא מתבצע חיוב עכשיו: החיוב הראשון${price ? ` (${price})` : ""} יתבצע ב-${day}, בסוף הניסיון, ומאז אוטומטית בכל תקופה.`,
      consent: `אני מאשר/ת חיוב אוטומטי של המנוי${price ? ` (${price}, מחיר השקה)` : ""} החל מ-${day}, בהתאם לתנאי השימוש. אפשר לבטל בכל עת מדף המנוי.`,
      submit: "שמירת הכרטיס והמשך המנוי",
    };
  }
  return {
    lead: `הזינו כרטיס אשראי כדי להחזיר את העמוד המלא. החיוב הראשון${price ? ` (${price})` : ""} יתבצע בהקדם, ואחריו העמוד יחזור בדיוק כמו שהיה. התוכן שמור עד ${formatDay(option.purgeAt)}.`,
    consent: `אני מאשר/ת חיוב של המנוי${price ? ` (${price}, מחיר השקה)` : ""} עכשיו ואוטומטית בכל תקופה, בהתאם לתנאי השימוש. אפשר לבטל בכל עת מדף המנוי.`,
    submit: "שמירת הכרטיס והחזרת העמוד",
  };
}
