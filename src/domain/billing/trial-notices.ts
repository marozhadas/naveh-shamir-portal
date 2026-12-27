/**
 * The emails of the no-card free trial (business model of 2026-12-02). Pure: kind + facts in, subject and text out - nothing is sent here.
 * Plain Hebrew text. Four go to the CUSTOMER and one ("owner_trial_followup") to the PORTAL OWNER; the sender picks the recipient by kind.
 * The customer texts carry no card data and no ids: the business name, the plan, the price, dates and a link. Every date comes from the
 * notice's payload (snapshotted from the subscription when it was queued), never from "today".
 */

export type TrialNoticeKind = "trial_welcome" | "trial_payment_link" | "trial_moved_to_free" | "trial_purge_warning" | "owner_trial_followup";

export const TRIAL_NOTICE_KINDS: readonly TrialNoticeKind[] = ["trial_welcome", "trial_payment_link", "trial_moved_to_free", "trial_purge_warning", "owner_trial_followup"];

/** Where the payment link leads: the owner's page that saves a card and continues the subscription (first charge at the end of the trial). */
export const CONTINUE_SUBSCRIPTION_PATH = "/business/dashboard/subscription/continue";

export function isTrialNoticeKind(kind: string): kind is TrialNoticeKind {
  return (TRIAL_NOTICE_KINDS as readonly string[]).includes(kind);
}

const TZ = "Asia/Jerusalem";
const SIGNATURE = "צוות נווה שמיר";
const PLAN_NAME: Record<string, string> = { plus: "Plus", premium: "Premium" };

function formatDate(value: unknown): string | null {
  if (typeof value !== "string" && !(value instanceof Date)) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString("he-IL", { day: "numeric", month: "long", year: "numeric", timeZone: TZ });
}

function formatPrice(amountIls: unknown, interval: unknown): string | null {
  if (typeof amountIls !== "number" || !Number.isFinite(amountIls) || amountIls <= 0) return null;
  if (interval !== "monthly" && interval !== "yearly") return null;
  return `${amountIls} ₪ ${interval === "monthly" ? "לחודש" : "לשנה"}`;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** Drops empty lines that would double up (and a trailing empty line). */
function join(lines: Array<string | null | false>): string {
  return lines
    .filter((line): line is string => typeof line === "string")
    .filter((line, index, all) => line !== "" || (index > 0 && all[index - 1] !== ""))
    .join("\n")
    .replace(/\n+$/, "");
}

export function renderTrialNotice(facts: { kind: TrialNoticeKind; businessName: string | null; payload: Record<string, unknown>; siteOrigin: string }): { subject: string; text: string } {
  const name = facts.businessName?.trim() || "העסק שלכם";
  const origin = facts.siteOrigin.replace(/\/+$/, "");
  const continueLink = `${origin}${CONTINUE_SUBSCRIPTION_PATH}`;
  const p = facts.payload;
  const plan = PLAN_NAME[String(p.planId)] ?? null;
  const trialEnds = formatDate(p.trialEndsAt);
  const purgeAt = formatDate(p.purgeAt);
  const price = formatPrice(p.amountIls, p.billingInterval);

  if (facts.kind === "trial_welcome") {
    const paymentLinkAt = formatDate(p.paymentLinkAt);
    return {
      subject: `ברוכים הבאים: העמוד של ${name} באוויר`,
      text: join([
        "שלום,",
        "",
        `העמוד של ${name} כבר מופיע בפורטל נווה שמיר, ותקופת הניסיון${plan ? ` במסלול ${plan}` : ""} התחילה. בלי כרטיס אשראי ובלי חיוב.`,
        trialEnds ? `הניסיון מסתיים ב-${trialEnds}.` : null,
        paymentLinkAt ? `ב-${paymentLinkAt} נשלח לכם קישור להמשך המנוי. מי שממשיך מחויב לראשונה רק בסוף הניסיון.` : "לקראת סוף הניסיון נשלח לכם קישור להמשך המנוי. מי שממשיך מחויב לראשונה רק בסוף הניסיון.",
        "אם לא תמשיכו, בסוף הניסיון העסק יעבור למסלול החינמי: רק כרטיס העסק יישאר מוצג, ושאר התוכן יוסתר ויימחק לצמיתות אחרי 30 יום.",
        "",
        `לניהול העסק: ${origin}/business/dashboard`,
        "",
        SIGNATURE,
      ]),
    };
  }

  if (facts.kind === "trial_payment_link") {
    return {
      subject: `להמשך המנוי של ${name}`,
      text: join([
        "שלום,",
        "",
        `תקופת הניסיון של ${name}${trialEnds ? ` מסתיימת ב-${trialEnds}` : " מסתיימת בעוד כמה ימים"}.`,
        `כדי שהעמוד ימשיך להופיע במלואו, הצטרפו למנוי${plan ? ` ${plan}` : ""}${price ? ` (${price}, מחיר השקה)` : ""} בקישור:`,
        continueLink,
        trialEnds ? `החיוב הראשון יתבצע רק ב-${trialEnds}, בסוף הניסיון.` : "החיוב הראשון יתבצע רק בסוף הניסיון.",
        "אם לא תצטרפו, בסוף הניסיון העסק יעבור למסלול החינמי: רק כרטיס העסק יישאר מוצג, ושאר התוכן יוסתר ויימחק לצמיתות אחרי 30 יום.",
        "",
        SIGNATURE,
      ]),
    };
  }

  if (facts.kind === "trial_moved_to_free") {
    return {
      subject: `${name} עבר למסלול החינמי`,
      text: join([
        "שלום,",
        "",
        `תקופת הניסיון של ${name} הסתיימה, והעסק עבר למסלול החינמי. בפורטל מוצג עכשיו רק כרטיס העסק, בלי העמוד הפנימי.`,
        purgeAt ? `התוכן שהעליתם (תמונות, שירותים, שעות פעילות ותיאור) שמור עד ${purgeAt}, ואז יימחק לצמיתות.` : "התוכן שהעליתם שמור 30 יום, ואז יימחק לצמיתות.",
        "אם תצטרפו למנוי לפני כן, הכל יחזור בדיוק כמו שהיה:",
        continueLink,
        "",
        SIGNATURE,
      ]),
    };
  }

  if (facts.kind === "trial_purge_warning") {
    return {
      subject: `בעוד 7 ימים יימחק התוכן של ${name}`,
      text: join([
        "שלום,",
        "",
        `${purgeAt ? `ב-${purgeAt}` : "בעוד 7 ימים"} יימחקו לצמיתות התמונות, השירותים, שעות הפעילות והתיאור של ${name}. אחרי המחיקה לא נוכל לשחזר אותם.`,
        "כדי לשמור עליהם ולהחזיר את העמוד המלא, הצטרפו למנוי:",
        continueLink,
        "כרטיס העסק במסלול החינמי ימשיך להופיע גם אם לא תצטרפו.",
        "",
        SIGNATURE,
      ]),
    };
  }

  // owner_trial_followup - to the PORTAL OWNER
  const registrationId = text(p.registrationId);
  return {
    subject: `לפנות ללקוח: הניסיון של ${name} מסתיים${trialEnds ? ` ב-${trialEnds}` : ""}`,
    text: join([
      `הניסיון של ${name}${plan ? ` (${plan}${price ? `, ${price}` : ""})` : ""} מסתיים${trialEnds ? ` ב-${trialEnds}` : " בעוד כמה ימים"}, ועדיין לא נשמר כרטיס.`,
      "הלקוח קיבל היום מייל עם קישור לתשלום.",
      "",
      `איש קשר: ${text(p.contactName) ?? "לא צוין"}`,
      `טלפון: ${text(p.phone) ?? "לא צוין"}`,
      `מייל: ${text(p.email) ?? "לא צוין"}`,
      "",
      registrationId ? `בפאנל: ${origin}/admin/businesses/${registrationId}` : null,
      `רשימת "לפנות אליהם": ${origin}/admin/trial-followups`,
    ]),
  };
}
