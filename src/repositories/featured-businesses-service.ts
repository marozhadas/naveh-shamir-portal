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
 * The homepage's business section: every PAYING Premium business (getBusinessListingAccess → isPromoted), plus the
 * businesses the admin ticked "show on the homepage" (business_registrations.featured) in the places that are left.
 *
 * Candidates are approved businesses that are Premium or ticked (RLS already restricts the anon client to approved rows).
 * Never throws — an unreachable Supabase just means the section renders its empty state.
 */
export async function getFeaturedApprovedBusinesses(limit = 4): Promise<PublicBusinessRow[]> {
  try {
    const supabase = createPublicSupabaseClient();
    const { data, error } = await supabase
      .from("public_business_listings")
      .select(PUBLIC_BUSINESS_COLUMNS)
      .eq("status", "approved")
      .or("active_plan_id.eq.premium,featured.eq.true")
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
      rows.map((row) => ({ businessId: toBusinessId(row.id), featured: row.featured, row })),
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
