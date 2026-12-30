import { deliverPendingNotices, type NoticeReport } from "./deliver-notices";

/**
 * Sends the welcome email right after a trial starts, instead of waiting for the hourly job and a person to run the delivery.
 *
 * Best effort and never throws: the registration already succeeded, and a failure here only leaves the welcome notice in the outbox
 * (status pending), where the normal delivery run picks it up. Nothing is charged and no subscription changes.
 *
 * Two steps, both already used by the scheduled path: the database job turns the new trial into a "trial_welcome" notice, and the
 * regular delivery sends what is pending. The delivery keeps every existing switch (EMAIL_NOTICES_ENABLED, the pilot switch in the
 * database, the idempotency key), so this adds no new way for an email to leave.
 */
export async function sendTrialWelcomeNow(deps: {
  runLifecycle: (now: Date) => Promise<{ error: { message: string } | null }>;
  deliver: () => Promise<NoticeReport>;
  now?: () => Date;
  log?: (message: string) => void;
}): Promise<{ delivered: boolean; report?: NoticeReport }> {
  const log = deps.log ?? ((message: string) => console.error(message));
  try {
    const { error } = await deps.runLifecycle(deps.now?.() ?? new Date());
    if (error) {
      log(`[sendTrialWelcomeNow] lifecycle job failed, the welcome email waits for the scheduled run: ${error.message}`);
      return { delivered: false };
    }
    const report = await deps.deliver();
    if (report.errored || report.failed > 0) log(`[sendTrialWelcomeNow] delivery reported a problem: ${JSON.stringify(report)}`);
    return { delivered: report.sent > 0, report };
  } catch (error) {
    log(`[sendTrialWelcomeNow] unexpected error, the welcome email waits for the scheduled run: ${error instanceof Error ? error.message : "unknown"}`);
    return { delivered: false };
  }
}

/** The real wiring: the admin client for the database job, and the SAME notice delivery the scheduled run uses (production-deps.ts is the only place that sends). Server only. */
export async function sendTrialWelcomeNowInProduction(): Promise<void> {
  const [{ createAdminSupabaseClient, isSupabaseAdminConfigured }, { productionEndpointDeps }] = await Promise.all([
    import("@/lib/supabase/admin-client"),
    import("./production-deps"),
  ]);
  if (!isSupabaseAdminConfigured()) return;
  await sendTrialWelcomeNow({
    runLifecycle: async (now) => {
      const admin = createAdminSupabaseClient() as unknown as {
        rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ error: { message: string } | null }>;
      };
      return admin.rpc("run_trial_lifecycle", { p_now: now.toISOString() });
    },
    deliver: async () => {
      const getNotices = productionEndpointDeps().getNotices;
      if (!getNotices) throw new Error("notice delivery is not wired");
      return deliverPendingNotices(getNotices());
    },
  });
}
