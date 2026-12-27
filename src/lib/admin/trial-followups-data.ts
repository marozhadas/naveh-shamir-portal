import "server-only";
import { createAdminSupabaseClient, isSupabaseAdminConfigured } from "@/lib/supabase/admin-client";
import { buildFollowupList, type FollowupItem, type FollowupSourceRow } from "./trial-followups";

export type TrialFollowupsView = { open: FollowupItem[]; handled: FollowupItem[]; error: string | null };

type Loose = { from: (table: string) => { select: (columns: string) => { in: (column: string, values: string[]) => PromiseLike<{ data: unknown; error: unknown }>; not: (column: string, op: string, value: null) => PromiseLike<{ data: unknown; error: unknown }> } } };
type Row = Record<string, unknown>;

const str = (value: unknown): string | null => (typeof value === "string" ? value : null);

/**
 * READ ONLY: the rows of the admin "to contact" list. trial_lifecycle comes from a PENDING migration; until it is applied the screen says so
 * instead of failing. Four plain reads (no join through RLS-less views): the lifecycle rows that have a follow-up, then their businesses,
 * subscriptions and whether a card is saved.
 */
export async function loadTrialFollowups(now: Date = new Date()): Promise<TrialFollowupsView> {
  if (!isSupabaseAdminConfigured()) return { open: [], handled: [], error: "אין חיבור למסד הנתונים." };
  const client = createAdminSupabaseClient() as unknown as Loose;
  try {
    const { data: lifecycle, error } = await client.from("trial_lifecycle").select("business_registration_id, subscription_id, owner_followup_at, followup_handled_at, followup_note").not("owner_followup_at", "is", null);
    if (error || !Array.isArray(lifecycle)) return { open: [], handled: [], error: "הרשימה עדיין לא זמינה: המיגרציה של תקופת הניסיון לא הוחלה." };
    if (lifecycle.length === 0) return { open: [], handled: [], error: null };

    const registrationIds = (lifecycle as Row[]).map((row) => String(row.business_registration_id));
    const subscriptionIds = (lifecycle as Row[]).map((row) => String(row.subscription_id));
    const [registrations, subscriptions, cards] = await Promise.all([
      client.from("business_registrations").select("id, business_name, contact_name, phone, email").in("id", registrationIds),
      client.from("business_subscriptions").select("id, status, plan_id, billing_interval, price_amount_ils, trial_ends_at").in("id", subscriptionIds),
      client.from("billing_payment_methods").select("business_registration_id").in("business_registration_id", registrationIds),
    ]);
    const byId = (result: { data: unknown }) => new Map(((Array.isArray(result.data) ? result.data : []) as Row[]).map((row) => [String(row.id ?? row.business_registration_id), row]));
    const regs = byId(registrations);
    const subs = byId(subscriptions);
    const withCard = byId(cards);

    const rows: FollowupSourceRow[] = (lifecycle as Row[]).map((life) => {
      const reg = regs.get(String(life.business_registration_id)) ?? {};
      const sub = subs.get(String(life.subscription_id)) ?? {};
      return {
        business_registration_id: String(life.business_registration_id),
        owner_followup_at: str(life.owner_followup_at),
        followup_handled_at: str(life.followup_handled_at),
        followup_note: str(life.followup_note),
        business_name: str(reg.business_name),
        contact_name: str(reg.contact_name),
        phone: str(reg.phone),
        email: str(reg.email),
        plan_id: str(sub.plan_id),
        billing_interval: str(sub.billing_interval),
        price_amount_ils: typeof sub.price_amount_ils === "number" ? sub.price_amount_ils : null,
        trial_ends_at: str(sub.trial_ends_at),
        subscription_status: str(sub.status),
        has_card: withCard.has(String(life.business_registration_id)),
      };
    });
    return { ...buildFollowupList(rows, now), error: null };
  } catch {
    return { open: [], handled: [], error: "לא הצלחנו לטעון את הרשימה כרגע." };
  }
}
