import "server-only";
import { getPaymentProvider } from "@/lib/payments/get-payment-provider";
import { getSumitConfig } from "@/lib/sumit/config";
import { createAdminSupabaseClient } from "@/lib/supabase/admin-client";
import { noticesPerRun, sendTransactionalNotice } from "@/lib/email/transactional-sender";
import { getSiteOrigin } from "@/utils/site-origin";
import { createSupabaseBillingStore } from "./supabase-billing-store";
import { createSupabaseCustomerStore } from "./supabase-customer-store";
import type { EndpointDeps } from "./billing-endpoint";
import { deletePurgedBusinessMedia } from "@/repositories/purged-media-cleanup";

/** Wires the scheduler endpoint to the real store and the real provider. Nothing here runs by itself: see billing-endpoint.ts for the two switches. */
export function productionEndpointDeps(): EndpointDeps {
  return {
    env: { BILLING_RUNNER_ENABLED: process.env.BILLING_RUNNER_ENABLED, BILLING_RUNNER_SECRET: process.env.BILLING_RUNNER_SECRET },
    getStore: () => createSupabaseBillingStore(),
    getProvider: () => {
      try {
        return getPaymentProvider();
      } catch {
        return null; // not configured: the endpoint answers 503 and charges nothing
      }
    },
    getEnvironment: () => (getSumitConfig()?.environment === "production" ? "production" : "test"),
    now: () => new Date(),
    newRunId: () => globalThis.crypto.randomUUID(),
    // Off unless switched on on purpose: deleting files cannot be undone.
    getMediaCleanup: () => (process.env.TRIAL_MEDIA_CLEANUP_ENABLED === "true" ? () => deletePurgedBusinessMedia() : null),
    getNotices: () => ({
      store: createSupabaseCustomerStore(),
      siteOrigin: getSiteOrigin(),
      send: (message) => sendTransactionalNotice(message),
      limit: noticesPerRun(process.env),
      portalOwnerEmail: process.env.PORTAL_OWNER_NOTIFICATION_EMAIL?.trim() || null,
      resolveEmail: async (ownerId) => {
        const { data } = await createAdminSupabaseClient().auth.admin.getUserById(ownerId);
        return data.user?.email ?? null;
      },
    }),
  };
}
