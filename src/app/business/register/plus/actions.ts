"use server";

import { createAdminSupabaseClient, isSupabaseAdminConfigured } from "@/lib/supabase/admin-client";
import { getSupabaseSessionUser } from "@/lib/supabase/server-client";
import { registrationSlug } from "@/utils/registration-slug";
import { after } from "next/server";
import { activateNoCardTrialAtRegistration } from "@/repositories/no-card-trial-activation";
import { sendTrialWelcomeNowInProduction } from "@/lib/billing/send-welcome-now";
import { buildPrivacyConsentRecord } from "@/data/privacy-policy";
import { uploadBusinessMedia } from "@/repositories/business-media-service";
import { plusBusinessRegistrationSchema } from "./schema";
import type { PlusBusinessRegistrationInput } from "@/types/business-plus-registration";

export type UploadMediaActionState =
  | { success: true; url: string }
  | { success: false; message: string };

const UPLOAD_ERROR_MESSAGE: Record<string, string> = {
  "not-configured": "העלאת תמונות אינה זמינה כרגע. נסו שוב מאוחר יותר.",
  "invalid-type": "יש להעלות קובץ JPG, PNG או WebP בלבד.",
  "too-large": "התמונה גדולה מדי — עד 5MB לתמונה.",
  "upload-failed": "העלאת התמונה נכשלה. נסו שוב.",
};

/** Called once per image the wizard's media step uploads — not an admin action, but Plus/Premium registration now requires a signed-in account, so neither does this accept anonymous callers. */
export async function uploadBusinessMediaAction(
  registrationId: string,
  kind: "cover" | "gallery",
  formData: FormData,
): Promise<UploadMediaActionState> {
  if (!(await getSupabaseSessionUser())) return { success: false, message: "יש להתחבר כדי להעלות תמונות." };

  const file = formData.get("file");
  if (!(file instanceof File)) return { success: false, message: "לא נבחר קובץ." };

  const result = await uploadBusinessMedia(registrationId, kind, file);
  if (!result.success) return { success: false, message: UPLOAD_ERROR_MESSAGE[result.reason] };
  return { success: true, url: result.url };
}

export type SubmitPlusRegistrationState = {
  status: "idle" | "validation-error" | "server-error" | "auth-required" | "success";
  message?: string;
  fieldErrors?: Record<string, string[]>;
  /** Set on success: the id of the registration just created. */
  registrationId?: string;
  /** Set on success: whether the free trial really started (the business is live). False = saved as pending; an admin activates it. */
  trialStarted?: boolean;
  /** Set when trialStarted: when the trial ends (ISO). */
  trialEndsAt?: string;
};

const AUTH_REQUIRED_MESSAGE = "ההתחברות פגה. יש להתחבר מחדש — מומלץ בלשונית חדשה, כדי שהפרטים שמילאתם לא יאבדו — ואז לשלוח שוב.";
const GENERIC_SERVER_ERROR_MESSAGE = "לא הצלחנו לשמור את העסק כרגע. הפרטים שמילאת נשמרו, ואפשר לנסות שוב בעוד רגע.";

/**
 * The single insert path shared by /business/register/plus and /business/register/premium.
 * `planId` is always a fixed argument the caller passes (see submitPlusRegistrationAction /
 * submitPremiumRegistrationAction below) — the input's own `planId` field is discarded and
 * overwritten with it, so a POST crafted directly against this action can never register a
 * business under a different tier than the route it was submitted from.
 *
 * Business model of 2026-12-02: no card and no admin approval. The row is inserted as pending and
 * then, in the same request, activateNoCardTrialAtRegistration starts the free trial and publishes it
 * (status approved, active_plan_id = the plan). If that second step fails for any reason the business
 * simply stays pending - exactly the old state an admin can still approve - and the owner is told so.
 *
 * If the submitter is already signed in (Google, username/password, or magic link — any method),
 * their session is read server-side (never trusted from client input) and `owner_id` is set
 * directly on the new row. This is the PRIMARY ownership mechanism — not a fallback: without it, a
 * business registered while already authenticated would sit with no owner until the person
 * happened to sign in again through a method that re-triggers /auth/callback's email-match claim
 * (which password-sign-in never does), and would be invisible in their own dashboard in the
 * meantime. Anonymous registration remains fully supported — `sessionUser` is simply null then,
 * and the row is created exactly as before, to be claimed by email match on a later sign-in.
 */
async function submitExtendedBusinessRegistration(
  input: PlusBusinessRegistrationInput,
  planId: "plus" | "premium",
  /** Hidden field real visitors never fill; a bot that fills every field usually does. Silently pretends success instead of tipping the bot off. */
  honeypot?: string,
): Promise<SubmitPlusRegistrationState> {
  if (honeypot) return { status: "success" };

  // Plus/Premium registration requires a real signed-in account — and `owner_id` is written from THIS
  // server-side session only (never from client input, never inferred from an email match). The page
  // guard keeps signed-out visitors out of the wizard; this is the check a hand-crafted POST cannot skip.
  const sessionUser = await getSupabaseSessionUser();
  if (!sessionUser) return { status: "auth-required", message: AUTH_REQUIRED_MESSAGE };

  const result = plusBusinessRegistrationSchema.safeParse({
    ...input,
    planId,
    instagramUrl: input.socialLinks.instagramUrl ?? "",
    facebookUrl: input.socialLinks.facebookUrl ?? "",
    tiktokUrl: input.socialLinks.tiktokUrl ?? "",
  });

  if (!result.success) {
    return {
      status: "validation-error",
      message: "יש כמה פרטים שצריך לתקן",
      fieldErrors: result.error.flatten().fieldErrors,
    };
  }

  const values = result.data;
  // Service-role insert: the anon role's INSERT policy now requires owner_id IS NULL (so nobody can use
  // the public key to register a business under someone else), and this path always sets an owner.
  if (!isSupabaseAdminConfigured()) return { status: "server-error", message: GENERIC_SERVER_ERROR_MESSAGE };
  const supabase = createAdminSupabaseClient();
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const slug = registrationSlug(values.businessName, attempt);
    const { error } = await supabase.from("business_registrations").insert({
      id: values.registrationId,
      owner_id: sessionUser.id,
      slug,
      business_name: values.businessName,
      category_id: values.categoryIds[0],
      category_ids: values.categoryIds,
      business_type: values.businessType,
      description: values.fullDescription,
      short_description: values.shortDescription || null,
      contact_name: values.contactName,
      phone: values.contactPhone,
      whatsapp_phone: values.publicWhatsapp || null,
      email: values.contactEmail,
      public_phone: values.publicPhone,
      public_whatsapp: values.publicWhatsapp || null,
      public_email: values.publicEmail || null,
      website_url: values.websiteUrl || null,
      address: values.address || null,
      service_area: values.serviceArea || null,
      address_type: values.addressType,
      cover_image: values.coverImage,
      gallery: values.gallery,
      services: values.services,
      testimonials: values.testimonials.length > 0 ? values.testimonials : null,
      opening_hours: values.openingHours.length > 0 ? values.openingHours : null,
      social_links: {
        instagramUrl: values.instagramUrl || undefined,
        facebookUrl: values.facebookUrl || undefined,
        tiktokUrl: values.tiktokUrl || undefined,
      },
      promotion: values.promotion,
      plan_tier: values.planId,
      selected_billing_interval: values.billingInterval ?? "monthly",
      // Inserted inactive; activateNoCardTrialAtRegistration (below) flips it to the plan together with the trial.
      active_plan_id: "basic",
      trial_status: "not-started",
      publication_consent: values.publicationConsent,
      terms_accepted: values.termsAccepted,
      trial_consent: values.trialConsent,
      dashboard_access_consent: values.dashboardAccessConsent ?? false,
      status: "pending",
      featured: false,
      verified: false,
      // The schema above already refused the submission without the explicit privacy consent.
      ...buildPrivacyConsentRecord(),
    });

    if (!error) {
      const trial = await activateNoCardTrialAtRegistration(values.registrationId, sessionUser.id);
      if (!trial.success) {
        console.error("[submitExtendedBusinessRegistration] trial not started, business left pending:", trial.reason);
        return { status: "success", registrationId: values.registrationId, trialStarted: false };
      }
      // The welcome email goes out right now, after the response, so the owner does not wait for it. Best effort: if it fails the
      // notice stays in the outbox for the scheduled delivery, and the registration is unaffected.
      after(() => sendTrialWelcomeNowInProduction());
      return { status: "success", registrationId: values.registrationId, trialStarted: true, trialEndsAt: trial.trialEndsAt };
    }

    if (error.code === "23505") continue; // slug collision — retry with a suffixed slug
    console.error("[submitExtendedBusinessRegistration] insert failed:", error.code, error.message);
    return { status: "server-error", message: GENERIC_SERVER_ERROR_MESSAGE };
  }

  console.error("[submitExtendedBusinessRegistration] exhausted slug-collision retries");
  return { status: "server-error", message: GENERIC_SERVER_ERROR_MESSAGE };
}

/** Plus registration action, used by /business/register/plus. planId is pinned server-side. */
export async function submitPlusRegistrationAction(
  input: PlusBusinessRegistrationInput,
  honeypot?: string,
): Promise<SubmitPlusRegistrationState> {
  return submitExtendedBusinessRegistration(input, "plus", honeypot);
}

/** Premium registration action, used by /business/register/premium. planId is pinned server-side. */
export async function submitPremiumRegistrationAction(
  input: PlusBusinessRegistrationInput,
  honeypot?: string,
): Promise<SubmitPlusRegistrationState> {
  return submitExtendedBusinessRegistration(input, "premium", honeypot);
}
