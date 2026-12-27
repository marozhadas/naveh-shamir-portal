import "server-only";
import { createPublicSupabaseClient } from "@/lib/supabase/public-client";
import { PUBLIC_BUSINESS_COLUMNS, type PublicBusinessRow } from "@/lib/supabase/public-columns";
import { getListingAccessByBusinessId } from "@/domain/get-business-listing-access";
import { pickHomepagePromoted } from "@/domain/pick-homepage-promoted";
import { subscriptionRepository } from "@/repositories/mock-subscription-repository";
import { mapRegistrationToBusiness } from "@/utils/map-registration-to-business";
import { toBusinessId } from "@/utils/business-id";

/** Enough candidates for the daily rotation; the homepage only ever shows `limit` of them. */
const MAX_CANDIDATES = 60;

/**
 * The homepage's business section. Since the 2026-12-02 business model it is NOT an admin pick any
 * more: every PAYING Premium business is shown automatically (getBusinessListingAccess → isPromoted),
 * a Premium in its free trial is not, and when there are more than `limit` the order rotates daily
 * (pickHomepagePromoted). The name is kept so the homepage itself needs no change.
 *
 * Candidates are approved businesses whose live plan is Premium (RLS already restricts the anon
 * client to approved rows); whether each one is PAYING is decided from its subscription, read server
 * side. Never throws — an unreachable Supabase just means the section renders its empty state.
 */
export async function getFeaturedApprovedBusinesses(limit = 4): Promise<PublicBusinessRow[]> {
  try {
    const supabase = createPublicSupabaseClient();
    const { data, error } = await supabase
      .from("public_business_listings")
      .select(PUBLIC_BUSINESS_COLUMNS)
      .eq("status", "approved")
      .eq("active_plan_id", "premium")
      .order("id", { ascending: true })
      .limit(MAX_CANDIDATES);
    if (error) {
      console.error("[getFeaturedApprovedBusinesses] failed:", error.message);
      return [];
    }
    const rows = (data ?? []) as PublicBusinessRow[];
    const now = new Date();
    const accessByBusinessId = await getListingAccessByBusinessId(rows.map(mapRegistrationToBusiness), subscriptionRepository, now);
    const picked = pickHomepagePromoted(
      rows.map((row) => ({ businessId: toBusinessId(row.id), row })),
      accessByBusinessId,
      now,
      limit,
    );
    return picked.map((item) => item.row);
  } catch (error) {
    console.error("[getFeaturedApprovedBusinesses] failed:", error);
    return [];
  }
}
