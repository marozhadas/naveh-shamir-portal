import "server-only";
import { getPaymentProvider } from "@/lib/payments/get-payment-provider";
import { getSumitConfig } from "@/lib/sumit/config";
import { createSupabaseBillingStore } from "./supabase-billing-store";
import type { EndpointDeps } from "./billing-endpoint";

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
  };
}
