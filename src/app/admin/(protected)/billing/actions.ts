"use server";

import { revalidatePath } from "next/cache";
import { getAdminId, isAdminAuthenticated } from "@/lib/admin-session";
import { isSupabaseAdminConfigured } from "@/lib/supabase/admin-client";
import { getPaymentProvider } from "@/lib/payments/get-payment-provider";
import { createSupabaseBillingStore } from "@/lib/billing/supabase-billing-store";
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

export async function releaseAttemptAction(_previous: BillingActionState, formData: FormData): Promise<BillingActionState> {
  const adminId = await requireAdmin();
  const result = await abandonAttemptNothingCharged({ store: createSupabaseBillingStore(), attemptId: text(formData, "attemptId"), adminId, note: text(formData, "note") });
  revalidatePath("/admin/billing");
  return result;
}
