/**
 * The Resend transport: configuration checks and ONE function that sends ONE email. It imports nothing but a Node built-in on purpose (it is
 * also run directly by scripts/resend-check, outside Next), and it never reads the environment itself: the caller hands the values in.
 *
 * Rules (the owner's):
 *  - the API key is used only in the Authorization header; it is never logged, never returned, never part of an error text;
 *  - the sender must be an address on the VERIFIED domain (exact match, so "evil.updates.neveshamir.co.il" or a look-alike never passes);
 *  - nothing is "sent" unless Resend answered with an id. A network failure or a timeout is reported as failed - and because the
 *    request carries an Idempotency-Key, repeating it later cannot deliver a second copy.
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
export type ResendResult = { status: "sent"; id: string } | { status: "failed"; error: string; retryable: boolean };

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

const scrub = (text: string, key: string) => (key ? text.split(key).join("[key]") : text).replace(/\s+/g, " ").slice(0, 200);

export async function sendWithResend(config: ResendConfig, message: ResendMessage, deps: { fetch?: FetchLike; timeoutMs?: number } = {}): Promise<ResendResult> {
  // Refused before anything leaves: a malformed recipient, or a header-injection attempt in the subject.
  if (!isPlausibleEmail(message.to)) return { status: "failed", error: "The recipient address is not valid.", retryable: false };
  if (/[\r\n]/.test(message.subject) || !message.subject.trim()) return { status: "failed", error: "The subject is empty or contains a line break.", retryable: false };
  if (!message.text.trim()) return { status: "failed", error: "The message is empty.", retryable: false };
  if (message.idempotencyKey !== undefined && (message.idempotencyKey.length === 0 || message.idempotencyKey.length > 256 || /[\r\n]/.test(message.idempotencyKey))) {
    return { status: "failed", error: "The idempotency key is not valid.", retryable: false };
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
    return { status: "failed", error: scrub(reason, config.apiKey), retryable: response.status === 429 || response.status >= 500 };
  } catch (error) {
    // A timeout or a network error: whether Resend received it is not known. The idempotency key makes a later repeat safe.
    return { status: "failed", error: scrub(error instanceof Error && error.name === "AbortError" ? "The request timed out." : "The request could not be completed.", config.apiKey), retryable: true };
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
