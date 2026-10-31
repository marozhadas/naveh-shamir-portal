# Resend (customer billing notices): what was verified, what was not, and the limits of the idempotency key

Date of the verification: 2026-10-30.

## 1. What was verified IN PRACTICE (one real email)
- Domain `updates.neveshamir.co.il` is verified at Resend, and the API key (`RESEND_API_KEY`, kept only in `.env.local`, never printed or committed) is valid: Resend accepted the request.
- ONE test message was sent, from `נווה שמיר <no-reply@updates.neveshamir.co.il>` to `marozhadas@gmail.com`, with an approval code bound to that exact recipient, sender, subject and text (`npm run email:send-one`). Resend answered with the email id `01a18cce-f1a0-7c23-9578-ec7cb9228b25`.
- **The owner confirmed that the message arrived in `marozhadas@gmail.com` and that the Hebrew is readable.** So: sending, delivery to a Gmail inbox and basic Hebrew rendering of the plain-text template are verified for real.
- Nothing else was sent: not to the earlier address, and no customer notice. The notice outbox, `EMAIL_NOTICES_ENABLED` and `customer_failure_notices_ready` stayed OFF.

## 2. What this single send does NOT prove
- **The whole path.** The test script does not use the notice outbox, the database, the scheduler endpoint, the production sender (`transactional-sender.ts`) or `deliver-notices.ts`. That path is tested locally against a FAKE of Resend only (`scripts/billing-db-test/billing-customer.dbtest.ts`, "the whole notice path ..."); it has never run against the real Resend.
- Delivery to other providers or clients (Outlook, Apple Mail, phones), spam placement over time, or right-to-left rendering outside Gmail's plain-text view.
- Bounces, complaints and unsubscribe handling: no Resend webhook is wired, so a bounced notice is still recorded as "sent" (Resend accepted it).
- Rate limits and volume (irrelevant for a pilot, relevant later).

Therefore the switches stay OFF until a **real, integrated notice flow check** has been done on Preview with the test business: a declined test charge -> the notice queued by the database -> delivered by the real sender to ONE approved test address -> the outbox row marked sent. That check is step 4 of `docs/sumit-stage-2c-activation-package.md`, with its own approval.

## 3. The idempotency key: what it promises and what it does not
Resend's documentation (https://resend.com/docs/dashboard/emails/idempotency-keys):
- A key is **kept for 24 hours only**. Inside that window, the same key with the **same payload** returns the original answer (the email id) and the email is **not sent again**.
- The same key with a **different payload** fails with `409 invalid_idempotent_request`; nothing is sent, and repeating cannot help.
- A request whose key is still being processed fails with `409 concurrent_idempotent_requests`; it is safe to try again later.
- A key must be 1-256 characters (else `400 invalid_idempotency_key`) and unique per message; keys exist only on the send endpoints.

What the application does with that:
- Each customer notice uses the key `billing-notice/<notice id>`; the connection test uses `resend-check/<approval code>`.
- **It is NOT a guarantee of "never twice".** After 24 hours the key is forgotten and the same repeat WOULD deliver a second copy. Delivery from the outbox is **at least once**: if the process dies after Resend accepted a message and before the row is marked sent, the row is handed out again after its 15-minute lease. That repeat happens minutes later, inside the 24-hour window, with an unchanged message, so Resend drops it - but anything that would repeat a send more than 24 hours later (a manual re-queue, a notice stuck for days and re-sent) can duplicate. There is no manual re-queue tool today.
- If the message text changes between two attempts of the same notice (for example a template edit or a renamed business), the repeat gets `409 invalid_idempotent_request`. The application does NOT then send it under a new key (the first one may already have gone out): the row stays unsent with the reason, and after five failures it stops; a person decides.
- These behaviours are covered by tests against a local fake that reproduces them (a crash between acceptance and marking, the 24-hour limit, a changed message, a refusal because the domain is not verified).

## 4. Failures are classified (a refusal is not always worth repeating)
`classifyHttpFailure` in `src/lib/email/resend-transport.ts` follows Resend's documented errors (https://resend.com/docs/api-reference/errors):
- **invalid-message** (400, 413, 422, any other 4xx we do not know; also our own refusal before a request): this message, as it is, will never be accepted. The notice stops at once (`failed`) after ONE request; a person fixes the cause (for example the owner's address). No automatic repeat.
- **configuration** (401, 403 - key, permission, unverified sender domain, email quota -, 404, 405, and our own invalid idempotency key): every message would fail the same way. The run stops after one request, the rest of the batch is put back untouched, nothing is counted against any notice, and a later run tries again once it is fixed.
- **throttled** (429, rate limit or quota): the run stops, nothing is counted, a later run continues.
- **outcome-unknown** (no answer, timeout, 5xx, 409): the provider MAY have accepted it. Repeated only inside its 24-hour window (and never after 23 hours - see section 3); after five unknown answers the notice waits for a person.

## 5. Who a notice may reach while the system is being tested
- `EMAIL_NOTICES_ENABLED` must be exactly `true` (off by default).
- `EMAIL_NOTICES_ALLOWED_RECIPIENTS` (comma-separated, exact and case-insensitive match) is **required outside the production deployment** (`VERCEL_ENV` is not `production`): with no list nothing is sent to anyone. A recipient that is not listed is skipped without a request.
- `EMAIL_NOTICES_MAX_PER_RUN` bounds one run (default 20).
- The database hands a notice out only for a business flagged for billing tests while `pilot_only` is on.
