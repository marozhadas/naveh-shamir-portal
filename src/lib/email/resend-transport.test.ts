import { describe, expect, it } from "vitest";
import { approvalCode, buildTestMessage, classifyHttpFailure, DEFAULT_VERIFIED_DOMAIN, formatFrom, isApproved, readResendConfig, sendWithResend, type ResendConfig } from "./resend-transport";

/** No test here touches the network: Resend is always a function handed in. */
const KEY = "re_" + "A".repeat(33);
const goodEnv = { RESEND_API_KEY: KEY };
const config: ResendConfig = { apiKey: KEY, fromEmail: "no-reply@updates.neveshamir.co.il", fromName: "נווה שמיר", verifiedDomain: DEFAULT_VERIFIED_DOMAIN };

describe("readResendConfig", () => {
  it("with only the key: the sender defaults to no-reply@ on the verified domain", () => {
    const check = readResendConfig(goodEnv);
    expect(check.ok).toBe(true);
    if (check.ok) expect(check.config).toEqual(config);
  });

  it("refuses a missing or malformed key, and never repeats the key in a problem", () => {
    for (const key of [undefined, "", "   ", "sk_live_123", "re_short", "re_" + "x".repeat(10) + " " + "y".repeat(20)]) {
      const check = readResendConfig({ RESEND_API_KEY: key });
      expect(check.ok, String(key)).toBe(false);
      if (!check.ok && key && key.length > 8) expect(JSON.stringify(check.problems)).not.toContain(key.trim());
    }
  });

  it("the sender must be an address ON the verified domain, exactly", () => {
    const sender = (RESEND_FROM_EMAIL: string, extra: Record<string, string> = {}) => readResendConfig({ ...goodEnv, RESEND_FROM_EMAIL, ...extra });
    expect(sender("billing@updates.neveshamir.co.il").ok).toBe(true);
    expect(sender("Billing@Updates.Neveshamir.co.il").ok).toBe(true); // case does not matter
    for (const bad of ["billing@neveshamir.co.il", "billing@evil.updates.neveshamir.co.il", "billing@updates.neveshamir.co.il.evil.com", "billing@gmail.com", "billing@updates.neveshamir.co.il@evil.com", "not-an-address", "a b@updates.neveshamir.co.il", "..@updates.neveshamir.co.il"]) {
      expect(sender(bad).ok, bad).toBe(false);
    }
  });

  it("the verified domain may be changed only to the site's own domain or a subdomain of it", () => {
    expect(readResendConfig({ ...goodEnv, RESEND_VERIFIED_DOMAIN: "mail.neveshamir.co.il", RESEND_FROM_EMAIL: "x@mail.neveshamir.co.il" }).ok).toBe(true);
    expect(readResendConfig({ ...goodEnv, RESEND_VERIFIED_DOMAIN: "neveshamir.co.il", RESEND_FROM_EMAIL: "x@neveshamir.co.il" }).ok).toBe(true);
    expect(readResendConfig({ ...goodEnv, RESEND_VERIFIED_DOMAIN: "example.com", RESEND_FROM_EMAIL: "x@example.com" }).ok).toBe(false);
    expect(readResendConfig({ ...goodEnv, RESEND_VERIFIED_DOMAIN: "evilneveshamir.co.il", RESEND_FROM_EMAIL: "x@evilneveshamir.co.il" }).ok).toBe(false);
  });

  it("the display name cannot carry control characters, quotes or angle brackets", () => {
    const check = readResendConfig({ ...goodEnv, RESEND_FROM_NAME: 'נווה "שמיר" <evil@x.com>\r\nBcc: a@b.c' });
    expect(check.ok).toBe(true);
    if (check.ok) {
      expect(check.config.fromName).not.toMatch(/[<>"\r\n]/);
      expect(formatFrom(check.config).match(/</g)).toHaveLength(1);
    }
  });
});

describe("sendWithResend", () => {
  const ok = (id = "msg_1") => async () => ({ ok: true, status: 200, json: async () => ({ id }) });

  it("posts ONE message with the key only in the Authorization header, the verified sender, and the idempotency key", async () => {
    const calls: Array<{ url: string; init: { method: string; headers: Record<string, string>; body: string } }> = [];
    const result = await sendWithResend(config, { to: "owner@example.com", subject: "נושא", text: "גוף", idempotencyKey: "billing-notice/abc" }, {
      fetch: async (url, init) => {
        calls.push({ url, init });
        return { ok: true, status: 200, json: async () => ({ id: "msg_1" }) };
      },
    });
    expect(result).toEqual({ status: "sent", id: "msg_1" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.resend.com/emails");
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0].init.headers["Idempotency-Key"]).toBe("billing-notice/abc");
    expect(calls[0].init.body).not.toContain(KEY);
    expect(JSON.parse(calls[0].init.body)).toEqual({ from: "נווה שמיר <no-reply@updates.neveshamir.co.il>", to: ["owner@example.com"], subject: "נושא", text: "גוף" });
  });

  it("is 'sent' ONLY when Resend answered with an id", async () => {
    expect((await sendWithResend(config, { to: "a@b.co", subject: "s", text: "t" }, { fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) })).status).toBe("failed");
    expect((await sendWithResend(config, { to: "a@b.co", subject: "s", text: "t" }, { fetch: async () => ({ ok: true, status: 200, json: async () => { throw new Error("not json"); } }) })).status).toBe("failed");
    expect((await sendWithResend(config, { to: "a@b.co", subject: "s", text: "t" }, { fetch: ok("msg_9") })).status).toBe("sent");
  });

  it("a rejection is a failure that carries Resend's message but never the key; 429 and 5xx are marked retryable, 4xx not", async () => {
    const reply = (status: number, message: string) => async () => ({ ok: false, status, json: async () => ({ message }) });
    const invalid = await sendWithResend(config, { to: "a@b.co", subject: "s", text: "t" }, { fetch: reply(422, `The domain is not verified ${KEY}`) });
    expect(invalid).toEqual({ status: "failed", error: "The domain is not verified [key]", kind: "invalid-message", retryable: false, outcomeUnknown: false }); // a 422: this message will never be accepted
    expect(JSON.stringify(invalid)).not.toContain(KEY);
    expect(await sendWithResend(config, { to: "a@b.co", subject: "s", text: "t" }, { fetch: reply(429, "rate") })).toMatchObject({ retryable: true });
    expect(await sendWithResend(config, { to: "a@b.co", subject: "s", text: "t" }, { fetch: reply(503, "down") })).toMatchObject({ retryable: true });
    // a server error: the provider MAY have accepted it
    expect(await sendWithResend(config, { to: "a@b.co", subject: "s", text: "t" }, { fetch: async () => ({ ok: false, status: 500, json: async () => { throw new Error("html"); } }) })).toEqual({ status: "failed", error: "HTTP 500", kind: "outcome-unknown", retryable: true, outcomeUnknown: true });
    expect(await sendWithResend(config, { to: "a@b.co", subject: "s", text: "t" }, { fetch: reply(429, "rate") })).toMatchObject({ kind: "throttled", outcomeUnknown: false });
  });

  it("Resend's two idempotency conflicts: a changed message is NOT retryable and says nothing was sent; a request still in progress is retryable", async () => {
    const conflict = (name: string) => async () => ({ ok: false, status: 409, json: async () => ({ name, message: "x", statusCode: 409 }) });
    const changed = await sendWithResend(config, { to: "a@b.co", subject: "s", text: "t", idempotencyKey: "k" }, { fetch: conflict("invalid_idempotent_request") });
    expect(changed).toMatchObject({ status: "failed", retryable: false, outcomeUnknown: true }); // the first one may have gone out: a person decides
    expect(changed.status === "failed" && changed.error).toMatch(/different message: nothing was sent now/);
    const running = await sendWithResend(config, { to: "a@b.co", subject: "s", text: "t", idempotencyKey: "k" }, { fetch: conflict("concurrent_idempotent_requests") });
    expect(running).toMatchObject({ status: "failed", retryable: true, outcomeUnknown: true });
    // any other 409 (for example a locked resource) may also mean it is being processed: outcome unknown, safe to look again later
    expect(await sendWithResend(config, { to: "a@b.co", subject: "s", text: "t" }, { fetch: conflict("resource_locked") })).toMatchObject({ status: "failed", kind: "outcome-unknown", retryable: true });
  });

  it("a network error or a timeout is a retryable failure and leaks nothing", async () => {
    const boom = await sendWithResend(config, { to: "a@b.co", subject: "s", text: "t" }, { fetch: async () => { throw new Error(`socket hang up ${KEY}`); } });
    expect(boom).toEqual({ status: "failed", error: "The request could not be completed.", kind: "outcome-unknown", retryable: true, outcomeUnknown: true });
    const slow = await sendWithResend(config, { to: "a@b.co", subject: "s", text: "t" }, {
      timeoutMs: 20,
      fetch: (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })))),
    });
    expect(slow).toEqual({ status: "failed", error: "The request timed out.", kind: "outcome-unknown", retryable: true, outcomeUnknown: true });
  });

  it("refuses, before any request, a bad recipient, a subject with a line break, an empty message and a bad idempotency key", async () => {
    let called = 0;
    const spy = async () => {
      called += 1;
      return { ok: true, status: 200, json: async () => ({ id: "x" }) };
    };
    for (const message of [
      { to: "not an address", subject: "s", text: "t" },
      { to: "a@b.co\nBcc: x@y.z", subject: "s", text: "t" },
      { to: "a@b.co", subject: "s\r\nBcc: x@y.z", text: "t" },
      { to: "a@b.co", subject: "  ", text: "t" },
      { to: "a@b.co", subject: "s", text: "   " },
      { to: "a@b.co", subject: "s", text: "t", idempotencyKey: "a\nb" },
      { to: "a@b.co", subject: "s", text: "t", idempotencyKey: "k".repeat(257) },
    ]) {
      expect((await sendWithResend(config, message, { fetch: spy })).status).toBe("failed");
    }
    expect(called).toBe(0);
  });
});

describe("classifyHttpFailure: which refusals are worth repeating (Resend's documented errors)", () => {
  it("a 4xx that repeating cannot fix is a PERMANENT failure of this message: 400 validation, 413, 422 (invalid / missing field) and any 4xx we do not know", () => {
    for (const status of [400, 413, 418, 422, 451]) expect(classifyHttpFailure(status, "x"), String(status)).toBe("invalid-message");
  });

  it("401 / 403 / 404 / 405 (key, permission, sender domain, URL) are a CONFIGURATION problem that every message would share; a bad idempotency key is our own bug", () => {
    for (const status of [401, 403, 404, 405]) expect(classifyHttpFailure(status, "x"), String(status)).toBe("configuration");
    expect(classifyHttpFailure(400, "invalid_idempotency_key")).toBe("configuration");
  });

  it("429 (rate limit, daily or monthly quota) is THROTTLING: not this message's fault, try again in a later run", () => {
    expect(classifyHttpFailure(429, "rate_limit_exceeded")).toBe("throttled");
    expect(classifyHttpFailure(429, "daily_quota_exceeded")).toBe("throttled");
  });

  it("409 and 5xx leave the outcome UNKNOWN (the provider may have accepted it)", () => {
    for (const status of [409, 500, 502, 503]) expect(classifyHttpFailure(status, "x"), String(status)).toBe("outcome-unknown");
  });
});

describe("the single test message", () => {
  const notice = { subject: "החיוב לא הצליח", text: "שלום" };

  it("shows who it is for, who sends it, and carries a visible TEST marker; one recipient only", () => {
    const message = buildTestMessage(config, "marozhadas2@gmail.com", notice);
    expect("error" in message).toBe(false);
    if ("error" in message) return;
    expect(message.to).toBe("marozhadas2@gmail.com");
    expect(message.from).toBe("נווה שמיר <no-reply@updates.neveshamir.co.il>");
    expect(message.subject.startsWith("[בדיקה]")).toBe(true);
    expect(message.text).toContain("הודעת בדיקה");
    for (const bad of ["", "a@b.co, c@d.co", "a@b.co;c@d.co", "a@b.co c@d.co", "nope"]) expect("error" in buildTestMessage(config, bad, notice), bad).toBe(true);
  });

  it("the approval code belongs to EXACTLY that message: any change - recipient, sender, subject, text - invalidates it", () => {
    const message = buildTestMessage(config, "a@example.com", notice);
    if ("error" in message) throw new Error("unexpected");
    const code = approvalCode(message);
    expect(code).toMatch(/^[0-9a-f]{12}$/);
    expect(isApproved(message, code)).toBe(true);
    expect(isApproved(message, undefined)).toBe(false);
    expect(isApproved(message, code.toUpperCase())).toBe(false);
    for (const changed of [{ ...message, to: "b@example.com" }, { ...message, from: "x <no-reply@updates.neveshamir.co.il>" }, { ...message, subject: message.subject + "!" }, { ...message, text: message.text + "!" }]) {
      expect(isApproved(changed, code)).toBe(false);
    }
  });
});
