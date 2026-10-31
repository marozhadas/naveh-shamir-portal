"use server";

import { revalidatePath } from "next/cache";
import { getAdminId, isAdminAuthenticated } from "@/lib/admin-session";
import { isSupabaseAdminConfigured } from "@/lib/supabase/admin-client";
import { getPaymentProvider } from "@/lib/payments/get-payment-provider";
import { createSupabaseBillingStore } from "@/lib/billing/supabase-billing-store";
import { createSupabaseCustomerStore } from "@/lib/billing/supabase-customer-store";
import type { NoticeResolution } from "@/lib/billing/customer-store";
import { abandonAttemptNothingCharged, confirmPaymentRecorded, reconcileAttemptNow, type ActionResult } from "@/lib/billing/attention-actions";

/**
 * The admin's actions on an unresolved (uncertain) charge. None of them charges anything. The admin check is the first thing each one
 * does, on the server; the rules (proof, documentation, who) are in lib/billing/attention-actions.ts and again in the database.
 */

export type BillingActionState = ActionResult | null;

async function requireAdmin(): Promise<string> {
  if (!(await isAdminAuthenticated())) throw new Error("Not authenticated.");
  if (!isSupabaseAdminConfigured()) throw new Error("Supabase admin access is not configured.");
  return getAdminId();
}

const text = (formData: FormData, name: string) => {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
};

export async function reconcileAttemptAction(_previous: BillingActionState, formData: FormData): Promise<BillingActionState> {
  await requireAdmin();
  let provider;
  try {
    provider = getPaymentProvider();
  } catch {
    return { ok: false, message: "ספק הסליקה אינו מוגדר, ולכן אי אפשר להריץ התאמה." };
  }
  const result = await reconcileAttemptNow({ store: createSupabaseBillingStore(), provider, now: () => new Date(), attemptId: text(formData, "attemptId") });
  revalidatePath("/admin/billing");
  return result;
}

export async function recordPaymentAction(_previous: BillingActionState, formData: FormData): Promise<BillingActionState> {
  const adminId = await requireAdmin();
  const result = await confirmPaymentRecorded({
    store: createSupabaseBillingStore(),
    now: () => new Date(),
    attemptId: text(formData, "attemptId"),
    adminId,
    note: text(formData, "note"),
    manualEvidence: formData.get("manualEvidence") === "on",
    manualPaymentId: text(formData, "manualPaymentId") || null,
  });
  revalidatePath("/admin/billing");
  return result;
}

const NOTICE_ACTIONS: NoticeResolution[] = ["sent", "resend", "abandon"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A customer notice whose delivery is uncertain (or that failed five times) is resolved only by a person, with a note: they verified the
 * customer got it, they knowingly accept a second copy (the provider can no longer deduplicate after 24 hours), or they give it up.
 * Nothing here sends an email: a "resend" only puts the notice back in the outbox, and the outbox sends nothing while EMAIL_NOTICES_ENABLED is off.
 */
export async function resolveNoticeAction(_previous: BillingActionState, formData: FormData): Promise<BillingActionState> {
  const adminId = await requireAdmin();
  const id = text(formData, "noticeId");
  const action = text(formData, "action") as NoticeResolution;
  const note = text(formData, "note").trim();
  if (!UUID.test(id) || !UUID.test(adminId) || !NOTICE_ACTIONS.includes(action)) return { ok: false, message: "הבקשה אינה תקינה." };
  if (note.length < 10) return { ok: false, message: "יש לכתוב הערה של לפחות 10 תווים." };
  try {
    await createSupabaseCustomerStore().resolveNotice({ id, action, resolvedBy: adminId, note });
  } catch (error) {
    return { ok: false, message: `הטיפול נכשל: ${error instanceof Error ? error.message : "שגיאה"}` };
  }
  revalidatePath("/admin/billing");
  return { ok: true, message: action === "sent" ? "נרשם שההודעה נמסרה." : action === "resend" ? "ההודעה הוחזרה לתור (ותישלח רק כשמתג שליחת ההודעות מופעל)." : "ההודעה בוטלה." };
}

export async function releaseAttemptAction(_previous: BillingActionState, formData: FormData): Promise<BillingActionState> {
  const adminId = await requireAdmin();
  const result = await abandonAttemptNothingCharged({ store: createSupabaseBillingStore(), attemptId: text(formData, "attemptId"), adminId, note: text(formData, "note") });
  revalidatePath("/admin/billing");
  return result;
}
