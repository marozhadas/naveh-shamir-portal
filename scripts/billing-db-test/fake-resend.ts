import { createHash } from "node:crypto";

/**
 * A LOCAL FAKE of Resend's POST /emails - no network, nothing is ever sent. It reproduces the behaviour the application depends on, as
 * Resend documents it (https://resend.com/docs/dashboard/emails/idempotency-keys):
 *   - an idempotency key is kept for 24 hours; the same key with the SAME payload returns the original answer and delivers nothing;
 *   - the same key with a DIFFERENT payload -> 409 invalid_idempotent_request; a key whose request is still running -> 409 concurrent_idempotent_requests;
 *   - after 24 hours the key is forgotten and the same request is delivered AGAIN (the limit the application must not hide);
 *   - a sender outside the verified domain is refused (403), a missing / wrong key is refused (401).
 * `delivered` is what a real mailbox would have received; `requests` is everything the application asked for.
 */
export type FakeRequest = { url: string; headers: Record<string, string>; body: { from: string; to: string[]; subject: string; text: string } };
export type FakeDelivered = FakeRequest["body"] & { id: string };

const WINDOW_MS = 24 * 60 * 60 * 1000;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function fakeResend(options: { verifiedDomain?: string; apiKey?: string; delayMs?: number } = {}) {
  const verifiedDomain = options.verifiedDomain ?? "updates.neveshamir.co.il";
  let offset = 0;
  const now = () => Date.now() + offset;
  const requests: FakeRequest[] = [];
  const delivered: FakeDelivered[] = [];
  const keys = new Map<string, { hash: string; id: string; at: number }>();
  const running = new Set<string>();
  /** loseResponse: the email IS accepted and delivered, but the answer never reaches the caller (a network failure / timeout). serverError: a 503 before anything is accepted. */
  const state = { delayMs: options.delayMs ?? 0, domainVerified: true, loseResponse: false, serverError: false, fail: null as null | { status: number; name: string; message: string } };

  const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

  const fetch = async (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => {
    const body = JSON.parse(init.body) as FakeRequest["body"];
    requests.push({ url, headers: init.headers, body });
    const auth = init.headers.Authorization ?? "";
    if (!auth.startsWith("Bearer re_") || (options.apiKey && auth !== `Bearer ${options.apiKey}`)) return reply(401, { name: "restricted_api_key", message: "API key is invalid", statusCode: 401 });

    const key = init.headers["Idempotency-Key"];
    if (key) {
      for (const [stored, entry] of keys) if (now() - entry.at > WINDOW_MS) keys.delete(stored);
      const previous = keys.get(key);
      if (previous) {
        if (previous.hash !== hash(body)) return reply(409, { name: "invalid_idempotent_request", message: "This idempotency key has already been used on a request that had a different payload.", statusCode: 409 });
        return reply(200, { id: previous.id }); // the original answer; nothing is delivered again
      }
      if (running.has(key)) return reply(409, { name: "concurrent_idempotent_requests", message: "Same idempotency key used while the original request is still in progress.", statusCode: 409 });
      running.add(key);
    }
    try {
      if (state.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, state.delayMs));
      const sender = body.from.slice(body.from.lastIndexOf("@") + 1).replace(/>$/, "").toLowerCase();
      if (!state.domainVerified || sender !== verifiedDomain) return reply(403, { name: "validation_error", message: `The ${sender} domain is not verified.`, statusCode: 403 });
      if (state.fail) return reply(state.fail.status, { name: state.fail.name, message: state.fail.message, statusCode: state.fail.status });
      if (state.serverError) return reply(503, { name: "application_error", message: "Internal server error", statusCode: 503 });
      const id = `email_${delivered.length + 1}`;
      delivered.push({ ...body, id });
      if (key) keys.set(key, { hash: hash(body), id, at: now() });
      if (state.loseResponse) throw new Error("socket hang up");
      return reply(200, { id });
    } finally {
      if (key) running.delete(key);
    }
  };

  return { fetch, requests, delivered, state, advance: (ms: number) => void (offset += ms) };
}
