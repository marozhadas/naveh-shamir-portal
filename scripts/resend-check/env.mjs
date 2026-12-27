import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Reads .env.local the way Next does (KEY=value lines), WITHOUT printing anything. Only the variables of the email connection are returned,
 * so nothing else in the file (Supabase, SUMIT, admin keys) is ever loaded into these scripts.
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const WANTED = ["RESEND_API_KEY", "RESEND_FROM_EMAIL", "RESEND_FROM_NAME", "RESEND_VERIFIED_DOMAIN", "EMAIL_NOTICES_ENABLED", "NEXT_PUBLIC_SITE_URL"];

export function loadEmailEnv() {
  const file = path.join(ROOT, ".env.local");
  const env = {};
  if (!existsSync(file)) return { env, file, found: false };
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=(.*)$/);
    if (!match || !WANTED.includes(match[1])) continue;
    env[match[1]] = match[2].trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return { env, file, found: true };
}
