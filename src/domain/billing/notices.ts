/**
 * The customer's billing notices (policy H: a failed charge is never silent). Pure: kind + facts in, subject and text out - nothing is
 * sent here. The text never contains card data, ids or tokens: only the business name, the amount, dates and a link to the
 * subscription page. Hebrew, plain text.
 *
 * What a notice does NOT promise: an automatic retry (there is none) or a refund. It says what happened, until when the business stays
 * displayed, and what the customer can do.
 */

import { isTrialNoticeKind, renderTrialNotice, type TrialNoticeKind } from "./trial-notices";

export type NoticeKind = "charge_failed" | "grace_ended" | "subscription_canceled" | TrialNoticeKind;

export type NoticeFacts = {
  kind: NoticeKind;
  businessName: string | null;
  payload: Record<string, unknown>;
  /** The origin of the site, for the link (for example https://neveshamir.co.il). */
  siteOrigin: string;
};

export type RenderedNotice = { subject: string; text: string };

const TZ = "Asia/Jerusalem";

function formatDate(value: unknown): string | null {
  if (typeof value !== "string" && !(value instanceof Date)) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString("he-IL", { day: "numeric", month: "long", year: "numeric", timeZone: TZ });
}

function formatAmount(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  const shekels = value / 100;
  return `${shekels.toLocaleString("he-IL", { minimumFractionDigits: value % 100 === 0 ? 0 : 2, maximumFractionDigits: 2 })} ₪`;
}

export function renderBillingNotice(facts: NoticeFacts): RenderedNotice {
  if (isTrialNoticeKind(facts.kind)) return renderTrialNotice({ ...facts, kind: facts.kind });
  const name = facts.businessName?.trim() || "העסק שלכם";
  const link = `${facts.siteOrigin.replace(/\/+$/, "")}/business/dashboard/subscription`;
  const signature = "צוות נווה שמיר";

  if (facts.kind === "charge_failed") {
    const amount = formatAmount(facts.payload.amountAgorot);
    const graceEnds = formatDate(facts.payload.graceEndsAt);
    const confirmed = facts.payload.afterConfirmation === true;
    const lines = [
      "שלום,",
      "",
      confirmed
        ? `ניסיון החיוב שאישרתם עבור המנוי של ${name} לא הצליח${amount ? ` (${amount})` : ""}.`
        : `ניסינו לחייב${amount ? ` ${amount}` : ""} עבור המנוי של ${name}, והחיוב לא הצליח.`,
      "אם בכל זאת מופיע חיוב בכרטיס האשראי שלכם, פנו אלינו ונבדוק.",
      graceEnds ? `העסק ימשיך להיות מוצג בפורטל עד ${graceEnds}.` : "",
      "לא נבצע ניסיון חיוב נוסף מעצמנו. כדי להמשיך את המנוי, עדכנו את אמצעי התשלום ואשרו את החיוב בדף המנוי:",
      link,
      "",
      signature,
    ];
    return { subject: `החיוב עבור המנוי של ${name} לא הצליח`, text: lines.filter((line, index, all) => line !== "" || all[index - 1] !== "").join("\n") };
  }

  if (facts.kind === "grace_ended") {
    return {
      subject: `תקופת החסד של ${name} הסתיימה`,
      text: [
        "שלום,",
        "",
        `תקופת החסד של המנוי של ${name} הסתיימה והחיוב לא הושלם, ולכן העמוד אינו מוצג כרגע בפורטל. התוכן שלכם שמור ולא נמחק.`,
        "כדי להחזיר את העמוד, עדכנו את אמצעי התשלום ואשרו את החיוב בדף המנוי (לא נחייב ללא אישור מפורש):",
        link,
        "",
        signature,
      ].join("\n"),
    };
  }

  const until = formatDate(facts.payload.accessUntil);
  return {
    subject: `המנוי של ${name} בוטל`,
    text: [
      "שלום,",
      "",
      `המנוי של ${name} בוטל לפי בקשתכם. לא יתבצעו חיובים נוספים.`,
      until ? `העמוד ימשיך להיות מוצג עד ${until}.` : "",
      "התוכן שלכם נשמר ולא נמחק. לא מתבצע החזר כספי אוטומטי.",
      `לשאלות אפשר לפנות אלינו בכל עת: ${link}`,
      "",
      signature,
    ]
      .filter((line, index, all) => line !== "" || all[index - 1] !== "")
      .join("\n"),
  };
}
