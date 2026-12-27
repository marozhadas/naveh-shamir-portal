import { loadEmailEnv } from "./env.mjs";
import { readResendConfig, formatFrom } from "../../src/lib/email/resend-transport.ts";

/**
 * `npm run email:check` - LOCAL checks only: no network call, nothing is sent. It prints whether the Resend connection is configured the
 * way the application will use it, and NEVER prints the key (only whether it is present and has the right shape).
 */
const { env, found } = loadEmailEnv();
const check = readResendConfig(env);
const line = (label, value) => console.log(`${label.padEnd(34)} ${value}`);

line(".env.local found", found ? "yes" : "NO");
line("RESEND_API_KEY", env.RESEND_API_KEY ? `present, ${/^re_[A-Za-z0-9_]{20,}$/.test(env.RESEND_API_KEY) ? "valid shape (re_...)" : "WRONG SHAPE"} (value not shown)` : "MISSING");
if (check.ok) {
  line("Sender used", formatFrom(check.config));
  line("Verified domain", check.config.verifiedDomain);
  line("Sender is on the verified domain", "yes (exact match)");
} else {
  for (const problem of check.problems) line("PROBLEM", problem);
}
line("EMAIL_NOTICES_ENABLED", env.EMAIL_NOTICES_ENABLED === "true" ? "true  -> customer notices WOULD be sent when the notice outbox runs" : "off (not 'true') -> no customer notice can be sent");
line("Site address for links", env.NEXT_PUBLIC_SITE_URL || "(not set: the test message uses https://neveshamir.co.il)");
process.exitCode = check.ok ? 0 : 1;
