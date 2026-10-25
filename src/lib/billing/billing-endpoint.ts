import { timingSafeEqual } from "node:crypto";
import type { PaymentProvider } from "@/domain/payments/payment-provider";
import type { BillingStore } from "./billing-store";
import { runDueCharges, sweepAndEscalate } from "./charge-runner";
import { reconcileOpenAttempts } from "./reconcile";

/**
 * The scheduler endpoint (POST /api/billing/run). It is DISABLED by default and NOT connected to any schedule (no cron entry exists):
 * a run happens only when someone calls it with the secret, after two independent switches were turned on on purpose -
 *   1. the environment switch BILLING_RUNNER_ENABLED = "true" (unset = the route does not exist),
 *   2. the database switch billing_settings.automatic_billing_enabled (default off; the runner does nothing while it is off).
 * Authorisation is checked on the server before anything else is read or constructed: a missing or wrong bearer secret, a disabled
 * endpoint, a secret that is too short and any method other than POST all answer a plain 404 with no body - the route must look as if it
 * did not exist. Only counts are returned, never secrets, ids or customer data.
 *
 * What one call does, in order: marks stale claims as uncertain and escalates old uncertain attempts (bookkeeping), reconciles uncertain
 * attempts (read-only towards the provider), then runs the due charges (one charge per subscription, never a retry).
 */

export const MIN_SECRET_LENGTH = 32;

export type EndpointEnv = { BILLING_RUNNER_ENABLED?: string; BILLING_RUNNER_SECRET?: string };

export type EndpointDeps = {
  env: EndpointEnv;
  getStore: () => BillingStore;
  /** Throws (or returns null) when the payment provider is not configured. Called only AFTER authorisation. */
  getProvider: () => PaymentProvider | null;
  getEnvironment: () => "test" | "production";
  now: () => Date;
  newRunId: () => string;
};

const notFound = () => new Response(null, { status: 404 });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

function secretMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function isRunnerEnabled(env: EndpointEnv): boolean {
  return env.BILLING_RUNNER_ENABLED === "true" && typeof env.BILLING_RUNNER_SECRET === "string" && env.BILLING_RUNNER_SECRET.length >= MIN_SECRET_LENGTH;
}

export async function handleBillingRun(request: Request, deps: EndpointDeps): Promise<Response> {
  if (request.method !== "POST") return notFound();
  if (!isRunnerEnabled(deps.env)) return notFound();
  const header = request.headers.get("authorization") ?? "";
  const provided = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  if (!provided || !secretMatches(provided, deps.env.BILLING_RUNNER_SECRET as string)) return notFound();

  let provider: PaymentProvider | null;
  try {
    provider = deps.getProvider();
  } catch {
    provider = null;
  }
  if (!provider) return json({ ok: false, reason: "provider-not-configured" }, 503);

  const store = deps.getStore();
  try {
    const maintenance = await sweepAndEscalate(store);
    const reconciliation = await reconcileOpenAttempts({ store, provider, now: deps.now });
    const run = await runDueCharges({ store, provider, now: deps.now, environment: deps.getEnvironment(), runId: deps.newRunId() });
    return json({ ok: true, maintenance, reconciliation, run });
  } catch {
    return json({ ok: false, reason: "run-failed" }, 500);
  }
}
