import "server-only";
import { readResendConfig, sendWithResend, type ResendResult } from "./resend-transport";

/**
 * The sender of the customers' billing notices (what the notice outbox calls). Two independent conditions must hold before an email
 * leaves the system, and neither is true today:
 *   1. EMAIL_NOTICES_ENABLED is exactly "true" (a switch, off by default - setting the Resend key does NOT start any sending);
 *   2. the Resend configuration is valid (a key, and a sender on the verified domain).
 * Otherwise the answer is "skipped": the notice stays pending in the outbox and is never recorded as sent.
 *
 * A third condition protects real customers while the system is being tested: the RECIPIENT must be on EMAIL_NOTICES_ALLOWED_RECIPIENTS
 * (a comma-separated list of addresses, compared exactly, case-insensitively). Outside the production deployment (a Vercel Preview, a
 * local run: VERCEL_ENV is not "production") the list is REQUIRED - no list means nothing is sent to anyone. In production an unset list
 * means "everyone", and a set list still restricts. A recipient that is not allowed is "skipped" (never "failed"): nothing was sent and nothing is held against the notice.
 */

export type TransactionalMessage = { to: string; subject: string; text: string; html?: string; idempotencyKey?: string };
/**
 * "uncertain": the provider may have accepted the message (no answer, a server error, an idempotency conflict).
 * "failed": THIS message can never be accepted as it is (a permanent failure) - no automatic repeat.
 * "skipped": nothing was sent and nothing is held against the notice (switched off, not configured, a configuration error, throttled).
 * stopRun: every other message of this run would fail the same way (key, domain, permission, rate limit / quota): stop the run.
 */
export type TransactionalResult = { status: "sent" | "failed" | "uncertain" | "skipped"; error?: string; stopRun?: boolean };

type Env = Record<string, string | undefined>;

export function isEmailNoticesEnabled(env: Env): boolean {
  return env.EMAIL_NOTICES_ENABLED === "true";
}

/** The addresses notices may be sent to, lower-cased; null = no restriction (only possible in the production deployment). */
export function allowedRecipients(env: Env): string[] | null {
  const raw = (env.EMAIL_NOTICES_ALLOWED_RECIPIENTS ?? "").split(",").map((entry) => entry.trim().toLowerCase()).filter((entry) => entry.length > 0);
  if (raw.length > 0) return raw;
  return env.VERCEL_ENV === "production" ? null : [];
}

/** How many notices one run may send: EMAIL_NOTICES_MAX_PER_RUN (1-200), default 20. */
export function noticesPerRun(env: Env): number {
  const value = Number(env.EMAIL_NOTICES_MAX_PER_RUN);
  return Number.isInteger(value) && value >= 1 && value <= 200 ? value : 20;
}

export async function sendTransactionalNotice(message: TransactionalMessage, env: Env = process.env, send: typeof sendWithResend = sendWithResend): Promise<TransactionalResult> {
  if (!isEmailNoticesEnabled(env)) return { status: "skipped", error: "Sending customer notices is switched off (EMAIL_NOTICES_ENABLED): nothing was sent." };
  const check = readResendConfig(env);
  if (!check.ok) return { status: "skipped", error: `The email transport is not configured: ${check.problems.join(" ")} Nothing was sent.` };
  const allowed = allowedRecipients(env);
  if (allowed !== null && !allowed.includes(message.to.trim().toLowerCase())) {
    return { status: "skipped", error: allowed.length === 0 ? "No recipient is allowed (EMAIL_NOTICES_ALLOWED_RECIPIENTS is required outside production): nothing was sent." : "The recipient is not on EMAIL_NOTICES_ALLOWED_RECIPIENTS: nothing was sent." };
  }
  const result: ResendResult = await send(check.config, message);
  if (result.status === "sent") return { status: "sent" };
  switch (result.kind) {
    case "outcome-unknown":
      return { status: "uncertain", error: result.error };
    case "invalid-message":
      return { status: "failed", error: result.error };
    case "configuration":
      return { status: "skipped", error: `Resend refused the request (${result.error}). This is a configuration problem, not this notice's: the run stopped.`, stopRun: true };
    case "throttled":
      return { status: "skipped", error: `Resend is limiting requests (${result.error}). The run stopped; a later run tries again.`, stopRun: true };
  }
}
