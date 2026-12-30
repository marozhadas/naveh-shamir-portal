import { timingSafeEqual } from "node:crypto";
import type { PaymentProvider } from "@/domain/payments/payment-provider";
import type { BillingStore } from "./billing-store";
import { runDueCharges, sweepAndEscalate } from "./charge-runner";
import { reconcileOpenAttempts } from "./reconcile";
import { deliverPendingNotices, type NoticeSender } from "./deliver-notices";
import type { NoticeStore } from "./customer-store";
import type { PurgedMediaReport } from "@/repositories/purged-media-cleanup";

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
 * attempts (read-only towards the provider), then runs the due charges (one charge per subscription, never a retry), and last delivers
 * the customers' billing notices from the outbox (a notice is marked sent only when an email provider confirmed it) - the free-trial
 * emails go out here too. Finally, only when TRIAL_MEDIA_CLEANUP_ENABLED = "true", it deletes the image files of businesses whose
 * trial content was already purged (irreversible; see repositories/purged-media-cleanup.ts).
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
  /** The customers' notices, built lazily and only after authorisation. Optional: without it the endpoint only charges and reconciles. */
  getNotices?: () => { store: NoticeStore; send: NoticeSender; resolveEmail: (ownerId: string) => Promise<string | null>; siteOrigin: string; limit?: number; portalOwnerEmail?: string | null };
  /** The deletion of purged trial images. Absent or null = switched off (the default): nothing is deleted. */
  getMediaCleanup?: () => (() => Promise<PurgedMediaReport>) | null;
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
  if (!provider) {
    // No payment provider: nothing can be charged or reconciled, so none of that runs. The customers' notices (the trial emails) do not need
    // a provider and still go out; the answer says plainly that the charging part was skipped.
    let notices: Awaited<ReturnType<typeof deliverPendingNotices>> | { errored: true } | null = null;
    if (deps.getNotices) {
      try {
        notices = await deliverPendingNotices(deps.getNotices());
      } catch {
        notices = { errored: true };
      }
    }
    return json({ ok: true, chargingSkipped: "provider-not-configured", notices });
  }

  const store = deps.getStore();
  try {
    const maintenance = await sweepAndEscalate(store);
    const reconciliation = await reconcileOpenAttempts({ store, provider, now: deps.now });
    const run = await runDueCharges({ store, provider, now: deps.now, environment: deps.getEnvironment(), runId: deps.newRunId() });
    // Last, so that the failure notices created by THIS run go out in the same call. It never throws and never touches a subscription.
    let notices: Awaited<ReturnType<typeof deliverPendingNotices>> | { errored: true } | null = null;
    if (deps.getNotices) {
      try {
        notices = await deliverPendingNotices(deps.getNotices());
      } catch {
        notices = { errored: true }; // the charges above are done: a notice problem must not turn the run into a failure
      }
    }
    let media: PurgedMediaReport | { errored: true } | null = null;
    const cleanMedia = deps.getMediaCleanup?.() ?? null;
    if (cleanMedia) {
      try {
        media = await cleanMedia();
      } catch {
        media = { errored: true }; // the same rule as the notices: the run's work above stands
      }
    }
    return json({ ok: true, maintenance, reconciliation, run, notices, media });
  } catch {
    return json({ ok: false, reason: "run-failed" }, 500);
  }
}
