"use server";

import { revalidatePath } from "next/cache";
import { getAdminId, isAdminAuthenticated } from "@/lib/admin-session";
import { createAdminSupabaseClient, isSupabaseAdminConfigured } from "@/lib/supabase/admin-client";

export type FollowupActionState = { ok: boolean; message: string } | null;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The portal owner marks a "to contact" row as handled, with an optional note. It changes nothing else: no email, no subscription. */
export async function markFollowupHandledAction(_previous: FollowupActionState, formData: FormData): Promise<FollowupActionState> {
  if (!(await isAdminAuthenticated())) throw new Error("Not authenticated.");
  if (!isSupabaseAdminConfigured()) return { ok: false, message: "אין חיבור למסד הנתונים." };
  const adminId = await getAdminId();
  const registrationId = formData.get("registrationId");
  const note = formData.get("note");
  if (typeof registrationId !== "string" || !UUID_PATTERN.test(registrationId)) return { ok: false, message: "הרשומה לא נמצאה." };

  const client = createAdminSupabaseClient() as unknown as { rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { message: string } | null }> };
  const { data, error } = await client.rpc("mark_trial_followup_handled", { p_registration_id: registrationId, p_admin_id: adminId, p_note: typeof note === "string" ? note.slice(0, 500) : null });
  if (error) return { ok: false, message: "השמירה נכשלה. נסו שוב בעוד רגע." };
  revalidatePath("/admin/trial-followups");
  return data === true ? { ok: true, message: "סומן כטופל." } : { ok: false, message: "הרשומה כבר סומנה כטופלה." };
}
