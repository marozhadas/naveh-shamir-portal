import "server-only";
import type { SubscriptionStatus } from "@/types/subscription";
import { describeCustomerBilling, type RecoveryState } from "@/domain/billing/customer-billing-view";
import { getSumitRegistrationPayment } from "@/lib/sumit/registration-access";
import { createSupabaseBillingStore } from "./supabase-billing-store";
import { createSupabaseCustomerStore } from "./supabase-customer-store";
import { formatAgorotLabel } from "./format-agorot";

/**
 * What the SUMIT billing panel of "המנוי שלי" shows, as plain JSON for the browser. Read only. It never contains a token, a customer id
 * or a card number - only the last four digits of the mask. It is null (and the page stays exactly as it was) when the subscription is
 * not a SUMIT one, or while the billing migrations are not applied.
 */
export type SumitBillingPanelData = {
  registrationId: string;
  status: SubscriptionStatus;
  cardLast4: string | null;
  canUpdateCard: boolean;
  canCancel: boolean;
  recovery: RecoveryState;
  /** The amount a resume would charge, formatted, when the page can offer it. */
  resumeAmountLabel: string | null;
  accessUntilIfCanceled: string | null;
  nextChargeAt: string | null;
  graceEndsAt: string | null;
  canceled: boolean;
  /** Present only for the allow-listed test owner: the public values the card form needs. */
  cardForm: { companyId: number; apiPublicKey: string } | null;
};

const iso = (date: Date | null) => (date ? date.toISOString() : null);

export async function loadSumitBillingPanel(input: { registrationId: string; ownerId: string; email: string | null | undefined; now?: Date }): Promise<SumitBillingPanelData | null> {
  try {
    const customers = createSupabaseCustomerStore();
    const ctx = await customers.getResumeContext(input.registrationId, input.ownerId);
    if (!ctx) return null;
    const settings = await createSupabaseBillingStore().getSettings();
    const view = describeCustomerBilling({ subscription: ctx, billingEnabled: settings.automaticBillingEnabled, pilotOnly: settings.pilotOnly, maxChargeAgorot: settings.maxAmountAgorot, now: input.now ?? new Date() });
    const payment = getSumitRegistrationPayment(input.email);
    const digits = ctx.cardMask ? ctx.cardMask.replace(/\D/g, "") : "";
    return {
      registrationId: ctx.registrationId,
      status: ctx.status,
      cardLast4: digits.length >= 4 ? digits.slice(-4) : null,
      canUpdateCard: view.canUpdateCard,
      canCancel: view.canCancel,
      recovery: view.recovery,
      resumeAmountLabel: view.recovery.kind === "ready" ? formatAgorotLabel(view.recovery.amountAgorot) : null,
      accessUntilIfCanceled: iso(view.accessUntilIfCanceled),
      nextChargeAt: iso(view.nextChargeAt),
      graceEndsAt: iso(ctx.gracePeriodEndsAt),
      canceled: ctx.status === "canceled" || ctx.cancelAtPeriodEnd,
      cardForm: payment ? { companyId: payment.companyId, apiPublicKey: payment.apiPublicKey } : null,
    };
  } catch {
    // The billing migrations are not applied yet (or the database could not be read): the page shows nothing new instead of failing.
    return null;
  }
}
