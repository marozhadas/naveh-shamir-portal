/**
 * The admin "to contact" list of the business model of 2026-12-02: on day 10 of a no-card trial the portal owner gets an email and a row
 * here (run_trial_lifecycle). Pure: database rows in, the rows the screen shows out (open first, by trial end; then the recently handled).
 */

export type FollowupSourceRow = {
  business_registration_id: string;
  owner_followup_at: string | null;
  followup_handled_at: string | null;
  followup_note: string | null;
  business_name: string | null;
  contact_name: string | null;
  phone: string | null;
  email: string | null;
  plan_id: string | null;
  billing_interval: string | null;
  price_amount_ils: number | null;
  trial_ends_at: string | null;
  subscription_status: string | null;
  has_card: boolean;
};

export type FollowupItem = {
  registrationId: string;
  businessName: string;
  contactName: string | null;
  phone: string | null;
  email: string | null;
  planLabel: string;
  trialEndsAt: string | null;
  /** Whole days until the trial ends (0 = today or already over); null without a date. */
  daysLeft: number | null;
  /** What happened since the follow-up was raised - so the owner does not call someone who already continued. */
  outcome: "waiting" | "continued" | "paying" | "moved-to-free";
  handledAt: string | null;
  note: string | null;
};

const DAY = 86_400_000;
const PLAN: Record<string, string> = { plus: "Plus", premium: "Premium" };

function outcomeOf(row: FollowupSourceRow): FollowupItem["outcome"] {
  if (row.subscription_status === "active" || row.subscription_status === "grace-period") return "paying";
  if (row.subscription_status === "expired") return "moved-to-free";
  return row.has_card ? "continued" : "waiting";
}

export function buildFollowupList(rows: FollowupSourceRow[], now: Date): { open: FollowupItem[]; handled: FollowupItem[] } {
  const items = rows
    .filter((row) => row.owner_followup_at)
    .map((row): FollowupItem => {
      const end = row.trial_ends_at ? new Date(row.trial_ends_at).getTime() : NaN;
      const price = typeof row.price_amount_ils === "number" && (row.billing_interval === "monthly" || row.billing_interval === "yearly") ? ` · ${row.price_amount_ils} ₪ ${row.billing_interval === "monthly" ? "לחודש" : "לשנה"}` : "";
      return {
        registrationId: row.business_registration_id,
        businessName: row.business_name?.trim() || "(ללא שם)",
        contactName: row.contact_name?.trim() || null,
        phone: row.phone?.trim() || null,
        email: row.email?.trim() || null,
        planLabel: `${PLAN[row.plan_id ?? ""] ?? "לא ידוע"}${price}`,
        trialEndsAt: row.trial_ends_at,
        daysLeft: Number.isFinite(end) ? Math.max(0, Math.ceil((end - now.getTime()) / DAY)) : null,
        outcome: outcomeOf(row),
        handledAt: row.followup_handled_at,
        note: row.followup_note,
      };
    });
  const byEnd = (a: FollowupItem, b: FollowupItem) => (a.trialEndsAt ?? "").localeCompare(b.trialEndsAt ?? "");
  return {
    open: items.filter((item) => !item.handledAt).sort(byEnd),
    handled: items.filter((item) => item.handledAt).sort((a, b) => (b.handledAt ?? "").localeCompare(a.handledAt ?? "")).slice(0, 30),
  };
}

/** A tel: link that works from a phone - digits and a leading + only. Null when nothing usable is left. */
export function telHref(phone: string | null): string | null {
  if (!phone) return null;
  const cleaned = phone.replace(/[^\d+]/g, "").replace(/(?!^)\+/g, "");
  return cleaned.replace(/\D/g, "").length >= 7 ? `tel:${cleaned}` : null;
}
