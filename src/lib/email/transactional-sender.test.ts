import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { sendTransactionalNotice, isEmailNoticesEnabled, allowedRecipients, noticesPerRun } = await import("./transactional-sender");
type Send = Parameters<typeof sendTransactionalNotice>[2];

const KEY = "re_" + "B".repeat(33);
const PROD = { EMAIL_NOTICES_ENABLED: "true", RESEND_API_KEY: KEY, VERCEL_ENV: "production" };
const message = { to: "owner@example.com", subject: "s", text: "t", idempotencyKey: "billing-notice/1" };

describe("the customer notice sender: the key alone starts nothing", () => {
  it("is off unless EMAIL_NOTICES_ENABLED is exactly 'true' - a valid key does not matter", async () => {
    for (const value of [undefined, "", "false", "TRUE", "1", "yes", " true"]) {
      const send = vi.fn() as unknown as Send;
      const result = await sendTransactionalNotice(message, { RESEND_API_KEY: KEY, EMAIL_NOTICES_ENABLED: value }, send);
      expect(result.status, String(value)).toBe("skipped");
      expect(send).not.toHaveBeenCalled();
    }
    expect(isEmailNoticesEnabled({ EMAIL_NOTICES_ENABLED: "true" })).toBe(true);
  });

  it("switched on but not configured (no key, a sender off the verified domain): skipped with the reasons, nothing sent, the key is not repeated", async () => {
    const send = vi.fn() as unknown as Send;
    const none = await sendTransactionalNotice(message, { EMAIL_NOTICES_ENABLED: "true" }, send);
    expect(none.status).toBe("skipped");
    expect(none.error).toContain("RESEND_API_KEY is missing");
    const wrongSender = await sendTransactionalNotice(message, { EMAIL_NOTICES_ENABLED: "true", RESEND_API_KEY: KEY, RESEND_FROM_EMAIL: "x@gmail.com" }, send);
    expect(wrongSender.status).toBe("skipped");
    expect(wrongSender.error).toContain("verified domain");
    expect(JSON.stringify([none, wrongSender])).not.toContain(KEY);
    expect(send).not.toHaveBeenCalled();
  });

  it("switched on and configured: one send with the notice's own idempotency key; 'sent' only when Resend confirmed", async () => {
    const send = vi.fn(async () => ({ status: "sent" as const, id: "msg_1" })) as unknown as Send;
    const result = await sendTransactionalNotice(message, { EMAIL_NOTICES_ENABLED: "true", RESEND_API_KEY: KEY, VERCEL_ENV: "production" }, send);
    expect(result).toEqual({ status: "sent" });
    expect(send).toHaveBeenCalledTimes(1);
    expect((send as unknown as { mock: { calls: unknown[][] } }).mock.calls[0][1]).toEqual(message);

    const failing = vi.fn(async () => ({ status: "failed" as const, error: "Invalid `to` field", kind: "invalid-message" as const, retryable: false, outcomeUnknown: false })) as unknown as Send;
    expect(await sendTransactionalNotice(message, PROD, failing)).toEqual({ status: "failed", error: "Invalid `to` field" });

    // no answer / a server error: the provider may have accepted it - reported as uncertain, never as a plain failure
    const unknown = vi.fn(async () => ({ status: "failed" as const, error: "The request timed out.", kind: "outcome-unknown" as const, retryable: true, outcomeUnknown: true })) as unknown as Send;
    expect(await sendTransactionalNotice(message, PROD, unknown)).toEqual({ status: "uncertain", error: "The request timed out." });
  });

  it("a configuration problem or throttling is SKIPPED with stopRun (nothing is held against the notice, the run stops); a permanent failure of the message is 'failed'", async () => {
    const configuration = vi.fn(async () => ({ status: "failed" as const, error: "domain not verified", kind: "configuration" as const, retryable: false, outcomeUnknown: false })) as unknown as Send;
    expect(await sendTransactionalNotice(message, PROD, configuration)).toMatchObject({ status: "skipped", stopRun: true });
    const throttled = vi.fn(async () => ({ status: "failed" as const, error: "rate", kind: "throttled" as const, retryable: true, outcomeUnknown: false })) as unknown as Send;
    expect(await sendTransactionalNotice(message, PROD, throttled)).toMatchObject({ status: "skipped", stopRun: true });
  });

  it("the RECIPIENT allow-list: outside production it is required; a listed address (exact, case-insensitive) is sent to, any other is skipped without a request; in production an unset list means everyone", async () => {
    const send = vi.fn(async () => ({ status: "sent" as const, id: "m" })) as unknown as Send;
    const preview = { EMAIL_NOTICES_ENABLED: "true", RESEND_API_KEY: KEY, VERCEL_ENV: "preview" };
    expect((await sendTransactionalNotice(message, preview, send)).status).toBe("skipped"); // no list
    expect((await sendTransactionalNotice(message, { ...preview, EMAIL_NOTICES_ALLOWED_RECIPIENTS: "other@example.com" }, send)).status).toBe("skipped");
    expect((await sendTransactionalNotice(message, { ...preview, EMAIL_NOTICES_ALLOWED_RECIPIENTS: "owner@example.com.evil.com, xowner@example.com" }, send)).status).toBe("skipped"); // exact, not a substring
    expect(send).not.toHaveBeenCalled();
    expect(await sendTransactionalNotice(message, { ...preview, EMAIL_NOTICES_ALLOWED_RECIPIENTS: "A@b.co, OWNER@Example.com" }, send)).toEqual({ status: "sent" });
    expect(send).toHaveBeenCalledTimes(1);
    expect((await sendTransactionalNotice(message, { ...preview, VERCEL_ENV: undefined }, send)).status).toBe("skipped"); // a local run is not production
    expect(await sendTransactionalNotice(message, PROD, send)).toEqual({ status: "sent" });
    expect((await sendTransactionalNotice(message, { ...PROD, EMAIL_NOTICES_ALLOWED_RECIPIENTS: "someone@else.com" }, send)).status).toBe("skipped"); // a set list restricts production too
    expect(allowedRecipients({ VERCEL_ENV: "production" })).toBeNull();
    expect(allowedRecipients({ VERCEL_ENV: "preview" })).toEqual([]);
  });

  it("the number of notices one run may send is bounded (default 20, 1-200)", () => {
    expect(noticesPerRun({})).toBe(20);
    expect(noticesPerRun({ EMAIL_NOTICES_MAX_PER_RUN: "1" })).toBe(1);
    for (const bad of ["0", "-3", "201", "abc", "1.5", ""]) expect(noticesPerRun({ EMAIL_NOTICES_MAX_PER_RUN: bad }), bad).toBe(20);
  });
});
