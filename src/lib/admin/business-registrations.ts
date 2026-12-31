import "server-only";
import { createAdminSupabaseClient } from "@/lib/supabase/admin-client";
import { generateManagementToken, hashManagementToken } from "@/utils/management-token";
import type { BusinessRegistrationRow, BusinessRegistrationStatus } from "@/types/business-registration";
import type { BusinessSubscriptionRow } from "@/types/subscription";
import { NEW_BUSINESS_DAYS } from "@/utils/is-new-business";

export async function listAllRegistrations(): Promise<BusinessRegistrationRow[]> {
  const supabase = createAdminSupabaseClient();
  const { data, error } = await supabase.from("business_registrations").select("*").order("created_at", { ascending: false });
  if (error) throw new Error(error.message);
  return data ?? [];
}

export async function listPendingRegistrations(limit?: number): Promise<BusinessRegistrationRow[]> {
  const supabase = createAdminSupabaseClient();
  let query = supabase.from("business_registrations").select("*").eq("status", "pending").order("created_at", { ascending: false });
  if (limit) query = query.limit(limit);
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return data ?? [];
}

export async function countPendingRegistrations(): Promise<number> {
  const supabase = createAdminSupabaseClient();
  const { count, error } = await supabase.from("business_registrations").select("*", { count: "exact", head: true }).eq("status", "pending");
  if (error) throw new Error(error.message);
  return count ?? 0;
}

/** "New" = registered in the last NEW_BUSINESS_DAYS (and not rejected), plus anything still waiting for approval. */
function newRegistrationsFilter(now: Date = new Date()): string {
  const since = new Date(now.getTime() - NEW_BUSINESS_DAYS * 24 * 60 * 60 * 1000).toISOString();
  return `status.eq.pending,and(status.neq.rejected,created_at.gte.${since})`;
}

export async function listNewRegistrations(limit?: number): Promise<BusinessRegistrationRow[]> {
  const supabase = createAdminSupabaseClient();
  let query = supabase.from("business_registrations").select("*").or(newRegistrationsFilter()).order("created_at", { ascending: false });
  if (limit) query = query.limit(limit);
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return data ?? [];
}

export async function countNewRegistrations(): Promise<number> {
  const supabase = createAdminSupabaseClient();
  const { count, error } = await supabase.from("business_registrations").select("*", { count: "exact", head: true }).or(newRegistrationsFilter());
  if (error) throw new Error(error.message);
  return count ?? 0;
}

export async function countApprovedRegistrations(): Promise<number> {
  const supabase = createAdminSupabaseClient();
  const { count, error } = await supabase.from("business_registrations").select("*", { count: "exact", head: true }).eq("status", "approved");
  if (error) throw new Error(error.message);
  return count ?? 0;
}

export async function getRegistrationById(id: string): Promise<BusinessRegistrationRow | null> {
  const supabase = createAdminSupabaseClient();
  const { data, error } = await supabase.from("business_registrations").select("*").eq("id", id).maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

export async function updateRegistrationStatus(
  id: string,
  status: BusinessRegistrationStatus,
  extra: { rejection_reason?: string | null } = {},
): Promise<void> {
  const supabase = createAdminSupabaseClient();
  const { error } = await supabase
    .from("business_registrations")
    .update({ status, reviewed_at: new Date().toISOString(), ...extra })
    .eq("id", id);
  if (error) throw new Error(error.message);
}

/** The fields an admin is allowed to correct after submission — never status/plan/consents/trial fields, which have their own dedicated, audited flows. */
export type BusinessRegistrationEditableFields = Partial<
  Pick<
    BusinessRegistrationRow,
    | "business_name"
    | "category_id"
    | "description"
    | "short_description"
    | "contact_name"
    | "phone"
    | "whatsapp_phone"
    | "email"
    | "website_url"
    | "address"
    | "service_area"
    | "featured"
    | "verified"
    | "cover_image"
  >
>;

export async function updateRegistrationFields(id: string, fields: BusinessRegistrationEditableFields): Promise<BusinessRegistrationRow> {
  const supabase = createAdminSupabaseClient();
  const { data, error } = await supabase.from("business_registrations").update(fields).eq("id", id).select("*").single();
  if (error) throw new Error(error.message);
  return data;
}

/**
 * The one dedicated write path for active_plan_id — deliberately separate from
 * updateRegistrationFields (whose doc comment already excludes plan/status/consent/trial fields,
 * "which have their own dedicated, audited flows"). Only ever called from
 * changeBusinessPlanAction, which is the single place that validates admin auth + records the
 * audit log for this specific change.
 */
export async function updateRegistrationActivePlan(id: string, activePlanId: "basic" | "plus" | "premium"): Promise<void> {
  const supabase = createAdminSupabaseClient();
  const { error } = await supabase.from("business_registrations").update({ active_plan_id: activePlanId }).eq("id", id);
  if (error) throw new Error(error.message);
}

/**
 * The one dedicated write path for dashboard_access_consent — deliberately separate from
 * updateRegistrationFields (never touches consent fields). Exists because this consent is
 * normally only ever given once, by the business owner themself, while submitting the Premium
 * registration wizard — a business that reached Premium some other way (e.g. an admin manually
 * raised its active plan) has no way to have ever set it. This lets an admin record it manually
 * after confirming consent with the owner through another channel (phone/email); every call is
 * audited by setBusinessDashboardAccessConsentAction, which is the only caller.
 */
export async function updateRegistrationDashboardAccessConsent(id: string, granted: boolean): Promise<void> {
  const supabase = createAdminSupabaseClient();
  const { error } = await supabase.from("business_registrations").update({ dashboard_access_consent: granted }).eq("id", id);
  if (error) throw new Error(error.message);
}

/**
 * The one dedicated write path for slug — deliberately separate from updateRegistrationFields,
 * same reasoning as updateRegistrationActivePlan: only ever called from changeBusinessSlugAction,
 * which validates the new slug, records the redirect + audit log. Lets a Postgres unique-violation
 * (23505, "this slug is already taken by another business") surface to the caller untouched.
 */
export async function updateRegistrationSlug(id: string, slug: string): Promise<void> {
  const supabase = createAdminSupabaseClient();
  const { error } = await supabase.from("business_registrations").update({ slug }).eq("id", id);
  if (error) throw error;
}

/**
 * Issues a brand-new self-edit management token for a business, invalidating whatever it had
 * before (an old link stops working the instant this runs — its hash is overwritten, not kept
 * alongside). Deliberately does NOT check eligibility itself (see business-management-access.ts) —
 * the caller (rotateBusinessManagementLinkAction) is responsible for that, so this stays a plain,
 * unconditional write, matching rotateMarketplaceManagementToken's shape.
 */
export async function rotateBusinessManagementToken(id: string): Promise<{ rawToken: string; registration: BusinessRegistrationRow }> {
  const supabase = createAdminSupabaseClient();
  const rawToken = generateManagementToken();
  const { data, error } = await supabase
    .from("business_registrations")
    .update({
      management_token_hash: hashManagementToken(rawToken),
      management_token_created_at: new Date().toISOString(),
      management_token_last_used_at: null,
    })
    .eq("id", id)
    .select("*")
    .single();
  if (error) throw new Error(error.message);
  return { rawToken, registration: data };
}

/** FK constraints on subscriptions/events-log/notifications all cascade on delete; analytics rows keep their history with business_id set to null. */
export async function deleteRegistration(id: string): Promise<void> {
  const supabase = createAdminSupabaseClient();
  const { error } = await supabase.from("business_registrations").delete().eq("id", id);
  if (error) throw new Error(error.message);
}

/**
 * The one write path for the pilot mark (business_registrations.offer_code + the running trial's dates), done atomically in the database by
 * set_business_pilot (supabase/pending-migrations/20261231000000_pilot_group.sql). Returns the function's result code.
 */
export async function setRegistrationPilot(id: string, pilot: boolean): Promise<string> {
  // the function is not in the generated database types until the migration is applied
  const supabase = createAdminSupabaseClient() as unknown as {
    rpc: (name: string, args: Record<string, unknown>) => PromiseLike<{ data: string | null; error: { message: string } | null }>;
  };
  const { data, error } = await supabase.rpc("set_business_pilot", { p_registration_id: id, p_pilot: pilot });
  if (error) throw new Error(error.message);
  return data ?? "unknown";
}

/** Admin-only switch for sandbox billing tests (see lib/payme/flow-access.ts). Callers: changeBusinessBillingTestAction, which also writes the audit log. */
export async function updateRegistrationBillingTest(id: string, enabled: boolean): Promise<void> {
  const supabase = createAdminSupabaseClient();
  const { error } = await supabase.from("business_registrations").update({ billing_test_enabled: enabled }).eq("id", id);
  if (error) throw new Error(error.message);
}

/** The raw subscription row for a business (null before a trial was ever activated) — the source of the frozen offer/trial snapshot shown to admins. */
export async function getRegistrationSubscriptionRow(registrationId: string): Promise<BusinessSubscriptionRow | null> {
  const supabase = createAdminSupabaseClient();
  const { data, error } = await supabase.from("business_subscriptions").select("*").eq("business_registration_id", registrationId).maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}
