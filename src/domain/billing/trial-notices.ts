/**
 * The emails of the no-card free trial (business model of 2026-12-02). Pure: kind + facts in, subject and text out - nothing is sent here.
 * Plain, friendly Hebrew text. Four go to the CUSTOMER and one ("owner_trial_followup") to the PORTAL OWNER; the sender picks the recipient by kind.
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
      subject: `ברוכים הבאים! העמוד של ${name} באוויר 🎉`,
      text: join([
        "היי,",
        "",
        `שמחים שהצטרפתם! העמוד של ${name} כבר מופיע בפורטל נווה שמיר, ותקופת הניסיון${plan ? ` במסלול ${plan}` : ""} יצאה לדרך. בלי כרטיס אשראי ובלי חיוב.`,
        trialEnds ? `אפשר ליהנות מהכל עד ${trialEnds}.` : null,
        paymentLinkAt ? `ב-${paymentLinkAt} נשלח לכם קישור להמשך המנוי, למי שירצה להמשיך. החיוב הראשון יהיה רק בסוף הניסיון.` : "לקראת סוף הניסיון נשלח לכם קישור להמשך המנוי, למי שירצה להמשיך. החיוב הראשון יהיה רק בסוף הניסיון.",
        "ואם תחליטו לא להמשיך, זה בסדר גמור: העסק יעבור למסלול החינמי, וכרטיס העסק ימשיך להופיע. שאר התוכן יוסתר, ויישמר עוד 30 יום למקרה שתשנו את דעתכם.",
        "",
        `לניהול העסק: ${origin}/business/dashboard`,
        "",
        "בהצלחה,",
        SIGNATURE,
      ]),
    };
  }

  if (facts.kind === "trial_payment_link") {
    return {
      subject: `רוצים להמשיך? ${name} בפורטל`,
      text: join([
        "היי,",
        "",
        `הניסיון של ${name}${trialEnds ? ` מסתיים ב-${trialEnds}` : " מסתיים בעוד כמה ימים"}, ונשמח שתישארו איתנו!`,
        `כדי שהעמוד ימשיך להופיע במלואו, אפשר להצטרף למנוי${plan ? ` ${plan}` : ""}${price ? ` (${price}, מחיר השקה)` : ""} בקישור:`,
        continueLink,
        trialEnds ? `שימו לב: החיוב הראשון יתבצע רק ב-${trialEnds}, בסוף הניסיון, ולא לפני.` : "שימו לב: החיוב הראשון יתבצע רק בסוף הניסיון, ולא לפני.",
        "ואם בחרתם לא להמשיך, אין שום בעיה. העסק יעבור למסלול החינמי עם כרטיס העסק, ושאר התוכן יישמר עוד 30 יום.",
        "",
        SIGNATURE,
      ]),
    };
  }

  if (facts.kind === "trial_moved_to_free") {
    return {
      subject: `${name} עבר למסלול החינמי`,
      text: join([
        "היי,",
        "",
        `תקופת הניסיון של ${name} הסתיימה, והעסק עבר למסלול החינמי. כרטיס העסק ממשיך להופיע בפורטל, והעמוד הפנימי מוסתר בינתיים.`,
        purgeAt ? `דאגנו לשמור הכל: התמונות, השירותים, שעות הפעילות והתיאור שמורים אצלנו עד ${purgeAt}.` : "דאגנו לשמור הכל: התמונות, השירותים, שעות הפעילות והתיאור שמורים אצלנו עוד 30 יום.",
        purgeAt ? `רוצים להחזיר את העמוד המלא? מצטרפים למנוי והכל חוזר בדיוק כמו שהיה, עד ${purgeAt}:` : "רוצים להחזיר את העמוד המלא? מצטרפים למנוי והכל חוזר בדיוק כמו שהיה, בתוך 30 הימים האלה:",
        continueLink,
        "",
        SIGNATURE,
      ]),
    };
  }

  if (facts.kind === "trial_purge_warning") {
    return {
      subject: `תזכורת ידידותית: התוכן של ${name} יימחק בעוד 7 ימים`,
      text: join([
        "היי,",
        "",
        `רצינו לוודא שלא תפספסו: ${purgeAt ? `ב-${purgeAt}` : "בעוד 7 ימים"} יימחקו לצמיתות התמונות, השירותים, שעות הפעילות והתיאור של ${name}, ואחרי המחיקה לא נוכל לשחזר אותם.`,
        "אם תרצו לשמור עליהם ולהחזיר את העמוד המלא, מספיק להצטרף למנוי:",
        continueLink,
        "ואם לא, כרטיס העסק במסלול החינמי ימשיך להופיע כרגיל.",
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
