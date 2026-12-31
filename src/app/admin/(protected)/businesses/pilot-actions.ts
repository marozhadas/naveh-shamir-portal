"use server";

import { revalidatePath } from "next/cache";
import { getAdminId, isAdminAuthenticated } from "@/lib/admin-session";
import { isSupabaseAdminConfigured } from "@/lib/supabase/admin-client";
import { getRegistrationById, setRegistrationPilot, updateRegistrationFields } from "@/lib/admin/business-registrations";
import { recordAuditLog } from "@/lib/admin/audit-log";

const REFUSAL: Record<string, string> = {
  "not-found": "העסק לא נמצא.",
  paying: "לעסק הזה כבר יש מנוי שאינו בתקופת ניסיון, ולכן אי אפשר לשנות את ההטבה.",
  "too-late": "עברו יותר מחודשיים מההרשמה, אין ימים להוסיף.",
  "not-approved": "העסק לא מאושר, ולכן אי אפשר לפתוח לו מחדש את תקופת הניסיון.",
};

/** The only way a business enters or leaves the pilot group: admin only, applied atomically by the database, and audited. */
export async function setBusinessPilotAction(businessId: string, pilot: boolean): Promise<{ ok: boolean; message: string }> {
  if (!(await isAdminAuthenticated())) throw new Error("Not authenticated.");
  if (!isSupabaseAdminConfigured()) return { ok: false, message: "Supabase לא מוגדר." };
  if (typeof businessId !== "string" || !/^[0-9a-f-]{36}$/i.test(businessId) || typeof pilot !== "boolean") return { ok: false, message: "קלט לא תקין." };

  try {
    const registration = await getRegistrationById(businessId);
    if (!registration) return { ok: false, message: REFUSAL["not-found"] };
    const result = await setRegistrationPilot(businessId, pilot);
    if (result === "unchanged") return { ok: true, message: "" };
    if (result !== "saved" && result !== "reopened") return { ok: false, message: REFUSAL[result] ?? "לא הצלחנו לשמור." };

    await recordAuditLog({
      adminId: getAdminId(),
      action: pilot ? "business-pilot-assigned" : "business-pilot-removed",
      entityType: "business-registration",
      entityId: businessId,
      metadata: { businessName: registration.business_name, result },
    });
    revalidatePath("/admin", "layout");
    revalidatePath("/businesses", "layout");
    return { ok: true, message: result === "reopened" ? "נשמר. הניסיון והעמוד המלא נפתחו מחדש." : "נשמר" };
  } catch (error) {
    console.error("[setBusinessPilotAction] failed:", error);
    return { ok: false, message: "לא הצלחנו לשמור. ייתכן שעדכון המסד של הפיילוט עוד לא הופעל." };
  }
}

/** The manual homepage pick (business_registrations.featured): admin only, and audited. */
export async function setBusinessFeaturedAction(businessId: string, featured: boolean): Promise<{ ok: boolean; message: string }> {
  if (!(await isAdminAuthenticated())) throw new Error("Not authenticated.");
  if (!isSupabaseAdminConfigured()) return { ok: false, message: "Supabase לא מוגדר." };
  if (typeof businessId !== "string" || !/^[0-9a-f-]{36}$/i.test(businessId) || typeof featured !== "boolean") return { ok: false, message: "קלט לא תקין." };

  try {
    const registration = await updateRegistrationFields(businessId, { featured });
    await recordAuditLog({
      adminId: getAdminId(),
      action: "business-updated",
      entityType: "business-registration",
      entityId: businessId,
      metadata: { businessName: registration.business_name, featured },
    });
    revalidatePath("/");
    revalidatePath("/admin", "layout");
    return { ok: true, message: "" };
  } catch (error) {
    console.error("[setBusinessFeaturedAction] failed:", error);
    return { ok: false, message: "לא הצלחנו לשמור." };
  }
}
