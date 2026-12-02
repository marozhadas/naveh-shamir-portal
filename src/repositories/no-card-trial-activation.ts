import "server-only";
import { createAdminSupabaseClient, isSupabaseAdminConfigured } from "@/lib/supabase/admin-client";
import { mapSubscriptionRowToBusinessSubscription } from "@/utils/map-subscription-row";
import { isValidBusinessSlug } from "@/utils/business-slug";
import { buildTrialPlan } from "@/domain/build-trial-plan";
import type { BusinessSubscription } from "@/types/subscription";
import type { OfferCode } from "@/data/subscription-offers";

/**
 * The business model of 2026-12-02: a Plus / Premium registration takes NO card and needs NO admin
 * approval. Right after the owner submits the registration, this starts the free trial and publishes the
 * business - and nothing else:
 *
 *   - NO payment provider call (this module imports none), NO charge, NO card;
 *   - the subscription row is local: status "trialing", payment_provider = NULL, next_billing_at = NULL.
 *     A NULL provider is exactly what the hourly database job (expire_due_trials) already treats as "not the
 *     billing runner's": at trial_ends_at it sets the subscription to "expired" and the business back to
 *     active_plan_id = "basic" (only the card listing shows; the content is kept, hidden). That IS the day-14
 *     downgrade. If the owner saves a card through the day-10 payment link first, the card flow takes over
 *     the same row (provider "sumit") and the first charge is due at trial_ends_at;
 *   - the trial length comes from the offer stored on the row (launch_standard = 14 days), via buildTrialPlan
 *     (the same rules as the other trial paths, without PayMe), and is snapshotted on the subscription.
 *
 * Who may start it: only the owner of the row (`ownerId` comes from the server-side session of the person
 * who just registered, never from the browser), only while the row is still pending, only with a valid
 * English slug, and only once per business (UNIQUE(business_registration_id) on subscriptions decides a race).
 * The registration is flipped to approved with a guard on status = "pending"; if that fails the subscription
 * row written here is removed again - never a half-published business.
 */

const UNIQUE_VIOLATION = "23505";

export type ActivateNoCardTrialResult =
  | { success: true; subscription: BusinessSubscription; offerCode: OfferCode; trialDays: number; trialEndsAt: string }
  | { success: false; reason: "not-found" | "not-owner" | "not-pending" | "invalid-slug" | "invalid-plan" | "already-exists" | "approve-failed" | "unknown-error" };

/** The database client the activation writes through. Injectable so a test can hand it a fake. */
export type NoCardTrialAdminClient = Pick<ReturnType<typeof createAdminSupabaseClient>, "from">;

export async function activateNoCardTrialAtRegistration(
  registrationId: string,
  ownerId: string,
  deps: { admin?: NoCardTrialAdminClient; now?: () => Date } = {},
): Promise<ActivateNoCardTrialResult> {
  if (!deps.admin && !isSupabaseAdminConfigured()) return { success: false, reason: "unknown-error" };
  const admin = deps.admin ?? createAdminSupabaseClient();
  const now = deps.now?.() ?? new Date();

  const { data: registration, error: readError } = await admin
    .from("business_registrations")
    .select("id, status, slug, owner_id, plan_tier, selected_billing_interval, offer_code")
    .eq("id", registrationId)
    .maybeSingle();
  if (readError) return { success: false, reason: "unknown-error" };
  if (!registration) return { success: false, reason: "not-found" };
  if (!ownerId || registration.owner_id !== ownerId) return { success: false, reason: "not-owner" };
  if (registration.status !== "pending") return { success: false, reason: "not-pending" };
  if (!isValidBusinessSlug(registration.slug)) return { success: false, reason: "invalid-slug" };

  const built = buildTrialPlan(registration, now);
  if (!built.ok) return { success: false, reason: "invalid-plan" };
  const { plan } = built;

  const { data: inserted, error: insertError } = await admin
    .from("business_subscriptions")
    .insert({
      business_registration_id: registrationId,
      owner_id: ownerId,
      plan_id: plan.planId,
      status: "trialing",
      trial_started_at: plan.trialStartedAt,
      trial_ends_at: plan.trialEndsAt,
      offer_code: plan.offerCode,
      trial_days: plan.trialDays,
      cancel_at_period_end: false,
      billing_interval: plan.snapshot.billingInterval,
      price_amount_ils: plan.snapshot.amountIls,
      price_version: plan.snapshot.priceVersion,
      is_launch_price: plan.snapshot.isLaunchPrice,
      payment_provider: null,
      provider_subscription_id: null,
      next_billing_at: null,
    })
    .select()
    .single();
  if (insertError || !inserted) {
    return { success: false, reason: insertError?.code === UNIQUE_VIOLATION ? "already-exists" : "unknown-error" };
  }

  const { data: approved, error: approveError } = await admin
    .from("business_registrations")
    .update({ active_plan_id: plan.planId, status: "approved", reviewed_at: now.toISOString(), rejection_reason: null })
    .eq("id", registrationId)
    .eq("status", "pending")
    .select("id");
  if (approveError || !approved || approved.length !== 1) {
    await admin.from("business_subscriptions").delete().eq("id", inserted.id);
    return { success: false, reason: "approve-failed" };
  }

  await admin.from("business_events_log").insert({
    business_registration_id: registrationId,
    event_type: "trial_started",
    actor_id: ownerId,
    metadata: {
      planId: plan.planId,
      billingInterval: plan.snapshot.billingInterval,
      priceAmountIls: plan.snapshot.amountIls,
      priceVersion: plan.snapshot.priceVersion,
      offerCode: plan.offerCode,
      trialDays: plan.trialDays,
      trialEndsAt: plan.trialEndsAt,
      startedAtRegistration: true,
      noCard: true,
    },
  });

  // Opts this trial into the lifecycle job (emails on days 0/10/14/37, purge on day 44 - run_trial_lifecycle). Best effort: the trial
  // and the business already stand; a missing row only means no lifecycle emails / purge for this business, and is logged loudly.
  // trial_lifecycle comes from a PENDING migration (20261202000000_trial_lifecycle.sql) and is not in the generated database types yet.
  const untyped = admin as unknown as { from: (table: string) => { insert: (row: Record<string, unknown>) => PromiseLike<{ error: { message: string } | null }> } };
  const { error: lifecycleError } = await untyped.from("trial_lifecycle").insert({ business_registration_id: registrationId, subscription_id: inserted.id });
  if (lifecycleError) console.error("[activateNoCardTrialAtRegistration] trial_lifecycle row not written - this trial gets no lifecycle emails:", lifecycleError.message);

  return { success: true, subscription: mapSubscriptionRowToBusinessSubscription(inserted), offerCode: plan.offerCode, trialDays: plan.trialDays, trialEndsAt: plan.trialEndsAt };
}
