import "server-only";
import { createPublicSupabaseClient } from "@/lib/supabase/public-client";

/**
 * How many approved businesses the public directory lists — used only for the homepage numbers band.
 * Read-only head count through the same public client/view as getFeaturedApprovedBusinesses (RLS limits
 * it to approved rows anyway). Never throws: on any failure it returns null and the band hides that number.
 */
export async function countApprovedBusinesses(): Promise<number | null> {
  try {
    const supabase = createPublicSupabaseClient();
    const { count, error } = await supabase
      .from("public_business_listings")
      .select("id", { count: "exact", head: true })
      .eq("status", "approved");
    if (error) {
      console.error("[countApprovedBusinesses] failed:", error.message);
      return null;
    }
    return count ?? null;
  } catch (error) {
    console.error("[countApprovedBusinesses] failed:", error);
    return null;
  }
}
