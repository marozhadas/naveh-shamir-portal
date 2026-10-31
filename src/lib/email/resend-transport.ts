/**
 * The Resend transport: configuration checks and ONE function that sends ONE email. It imports nothing but a Node built-in on purpose (it is
 * also run directly by scripts/resend-check, outside Next), and it never reads the environment itself: the caller hands the values in.
 *
 * Rules (the owner's):
 *  - the API key is used only in the Authorization header; it is never logged, never returned, never part of an error text;
 *  - the sender must be an address on the VERIFIED domain (exact match, so "evil.updates.neveshamir.co.il" or a look-alike never passes);
 *  - nothing is "sent" unless Resend answered with an id. A network failure or a timeout is reported as failed (retryable).
 *
 * What the Idempotency-Key does and does NOT promise (Resend's documentation, https://resend.com/docs/dashboard/emails/idempotency-keys):
 *  - keys are kept for 24 HOURS only. Within that window the same key with the SAME payload returns the original answer (the email id)
 *    and sends nothing again. After 24 hours the key is forgotten and a repeat DELIVERS A SECOND COPY - there is no protection beyond it;
 *  - the same key with a DIFFERENT payload fails with 409 invalid_idempotent_request (nothing is sent; repeating cannot help);
 *  - a request with a key whose first request is still running fails with 409 concurrent_idempotent_requests (nothing is sent; later it is safe);
 *  - a key must be 1-256 characters, else 400 invalid_idempotency_key; keys exist only on the send endpoints.
 * So a repeat is safe only while it happens inside the 24-hour window with an unchanged message. The notice outbox repeats within minutes
 * (a 15-minute lease), far inside the window; anything that would repeat a send later than that (a manual re-queue after a day) can duplicate.
 */

import { createHash } from "node:crypto";

export const RESEND_API_URL = "https://api.resend.com/emails";
export const DEFAULT_VERIFIED_DOMAIN = "updates.neveshamir.co.il";
export const DEFAULT_FROM_LOCAL_PART = "no-reply";
export const DEFAULT_FROM_NAME = "נווה שמיר";
const SITE_DOMAIN = "neveshamir.co.il";

export type ResendConfig = { apiKey: string; fromEmail: string; fromName: string; verifiedDomain: string };
export type ResendConfigCheck = { ok: true; config: ResendConfig } | { ok: false; problems: string[] };

const KEY_SHAPE = /^re_[A-Za-z0-9_]{20,}$/;
const EMAIL_SHAPE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,}$/;
const CONTROL = /[\u0000-\u001f\u007f<>"]/g;

export function isPlausibleEmail(value: string): boolean {
  return EMAIL_SHAPE.test(value) && !value.includes("..");
}

/** Checks the three values that matter. The problems it reports never contain the key. */
export function readResendConfig(env: { RESEND_API_KEY?: string; RESEND_FROM_EMAIL?: string; RESEND_FROM_NAME?: string; RESEND_VERIFIED_DOMAIN?: string }): ResendConfigCheck {
  const problems: string[] = [];
  const apiKey = (env.RESEND_API_KEY ?? "").trim();
  if (!apiKey) problems.push("RESEND_API_KEY is missing.");
  else if (!KEY_SHAPE.test(apiKey)) problems.push("RESEND_API_KEY does not look like a Resend key (it should start with re_).");

  const verifiedDomain = (env.RESEND_VERIFIED_DOMAIN ?? DEFAULT_VERIFIED_DOMAIN).trim().toLowerCase();
  if (verifiedDomain !== SITE_DOMAIN && !verifiedDomain.endsWith(`.${SITE_DOMAIN}`)) problems.push(`RESEND_VERIFIED_DOMAIN must be ${SITE_DOMAIN} or one of its subdomains.`);

  const fromEmail = (env.RESEND_FROM_EMAIL ?? `${DEFAULT_FROM_LOCAL_PART}@${verifiedDomain}`).trim().toLowerCase();
  if (!isPlausibleEmail(fromEmail)) problems.push("RESEND_FROM_EMAIL is not a valid email address.");
  else if (fromEmail.slice(fromEmail.lastIndexOf("@") + 1) !== verifiedDomain) problems.push(`The sender must be an address on the verified domain ${verifiedDomain}.`);

  const fromName = (env.RESEND_FROM_NAME ?? DEFAULT_FROM_NAME).replace(CONTROL, "").trim().slice(0, 60) || DEFAULT_FROM_NAME;
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, config: { apiKey, fromEmail, fromName, verifiedDomain } };
}

/** `Name <address>`: the display name has no control characters, quotes or angle brackets. */
export const formatFrom = (config: Pick<ResendConfig, "fromEmail" | "fromName">): string => `${config.fromName} <${config.fromEmail}>`;

export type ResendMessage = { to: string; subject: string; text: string; idempotencyKey?: string };
/**
 * failed + outcomeUnknown=false: the provider definitely did NOT accept it (our own refusal before the request, or a 4xx answer).
 * failed + outcomeUnknown=true: no answer (network, timeout), a server error (5xx) or an idempotency conflict - the provider MAY have
 * accepted it, and a repeat is safe only inside its 24-hour idempotency window.
 */
export type ResendResult = { status: "sent"; id: string } | { status: "failed"; error: string; retryable: boolean; outcomeUnknown: boolean };

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

const scrub = (text: string, key: string) => (key ? text.split(key).join("[key]") : text).replace(/\s+/g, " ").slice(0, 200);

export async function sendWithResend(config: ResendConfig, message: ResendMessage, deps: { fetch?: FetchLike; timeoutMs?: number } = {}): Promise<ResendResult> {
  // Refused before anything leaves: a malformed recipient, or a header-injection attempt in the subject.
  if (!isPlausibleEmail(message.to)) return { status: "failed", error: "The recipient address is not valid.", retryable: false, outcomeUnknown: false };
  if (/[\r\n]/.test(message.subject) || !message.subject.trim()) return { status: "failed", error: "The subject is empty or contains a line break.", retryable: false, outcomeUnknown: false };
  if (!message.text.trim()) return { status: "failed", error: "The message is empty.", retryable: false, outcomeUnknown: false };
  if (message.idempotencyKey !== undefined && (message.idempotencyKey.length === 0 || message.idempotencyKey.length > 256 || /[\r\n]/.test(message.idempotencyKey))) {
    return { status: "failed", error: "The idempotency key is not valid.", retryable: false, outcomeUnknown: false };
  }

  const headers: Record<string, string> = { Authorization: `Bearer ${config.apiKey}`, "Content-Type": "application/json" };
  if (message.idempotencyKey) headers["Idempotency-Key"] = message.idempotencyKey;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? 15_000);
  try {
    const send = deps.fetch ?? (globalThis.fetch as unknown as FetchLike);
    const response = await send(RESEND_API_URL, { method: "POST", headers, body: JSON.stringify({ from: formatFrom(config), to: [message.to], subject: message.subject, text: message.text }), signal: controller.signal });
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      // not JSON
    }
    const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    if (response.ok && typeof record.id === "string" && record.id.length > 0) return { status: "sent", id: record.id };
    const reason = typeof record.message === "string" ? record.message : `HTTP ${response.status}`;
    if (response.status === 409 && record.name === "invalid_idempotent_request") {
      // The same key was used with a different message: Resend refuses to send. Whether the first one went out is not known here, so it is NOT sent again under a new key.
      return { status: "failed", error: scrub("This idempotency key was already used with a different message: nothing was sent now. Check Resend before sending it again.", config.apiKey), retryable: false, outcomeUnknown: true };
    }
    if (response.status === 409 && record.name === "concurrent_idempotent_requests") return { status: "failed", error: "Another request with the same idempotency key is still in progress.", retryable: true, outcomeUnknown: true };
    return { status: "failed", error: scrub(reason, config.apiKey), retryable: response.status === 429 || response.status >= 500, outcomeUnknown: response.status >= 500 };
  } catch (error) {
    // A timeout or a network error: whether Resend received it is not known. A repeat with the same key and message is deduplicated only inside Resend's 24-hour window.
    return { status: "failed", error: scrub(error instanceof Error && error.name === "AbortError" ? "The request timed out." : "The request could not be completed.", config.apiKey), retryable: true, outcomeUnknown: true };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The single test message of the connection (scripts/resend-check)
// ---------------------------------------------------------------------------------------------------------------------------------

export type TestMessage = { from: string; to: string; subject: string; text: string };

/**
 * One message, built from a REAL billing notice (rendered by the caller) with a clearly marked example business, so that what is checked
 * is what customers will receive. Nothing here sends. The approval code is a hash of the sender, the recipient, the subject and the text:
 * it is produced by showing the message, and it changes when any part changes, so a send can never differ from what was approved.
 */
export function buildTestMessage(config: Pick<ResendConfig, "fromEmail" | "fromName">, to: string, notice: { subject: string; text: string }): TestMessage | { error: string } {
  const recipient = to.trim();
  if (!recipient || /[\s,;]/.test(recipient)) return { error: "Exactly one recipient address is required (no spaces, commas or semicolons)." };
  if (!isPlausibleEmail(recipient)) return { error: "The recipient address is not valid." };
  return {
    from: formatFrom(config),
    to: recipient,
    subject: `[בדיקה] ${notice.subject}`,
    text: ["זוהי הודעת בדיקה של מערכת החיוב של נווה שמיר. אין צורך לפעול, ולא בוצע חיוב.", "", notice.text].join("\n"),
  };
}

export function approvalCode(message: TestMessage): string {
  return createHash("sha256").update([message.from, message.to, message.subject, message.text].join("\u0000")).digest("hex").slice(0, 12);
}

/** Does the confirmation the person typed belong to THIS exact message? */
export function isApproved(message: TestMessage, confirm: string | undefined): boolean {
  return typeof confirm === "string" && confirm.length === 12 && confirm === approvalCode(message);
}
