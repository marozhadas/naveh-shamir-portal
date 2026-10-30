import "server-only";
import { readResendConfig, sendWithResend, type ResendResult } from "./resend-transport";

/**
 * The sender of the customers' billing notices (what the notice outbox calls). Two independent conditions must hold before an email
 * leaves the system, and neither is true today:
 *   1. EMAIL_NOTICES_ENABLED is exactly "true" (a switch, off by default - setting the Resend key does NOT start any sending);
 *   2. the Resend configuration is valid (a key, and a sender on the verified domain).
 * Otherwise the answer is "skipped": the notice stays pending in the outbox and is never recorded as sent.
 */

export type TransactionalMessage = { to: string; subject: string; text: string; idempotencyKey?: string };
export type TransactionalResult = { status: "sent" | "failed" | "skipped"; error?: string };

type Env = Record<string, string | undefined>;

export function isEmailNoticesEnabled(env: Env): boolean {
  return env.EMAIL_NOTICES_ENABLED === "true";
}

export async function sendTransactionalNotice(message: TransactionalMessage, env: Env = process.env, send: typeof sendWithResend = sendWithResend): Promise<TransactionalResult> {
  if (!isEmailNoticesEnabled(env)) return { status: "skipped", error: "Sending customer notices is switched off (EMAIL_NOTICES_ENABLED): nothing was sent." };
  const check = readResendConfig(env);
  if (!check.ok) return { status: "skipped", error: `The email transport is not configured: ${check.problems.join(" ")} Nothing was sent.` };
  const result: ResendResult = await send(check.config, message);
  return result.status === "sent" ? { status: "sent" } : { status: "failed", error: result.error };
}
