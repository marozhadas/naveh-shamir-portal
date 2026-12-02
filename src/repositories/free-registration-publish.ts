import "server-only";
import { createAdminSupabaseClient, isSupabaseAdminConfigured } from "@/lib/supabase/admin-client";

/**
 * Business model of 2026-12-02: a registration to the FREE plan (the card listing only) goes live right away, with no admin approval.
 *
 * The row is inserted as "pending" first, exactly as before (the public client's RLS policy only allows "pending", and an anonymous visitor
 * has no other way in). This then flips THAT row to "approved" with the service role - only while it is still pending AND on the free plan,
 * so it can never publish a paid-plan registration (those start through activateNoCardTrialAtRegistration), re-publish a business an admin
 * rejected or hid, or touch any other row. It sets no plan (active_plan_id stays "basic": the card listing is all the free plan shows) and
 * no badge. If it fails for any reason the business simply stays pending - the old behaviour, which an admin can still approve by hand.
 */
export type FreePublishClient = Pick<ReturnType<typeof createAdminSupabaseClient>, "from">;

export async function publishFreeRegistration(registrationId: string, deps: { admin?: FreePublishClient; now?: () => Date } = {}): Promise<boolean> {
  if (!deps.admin && !isSupabaseAdminConfigured()) return false;
  const admin = deps.admin ?? createAdminSupabaseClient();
  const { data, error } = await admin
    .from("business_registrations")
    .update({ status: "approved", reviewed_at: (deps.now?.() ?? new Date()).toISOString(), rejection_reason: null })
    .eq("id", registrationId)
    .eq("status", "pending")
    .eq("plan_tier", "free")
    .select("id");
  if (error) {
    console.error("[publishFreeRegistration] could not publish, the business stays pending:", error.message);
    return false;
  }
  return Array.isArray(data) && data.length === 1;
}
