import "server-only";
import { createAdminSupabaseClient, isSupabaseAdminConfigured } from "@/lib/supabase/admin-client";
import { PaymentProviderError, type PaymentProvider } from "@/domain/payments/payment-provider";
import { isPlausibleSumitToken } from "@/lib/sumit/token-shape";
import { decideContinueSubscription, type ContinueOption } from "@/domain/decide-continue-subscription";
import { resolveSumitProviderForOwner } from "@/repositories/sumit-payment-method-service";

/**
 * The "continue the subscription" page of the business model of 2026-12-02 (the link in the day-10 / day-14 / day-37 emails).
 *
 * It SAVES A CARD and hands the trial to the billing runner - it never charges anything itself:
 *   1) decideContinueSubscription on the owner's own business: only "in-trial" (no card yet) and "restorable" (dropped to free, content kept);
 *   2) provider.savePaymentMethod: create-or-find the SUMIT customer (by our registration id) and attach the card from the one-time token;
 *   3) record ONLY the SUMIT customer id, the payment-method id and the masked card in billing_payment_methods;
 *   4) attach_card_to_trial(): under row locks, in the trial -> first charge at its end; after the downgrade -> reopened, due at once.
 *      If the database refuses (a race: the content was deleted a second ago, the owner changed...), the card is removed at SUMIT again
 *      and our row is deleted, so nothing is left that could be charged.
 *
 * Who may use it: exactly who may use the SUMIT card step today (the approved TEST organization and SUMIT_TEST_EMAILS - see
 * lib/sumit/registration-access.ts). Opening it to every owner is the same separate, explicit change as for registration.
 * The token is used once and never stored, returned or logged (this module has no console calls on purpose).
 */

export type ContinueSubscriptionInput = {
  ownerId: string;
  ownerEmail: string | null | undefined;
  payer: { name: string; email?: string | null; phone?: string | null };
  singleUseToken: string;
};

export type ContinueSubscriptionResult =
  | { success: true; outcome: "continued-in-trial" | "reopened" }
  | { success: false; reason: "sumit-not-configured" | "invalid-input" | "no-business" | "not-eligible" | "rejected" | "provider-error" | "unknown-error" };

const CUSTOMER_ID_PATTERN = /^[0-9]{1,15}$/;

type Row = Record<string, unknown>;
/** The tables this service touches include PENDING ones (trial_lifecycle) that are not in the generated types yet. */
export type ContinueAdminClient = {
  from: (table: string) => any; // eslint-disable-line @typescript-eslint/no-explicit-any
  rpc: (fn: string, args: Row) => PromiseLike<{ data: unknown; error: { message: string } | null }>;
};

export type OwnerContinueState = { registrationId: string; businessName: string; planId: string | null; price: { amountIls: number; interval: "monthly" | "yearly" } | null; option: ContinueOption };

/** READ ONLY: the owner's business and what the page may offer. Picks the owner's business that has a no-card trial (a trial_lifecycle row). */
export async function getOwnerContinueState(ownerId: string, deps: { admin?: ContinueAdminClient; now?: () => Date } = {}): Promise<OwnerContinueState | null> {
  if (!ownerId || (!deps.admin && !isSupabaseAdminConfigured())) return null;
  const admin = deps.admin ?? (createAdminSupabaseClient() as unknown as ContinueAdminClient);
  const { data: registrations, error } = await admin.from("business_registrations").select("id, business_name, active_plan_id, status").eq("owner_id", ownerId);
  if (error || !Array.isArray(registrations)) return null;
  for (const registration of registrations as Row[]) {
    const registrationId = String(registration.id);
    const { data: lifecycle } = await admin.from("trial_lifecycle").select("subscription_id, content_purged_at, purge_due_at").eq("business_registration_id", registrationId).maybeSingle();
    if (!lifecycle) continue;
    const { data: subscription } = await admin.from("business_subscriptions").select("status, plan_id, trial_started_at, trial_ends_at, billing_interval, price_amount_ils").eq("id", lifecycle.subscription_id).maybeSingle();
    const { data: card } = await admin.from("billing_payment_methods").select("id").eq("business_registration_id", registrationId).maybeSingle();
    const option = decideContinueSubscription({
      subscription: subscription ? { status: String(subscription.status), trialStartedAt: subscription.trial_started_at ?? null, trialEndsAt: subscription.trial_ends_at ?? null } : null,
      activePlanId: String(registration.active_plan_id ?? "basic"),
      hasSavedCard: Boolean(card),
      lifecycle: { contentPurgedAt: lifecycle.content_purged_at ?? null, purgeDueAt: lifecycle.purge_due_at ?? null },
      now: deps.now?.() ?? new Date(),
    });
    const price =
      subscription && typeof subscription.price_amount_ils === "number" && (subscription.billing_interval === "monthly" || subscription.billing_interval === "yearly")
        ? { amountIls: subscription.price_amount_ils as number, interval: subscription.billing_interval as "monthly" | "yearly" }
        : null;
    return { registrationId, businessName: String(registration.business_name ?? ""), planId: subscription?.plan_id ?? null, price, option };
  }
  return null;
}

export async function continueSubscriptionWithSumitCard(
  input: ContinueSubscriptionInput,
  deps: { provider?: PaymentProvider; admin?: ContinueAdminClient; now?: () => Date } = {},
): Promise<ContinueSubscriptionResult> {
  const provider = resolveSumitProviderForOwner(input.ownerEmail, deps.provider);
  if (!provider || (!deps.admin && !isSupabaseAdminConfigured())) return { success: false, reason: "sumit-not-configured" };

  const payerName = input.payer.name.trim();
  if (!input.ownerId || !payerName || payerName.length > 120 || !isPlausibleSumitToken(input.singleUseToken)) return { success: false, reason: "invalid-input" };

  const admin = deps.admin ?? (createAdminSupabaseClient() as unknown as ContinueAdminClient);
  const state = await getOwnerContinueState(input.ownerId, { admin, now: deps.now });
  if (!state) return { success: false, reason: "no-business" };
  if (state.option.kind !== "in-trial" && state.option.kind !== "restorable") return { success: false, reason: "not-eligible" };

  let saved;
  try {
    saved = await provider.savePaymentMethod({
      externalCustomerId: state.registrationId,
      customer: { name: payerName, email: input.payer.email?.trim() || null, phone: input.payer.phone?.trim() || null },
      paymentToken: input.singleUseToken,
    });
  } catch (error) {
    return { success: false, reason: error instanceof PaymentProviderError && error.kind === "rejected" ? "rejected" : error instanceof PaymentProviderError && error.kind === "invalid-input" ? "invalid-input" : "provider-error" };
  }
  if (!CUSTOMER_ID_PATTERN.test(saved.customerId)) return { success: false, reason: "provider-error" };
  const paymentMethodId = saved.paymentMethodId && CUSTOMER_ID_PATTERN.test(saved.paymentMethodId) ? saved.paymentMethodId : null;

  const undo = async () => {
    await provider.removePaymentMethod(saved.customerId).catch(() => undefined);
    await admin.from("billing_payment_methods").delete().eq("business_registration_id", state.registrationId).eq("owner_id", input.ownerId);
  };

  const { error: saveError } = await admin.from("billing_payment_methods").upsert(
    {
      business_registration_id: state.registrationId,
      owner_id: input.ownerId,
      provider: "sumit",
      provider_token: null,
      provider_customer_id: saved.customerId,
      provider_payment_method_id: paymentMethodId,
      card_mask: saved.cardMask,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "business_registration_id" },
  );
  if (saveError) {
    await provider.removePaymentMethod(saved.customerId).catch(() => undefined);
    return { success: false, reason: "unknown-error" };
  }

  const { data: outcome, error: attachError } = await admin.rpc("attach_card_to_trial", { p_registration_id: state.registrationId, p_owner_id: input.ownerId });
  if (attachError || (outcome !== "continued-in-trial" && outcome !== "reopened")) {
    await undo();
    return { success: false, reason: attachError ? "unknown-error" : "not-eligible" };
  }
  return { success: true, outcome };
}
