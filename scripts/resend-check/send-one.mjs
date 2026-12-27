import { loadEmailEnv } from "./env.mjs";
import { approvalCode, buildTestMessage, isApproved, readResendConfig, sendWithResend } from "../../src/lib/email/resend-transport.ts";
import { renderBillingNotice } from "../../src/domain/billing/notices.ts";

/**
 * `npm run email:send-one -- --to <address>`            shows EXACTLY what would be sent (recipient, sender, subject, text) and an approval
 *                                                       code - and sends NOTHING.
 * `npm run email:send-one -- --to <address> --confirm <code>`
 *                                                       sends that one message, only if the code belongs to exactly that message.
 *
 * ONE recipient, ONE message. It is a connection test: it does not read the notice outbox, does not touch the database, and is not affected
 * by EMAIL_NOTICES_ENABLED (that switch is for the customers' notices). The API key is never printed. The send carries an idempotency key
 * derived from the approval code: repeating the same approved command within Resend's 24 hours returns the original answer instead of
 * sending again. After 24 hours the key is forgotten and the same command would send a second copy.
 */
function arg(name) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const { env } = loadEmailEnv();
const check = readResendConfig(env);
if (!check.ok) {
  for (const problem of check.problems) console.error(`PROBLEM: ${problem}`);
  process.exit(1);
}
const origin = (env.NEXT_PUBLIC_SITE_URL || "https://neveshamir.co.il").replace(/\/$/, "");
const notice = renderBillingNotice({ kind: "charge_failed", businessName: "עסק לדוגמה", payload: { amountAgorot: 3900, graceEndsAt: "2026-12-01T10:35:00.000Z", afterConfirmation: false }, siteOrigin: origin });
const message = buildTestMessage(check.config, arg("to") ?? "", notice);
if ("error" in message) {
  console.error(`REFUSED: ${message.error}`);
  process.exit(1);
}

const code = approvalCode(message);
console.log("To:      ", message.to);
console.log("From:    ", message.from);
console.log("Subject: ", message.subject);
console.log("--- text ---");
console.log(message.text);
console.log("------------");
console.log(`Approval code for exactly this message: ${code}`);

const confirm = arg("confirm");
if (!confirm) {
  console.log("\nNOTHING WAS SENT. To send this one message, re-run with:  --confirm " + code);
  process.exit(0);
}
if (!isApproved(message, confirm)) {
  console.error("\nREFUSED: the confirmation code does not belong to this exact message. Nothing was sent.");
  process.exit(1);
}

const result = await sendWithResend(check.config, { to: message.to, subject: message.subject, text: message.text, idempotencyKey: `resend-check/${code}` });
if (result.status === "sent") console.log(`\nSENT. Resend accepted it (id ${result.id}).`);
else {
  console.error(`\nNOT SENT: ${result.error}${result.retryable ? " (retrying the same approved command within 24 hours will not send a second copy)" : ""}`);
  process.exitCode = 1;
}
