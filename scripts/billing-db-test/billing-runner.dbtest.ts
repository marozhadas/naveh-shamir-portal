import { describe, expect, it } from "vitest";
import { dueDateOfCycle } from "@/domain/billing/billing-schedule";
import { decideChargeOutcome } from "@/domain/billing/decide-charge-outcome";
import { PaymentProviderError } from "@/domain/payments/payment-provider";
import { runDueCharges, sweepAndEscalate, toApplyRequest } from "@/lib/billing/charge-runner";
import { reconcileOneAttempt, reconcileOpenAttempts } from "@/lib/billing/reconcile";
import { createIsolatedDatabase, cryptoRandomUuid, seed, type Isolated } from "./db";
import { mockProvider, paymentResult } from "./mock-provider";
import { createPgBillingStore, withOverrides } from "./pg-store";

/**
 * Stage 2C-3: the whole connection - runner, atomic outcome, candidates, reconciliation - against a REAL local Postgres and a MOCK of
 * SUMIT. Every test gets its own throw-away database. No network, no payment call, nothing live. (Skipped without TEST_DATABASE_URL.)
 */
const enabled = Boolean(process.env.TEST_DATABASE_URL);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Ctx = { db: Isolated; store: ReturnType<typeof createPgBillingStore>; q: Isolated["pool"]["query"] };
async function withDb(fn: (ctx: Ctx) => Promise<void>, settings = "automatic_billing_enabled = true"): Promise<void> {
  const db = await createIsolatedDatabase(process.env.TEST_DATABASE_URL);
  try {
    if (settings) await db.pool.query(`update public.billing_settings set ${settings}`);
    await fn({ db, store: createPgBillingStore(db.pool), q: db.pool.query.bind(db.pool) as Isolated["pool"]["query"] });
  } finally {
    await db.drop();
  }
}
const run = (store: Ctx["store"], provider: ReturnType<typeof mockProvider>["provider"], extra: Partial<Parameters<typeof runDueCharges>[0]> = {}) =>
  runDueCharges({ store, provider, now: () => new Date(), environment: "test", runId: cryptoRandomUuid(), ...extra });
const one = async (ctx: Ctx, sql: string, params: unknown[] = []) => (await ctx.db.pool.query(sql, params)).rows[0];
const rowsOf = async (ctx: Ctx, sql: string, params: unknown[] = []) => (await ctx.db.pool.query(sql, params)).rows;
const attemptOf = (ctx: Ctx, sub: string) => one(ctx, "select * from public.billing_charge_attempts where subscription_id = $1 order by attempt_no desc limit 1", [sub]);
const subOf = (ctx: Ctx, sub: string) => one(ctx, "select * from public.business_subscriptions where id = $1", [sub]);
const count = async (ctx: Ctx, table: string, where = "true", params: unknown[] = []) => Number((await one(ctx, `select count(*)::int as n from public.${table} where ${where}`, params)).n);

describe.skipIf(!enabled)("the charge runner against a real local Postgres and a mocked SUMIT", () => {
  describe("the happy path and the switch", () => {
    it("billing OFF (the default): nothing is examined, claimed or charged", async () => {
      await withDb(async (ctx) => {
        await seed(ctx.db.pool);
        const { provider, calls } = mockProvider();
        const report = await run(ctx.store, provider);
        expect(report.disabled).toBe(true);
        expect(calls.charge).toHaveLength(0);
        expect(await count(ctx, "billing_charge_attempts")).toBe(0);
      }, "");
    });

    it("a due first charge: ONE request with the right fields; the whole outcome is recorded; the next run charges nothing", async () => {
      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool);
        const { provider, calls } = mockProvider();
        const report = await run(ctx.store, provider);
        expect(report).toMatchObject({ examined: 1, charged: 1, failed: 0, uncertain: 0, providerCalls: 1 });
        expect(calls.charge).toHaveLength(1);
        expect(calls.charge[0]).toMatchObject({ customerId: "2503329106", amountAgorot: 3900, vatIncluded: true, sendDocumentByEmail: true, description: "Plus - Naveh Shamir" });
        expect(calls.charge[0].uniqueKey).toMatch(/^NS-[0-9a-f]{16}$/);
        expect(calls.other + calls.getPayment.length + calls.listPayments.length).toBe(0);

        const sub = await subOf(ctx, s.sub);
        const dueNext = dueDateOfCycle(new Date(sub.trial_ends_at), "monthly", 1);
        expect(sub.status).toBe("active");
        expect(new Date(sub.current_period_started_at).toISOString()).toBe(new Date(sub.trial_ends_at).toISOString());
        expect(new Date(sub.current_period_ends_at).toISOString()).toBe(dueNext.toISOString());
        expect(new Date(sub.next_billing_at).toISOString()).toBe(dueNext.toISOString());
        expect(sub.provider_last_transaction_id).toBe("PAY-1");
        expect(sub.last_payment_succeeded_at).not.toBeNull();
        expect((await one(ctx, "select active_plan_id from public.business_registrations where id = $1", [s.reg])).active_plan_id).toBe("plus");

        const tx = await rowsOf(ctx, "select * from public.billing_transactions where subscription_id = $1", [s.sub]);
        expect(tx).toHaveLength(1);
        expect(tx[0]).toMatchObject({ provider: "sumit", kind: "charge", status: "succeeded", amount_agorot: 3900, provider_payment_id: "PAY-1", provider_document_id: "DOC-1" });
        expect(await count(ctx, "business_events_log", "business_registration_id = $1 and event_type = 'subscription_activated'", [s.reg])).toBe(1);

        const attempt = await attemptOf(ctx, s.sub);
        expect(attempt).toMatchObject({ status: "succeeded", mode: "capture", provider_payment_id: "PAY-1", provider_document_id: "DOC-1", provider_valid: true, provider_amount_agorot: 3900, provider_customer_id: "2503329106" });
        expect(attempt.request_sent_at).not.toBeNull();
        expect(attempt.answered_at).not.toBeNull();
        expect(attempt.correlation_ref).toBe(calls.charge[0].uniqueKey);

        const again = await run(ctx.store, provider);
        expect(again.examined).toBe(0);
        expect(calls.charge).toHaveLength(1);
      });
    });

    it("two runners at the same moment over 10 due subscriptions: every subscription is charged exactly once", async () => {
      await withDb(async (ctx) => {
        const subs = await Promise.all(Array.from({ length: 10 }, () => seed(ctx.db.pool)));
        const { provider, calls } = mockProvider({
          charge: async (input, n) => {
            await sleep(15);
            return paymentResult({ paymentId: `PAY-${n}`, documentId: `DOC-${n}`, amountAgorot: input.amountAgorot });
          },
        });
        const [a, b] = await Promise.all([run(ctx.store, provider), run(ctx.store, provider)]);
        expect(a.charged + b.charged).toBe(10);
        expect(calls.charge).toHaveLength(10);
        expect(new Set(calls.charge.map((c) => c.uniqueKey)).size).toBe(10);
        expect(await count(ctx, "billing_charge_attempts")).toBe(10);
        expect(await count(ctx, "billing_transactions", "kind = 'charge'")).toBe(10);
        for (const s of subs) expect((await subOf(ctx, s.sub)).status).toBe("active");
      });
    });
  });

  describe("a charge that fails or is uncertain", () => {
    it("a provider business error opens the 7-day grace (page stays live), records a failed row and an attention item, and is NEVER retried", async () => {
      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool);
        const { provider, calls } = mockProvider({
          charge: () => {
            throw new PaymentProviderError("rejected", "rejected", "Missing organization details");
          },
        });
        const report = await run(ctx.store, provider);
        expect(report).toMatchObject({ failed: 1, charged: 0 });
        const sub = await subOf(ctx, s.sub);
        expect(sub.status).toBe("grace-period");
        expect(sub.payment_failure_reason).toBe("Missing organization details");
        const graceDays = (new Date(sub.grace_period_ends_at).getTime() - new Date(sub.payment_failed_at).getTime()) / 86_400_000;
        expect(graceDays).toBeCloseTo(7, 3);
        expect(await rowsOf(ctx, "select kind, status, provider_transaction_id from public.billing_transactions where subscription_id = $1", [s.sub])).toEqual([{ kind: "failed", status: "failed", provider_transaction_id: expect.stringMatching(/^attempt:/) }]);
        expect(await count(ctx, "business_events_log", "event_type = 'payment_failed'")).toBe(1);
        expect(await count(ctx, "billing_events", "event_type = 'failed-unverified' and status = 'failed'")).toBe(1);
        expect((await attemptOf(ctx, s.sub)).status).toBe("failed");
        await run(ctx.store, provider);
        await run(ctx.store, provider);
        expect(calls.charge).toHaveLength(1); // no automatic retry, however many runs
      });
    });

    it("every uncertain answer (network error, unconfirmed result) changes nothing and blocks the subscription - no retry", async () => {
      await withDb(async (ctx) => {
        const a = await seed(ctx.db.pool);
        const b = await seed(ctx.db.pool);
        const { provider, calls } = mockProvider({
          charge: (input, n) => {
            if (n === 1) throw new PaymentProviderError("network", "timeout");
            return paymentResult({ paymentId: "PAY-X", status: "unconfirmed", unconfirmedReason: "reported-not-valid", requiresReconciliation: true, reportedValid: false, amountAgorot: input.amountAgorot });
          },
        });
        const report = await run(ctx.store, provider);
        expect(report).toMatchObject({ uncertain: 2, charged: 0, failed: 0 });
        for (const s of [a, b]) {
          expect((await subOf(ctx, s.sub)).status).toBe("trialing");
          expect((await attemptOf(ctx, s.sub)).status).toBe("uncertain");
        }
        expect(await count(ctx, "billing_transactions")).toBe(0);
        expect(await count(ctx, "billing_events", "event_type = 'uncertain-needs-reconciliation'")).toBe(2);
        await run(ctx.store, provider);
        expect(calls.charge).toHaveLength(2);
      });
    });

    it("an uncertain charge stays visible: escalated after the configured hours (once), and a TRIALING subscription is held only for uncertain_hold_days - the attempt itself stays open", async () => {
      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool);
        const { provider } = mockProvider({
          charge: () => {
            throw new PaymentProviderError("network", "timeout");
          },
        });
        await run(ctx.store, provider);
        await ctx.db.pool.query("update public.business_subscriptions set trial_ends_at = now() - interval '20 days' where id = $1", [s.sub]);

        expect(await ctx.store.escalateUncertainAttempts()).toBe(0); // too young
        await ctx.db.pool.query("update public.billing_charge_attempts set claimed_at = now() - interval '4 days' where subscription_id = $1", [s.sub]);
        expect(await ctx.store.escalateUncertainAttempts()).toBe(1);
        expect(await ctx.store.escalateUncertainAttempts()).toBe(0); // once
        expect((await attemptOf(ctx, s.sub)).escalated_at).not.toBeNull();
        expect(await count(ctx, "billing_events", "event_type = 'uncertain-escalated' and status = 'failed'")).toBe(1);

        await ctx.db.pool.query("select public.expire_due_trials()");
        expect((await subOf(ctx, s.sub)).status).toBe("trialing"); // 4 days < 7: still held (we may have been paid)

        await ctx.db.pool.query("update public.billing_charge_attempts set claimed_at = now() - interval '8 days' where subscription_id = $1", [s.sub]);
        await ctx.db.pool.query("select public.expire_due_trials()");
        expect((await subOf(ctx, s.sub)).status).toBe("expired"); // 8 days > 7: no longer held ...
        expect((await attemptOf(ctx, s.sub)).status).toBe("uncertain"); // ... but the attempt stays open and escalated,
        const claim = await ctx.store.claim({ subscriptionId: s.sub, runId: cryptoRandomUuid(), environment: "test", cycleIndex: 0, kind: "charge", amountAgorot: 3900, dueAt: new Date(), periodStart: new Date(), periodEnd: new Date(Date.now() + 86_400_000), mode: "capture", afterCustomerConfirmation: false });
        expect(claim.attemptId).toBeNull(); // ... and nothing may be charged again
      });
    });

    it("the first-charge window is an explicit setting, separate from the 7-day grace", async () => {
      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool, { endsInDays: -2 });
        await ctx.db.pool.query("select public.expire_due_trials()");
        expect((await subOf(ctx, s.sub)).status).toBe("trialing"); // 2 days after the end, window 3
        await ctx.db.pool.query("update public.billing_settings set first_charge_window_days = 1");
        await ctx.db.pool.query("select public.expire_due_trials()");
        expect((await subOf(ctx, s.sub)).status).toBe("expired"); // window 1
        await expect(ctx.db.pool.query("update public.billing_settings set first_charge_window_days = 0")).rejects.toThrow();
      });
    });
  });

  describe("a dry run (authorise-only) can never pay, create revenue or activate anything", () => {
    it("a dry-run attempt is recorded as authorised and NOTHING else changes - and it is not re-authorised on every run", async () => {
      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool);
        const { provider, calls } = mockProvider({ dryRun: true });
        const report = await run(ctx.store, provider);
        expect(report).toMatchObject({ authorised: 1, charged: 0, failed: 0, uncertain: 0 });
        const attempt = await attemptOf(ctx, s.sub);
        expect(attempt).toMatchObject({ mode: "authorise-only", status: "authorised" });
        const sub = await subOf(ctx, s.sub);
        expect(sub.status).toBe("trialing");
        expect(sub.last_payment_succeeded_at).toBeNull();
        expect(sub.current_period_started_at).toBeNull();
        expect((await one(ctx, "select active_plan_id from public.business_registrations where id = $1", [s.reg])).active_plan_id).toBe("basic");
        expect(await count(ctx, "billing_transactions")).toBe(0);
        expect(await count(ctx, "business_events_log", "event_type in ('subscription_activated', 'payment_recovered', 'payment_failed')")).toBe(0);
        expect(Number((await one(ctx, "select count(*)::int as n from public.billing_charge_attempts where subscription_id = $1 and status = 'succeeded'", [s.sub])).n)).toBe(0);
        await run(ctx.store, provider);
        expect(calls.charge).toHaveLength(1); // not again within a day
      });
    });

    it("the database itself refuses to make a dry run paid: no 'succeeded', no apply as paid, no transaction row, no production dry run", async () => {
      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool);
        const claim = await ctx.store.claim({ subscriptionId: s.sub, runId: cryptoRandomUuid(), environment: "test", cycleIndex: 0, kind: "charge", amountAgorot: 3900, dueAt: new Date(Date.now() - 86_400_000), periodStart: new Date(Date.now() - 86_400_000), periodEnd: new Date(Date.now() + 29 * 86_400_000), mode: "authorise-only", afterCustomerConfirmation: false });
        expect(claim.attemptId).not.toBeNull();
        const id = claim.attemptId as string;
        await expect(ctx.db.pool.query("update public.billing_charge_attempts set status = 'succeeded', finished_at = now(), provider_payment_id = 'X' where id = $1", [id])).rejects.toThrow(/mode_status/);
        await expect(ctx.db.pool.query("select * from public.finish_charge_attempt($1, 'succeeded', 'X', null, null, null)", [id])).rejects.toThrow(/mode_status/);
        await expect(ctx.db.pool.query("select * from public.apply_charge_outcome($1, 'succeeded', 'X')", [id])).rejects.toThrow(/never be recorded as paid/);
        await expect(
          ctx.db.pool.query("insert into public.billing_transactions (provider, provider_transaction_id, kind, status, amount_agorot, occurred_at, attempt_id) values ('sumit', 'tx-dry', 'charge', 'succeeded', 3900, now(), $1)", [id]),
        ).rejects.toThrow(/no revenue/);
        // apply_charge_outcome with a patch and a transaction on a dry run: only the attempt changes
        await ctx.db.pool.query("select * from public.apply_charge_outcome($1, 'authorised', 'AUTH-1', null, null, null, null, $2::jsonb, $3::jsonb, 'subscription_activated', true, null)", [
          id,
          JSON.stringify({ status: "active", last_payment_succeeded_at: new Date().toISOString() }),
          JSON.stringify({ providerTransactionId: 'AUTH-1', kind: "charge", status: "succeeded", amountAgorot: 3900, occurredAt: new Date().toISOString(), failureReason: null }),
        ]);
        expect((await subOf(ctx, s.sub)).status).toBe("trialing");
        expect(await count(ctx, "billing_transactions")).toBe(0);
        expect(await count(ctx, "business_events_log", "event_type = 'subscription_activated'")).toBe(0);
        expect((await one(ctx, "select active_plan_id from public.business_registrations where id = $1", [s.reg])).active_plan_id).toBe("basic");
        // and a capture attempt can never be 'authorised'
        const s2 = await seed(ctx.db.pool);
        const c2 = await ctx.store.claim({ subscriptionId: s2.sub, runId: cryptoRandomUuid(), environment: "test", cycleIndex: 0, kind: "charge", amountAgorot: 3900, dueAt: new Date(Date.now() - 86_400_000), periodStart: new Date(Date.now() - 86_400_000), periodEnd: new Date(Date.now() + 29 * 86_400_000), mode: "capture", afterCustomerConfirmation: false });
        await expect(ctx.db.pool.query("select * from public.apply_charge_outcome($1, 'authorised')", [c2.attemptId])).rejects.toThrow(/never be recorded as authorised/);
        // production: no dry run at all
        await ctx.db.pool.query("update public.billing_settings set customer_failure_notices_ready = true");
        const s3 = await seed(ctx.db.pool);
        await expect(
          ctx.store.claim({ subscriptionId: s3.sub, runId: cryptoRandomUuid(), environment: "production", cycleIndex: 0, kind: "charge", amountAgorot: 3900, dueAt: new Date(Date.now() - 86_400_000), periodStart: new Date(Date.now() - 86_400_000), periodEnd: new Date(Date.now() + 29 * 86_400_000), mode: "authorise-only", afterCustomerConfirmation: false }),
        ).rejects.toThrow(/production_capture/);
      });
    });

    it("the runner refuses a dry run in production before anything is claimed or sent", async () => {
      await withDb(async (ctx) => {
        await seed(ctx.db.pool);
        const { provider, calls } = mockProvider({ dryRun: true });
        const report = await run(ctx.store, provider, { environment: "production" });
        expect(report.blocked === "production-notices-not-ready" || report.blocked === "dry-run-in-production").toBe(true);
        await ctx.db.pool.query("update public.billing_settings set customer_failure_notices_ready = true");
        const second = await run(ctx.store, provider, { environment: "production" });
        expect(second.blocked).toBe("dry-run-in-production");
        expect(calls.charge).toHaveLength(0);
        expect(await count(ctx, "billing_charge_attempts")).toBe(0);
      });
    });
  });

  describe("production is gated by customer failure notices (policy H)", () => {
    it("blocked until they are ready; then a capture charge records its environment", async () => {
      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool);
        const { provider, calls } = mockProvider();
        const blocked = await run(ctx.store, provider, { environment: "production" });
        expect(blocked.blocked).toBe("production-notices-not-ready");
        expect(calls.charge).toHaveLength(0);
        await ctx.db.pool.query("update public.billing_settings set customer_failure_notices_ready = true");
        const report = await run(ctx.store, provider, { environment: "production" });
        expect(report.charged).toBe(1);
        expect((await attemptOf(ctx, s.sub)).environment).toBe("production");
      });
    });
  });

  describe("crashes: after SUMIT answers, no second charge is ever sent and the evidence is kept for reconciliation", () => {
    async function makeStale(ctx: Ctx, sub: string) {
      await ctx.db.pool.query("update public.billing_charge_attempts set claimed_at = now() - interval '2 hours' where subscription_id = $1", [sub]);
      return ctx.store.sweepStaleClaims(30);
    }
    const tryClaim = (ctx: Ctx, sub: string) =>
      ctx.store.claim({ subscriptionId: sub, runId: cryptoRandomUuid(), environment: "test", cycleIndex: 0, kind: "charge", amountAgorot: 3900, dueAt: new Date(Date.now() - 86_400_000), periodStart: new Date(Date.now() - 86_400_000), periodEnd: new Date(Date.now() + 29 * 86_400_000), mode: "capture", afterCustomerConfirmation: false });

    it("crash AFTER the answer was written down but BEFORE the outcome was applied: the payment id is kept; re-running sends nothing; a read-back confirms; a person records it once", async () => {
      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool);
        const { provider, calls } = mockProvider({
          getPayment: () => paymentResult({ paymentId: "PAY-1", mode: "unknown", status: "unconfirmed", unconfirmedReason: "read-back", requiresReconciliation: true }),
        });
        const crashing = withOverrides(ctx.store, {
          applyOutcome: async () => {
            throw new Error("the process died");
          },
        });
        const report = await run(crashing, provider);
        expect(report.aborted).toBe("could-not-save-outcome");
        expect(calls.charge).toHaveLength(1);

        const attempt = await attemptOf(ctx, s.sub);
        expect(attempt).toMatchObject({ status: "claimed", provider_payment_id: "PAY-1", provider_document_id: "DOC-1", provider_valid: true, provider_amount_agorot: 3900 });
        expect(attempt.request_sent_at).not.toBeNull();
        expect(attempt.answered_at).not.toBeNull();
        expect((await subOf(ctx, s.sub)).status).toBe("trialing");
        expect(await count(ctx, "billing_transactions")).toBe(0);

        // the next runs cannot send another charge: the subscription is not even a candidate, and a claim is refused
        const healthy = await run(ctx.store, provider);
        expect(healthy.examined).toBe(0);
        expect((await tryClaim(ctx, s.sub)).refusedReason).toBe("open-attempt");
        expect(calls.charge).toHaveLength(1);

        // the stale claim becomes uncertain (never free), then a read-back by the recorded id finds the payment
        expect(await makeStale(ctx, s.sub)).toBe(1);
        const reconciled = await reconcileOpenAttempts({ store: ctx.store, provider, now: () => new Date() });
        expect(reconciled).toMatchObject({ examined: 1, found: 1 });
        expect(calls.getPayment).toEqual(["PAY-1"]);
        expect(calls.listPayments).toHaveLength(0);
        expect(await attemptOf(ctx, s.sub)).toMatchObject({ status: "uncertain", reconciliation_result: "payment-found", reconciliation_payment_id: "PAY-1" });
        expect((await subOf(ctx, s.sub)).status).toBe("trialing"); // finding it released and paid NOTHING by itself

        // a person confirms: the payment is recorded, once
        const open = (await ctx.store.listOpenAttempts())[0];
        const decision = decideChargeOutcome({
          subscription: { status: "trialing", paymentFailedAt: null, gracePeriodEndsAt: null },
          cycle: { cycleIndex: 0, dueAt: new Date((await subOf(ctx, s.sub)).trial_ends_at), nextDueAt: dueDateOfCycle(new Date((await subOf(ctx, s.sub)).trial_ends_at), "monthly", 1), amountAgorot: open.amountAgorot },
          attemptId: open.attemptId,
          outcome: { kind: "succeeded", providerPaymentId: "PAY-1", providerDocumentId: "DOC-1" },
          now: new Date(),
        });
        const request = toApplyRequest({ attemptId: open.attemptId, outcome: { kind: "succeeded", providerPaymentId: "PAY-1", providerDocumentId: "DOC-1" }, decision, result: null });
        await ctx.store.applyOutcome(request);
        await ctx.store.applyOutcome(request); // repeating it changes nothing
        expect((await subOf(ctx, s.sub)).status).toBe("active");
        expect(await count(ctx, "billing_transactions", "provider_payment_id = 'PAY-1'")).toBe(1);
        expect(await count(ctx, "business_events_log", "event_type = 'subscription_activated'")).toBe(1);
        expect((await attemptOf(ctx, s.sub)).status).toBe("succeeded");
        expect(calls.charge).toHaveLength(1);
      });
    });

    it("crash BEFORE the answer was written down too (nothing but the request mark survives): re-running sends nothing; the customer's payments are listed and matched", async () => {
      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool);
        const { provider, calls } = mockProvider();
        const crashing = withOverrides(ctx.store, {
          recordProviderAnswer: async () => {
            throw new Error("the process died");
          },
          applyOutcome: async () => {
            throw new Error("the process died");
          },
        });
        const report = await run(crashing, provider);
        expect(report.aborted).toBe("could-not-save-outcome");
        expect(calls.charge).toHaveLength(1); // SUMIT was asked and answered, but we saved nothing
        const attempt = await attemptOf(ctx, s.sub);
        expect(attempt).toMatchObject({ status: "claimed", provider_payment_id: null, provider_customer_id: "2503329106" });
        expect(attempt.request_sent_at).not.toBeNull();
        expect(attempt.correlation_ref).toBe(calls.charge[0].uniqueKey);

        expect((await run(ctx.store, provider)).examined).toBe(0);
        expect((await tryClaim(ctx, s.sub)).refusedReason).toBe("open-attempt");
        expect(calls.charge).toHaveLength(1);

        expect(await makeStale(ctx, s.sub)).toBe(1);
        const open = (await ctx.store.listOpenAttempts())[0];
        const now = new Date();
        const payment = (overrides = {}) => paymentResult({ paymentId: "PAY-FOUND", mode: "unknown", status: "unconfirmed", unconfirmedReason: "read-back", requiresReconciliation: true, ...overrides });
        const listOf = (payments: ReturnType<typeof payment>[], complete = true) => mockProvider({ listPayments: () => ({ payments, complete }) }).provider;

        expect(await reconcileOneAttempt(open, listOf([payment()]), now)).toMatchObject({ result: "payment-found", paymentId: "PAY-FOUND" });
        expect(await reconcileOneAttempt(open, listOf([payment(), payment({ paymentId: "PAY-2" })]), now)).toMatchObject({ result: "ambiguous" });
        expect(await reconcileOneAttempt(open, listOf([payment({ amountAgorot: 4900 }), payment({ customerId: "999" }), payment({ reportedValid: false }), payment({ occurredAt: new Date(Date.now() - 86_400_000).toISOString() })]), now)).toMatchObject({ result: "payment-not-found" });
        expect(await reconcileOneAttempt(open, listOf([], false), now)).toMatchObject({ result: "inconclusive" });
        const empty = await reconcileOneAttempt(open, listOf([]), now);
        expect(empty.result).toBe("payment-not-found");
        expect(empty.note).toMatch(/NOT proof/);
        expect(await reconcileOneAttempt(open, mockProvider({ listPayments: () => { throw new PaymentProviderError("network", "down"); } }).provider, now)).toMatchObject({ result: "inconclusive" });
        expect(calls.charge).toHaveLength(1);
      });
    });

    it("crash after the claim but before the request was marked: NOTHING is sent, the attempt stays open, re-running sends nothing, and the reconciliation says the request was never marked", async () => {
      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool);
        const { provider, calls } = mockProvider({ listPayments: () => ({ payments: [], complete: true }) });
        const crashing = withOverrides(ctx.store, {
          markRequestSent: async () => {
            throw new Error("the process died");
          },
        });
        const report = await run(crashing, provider);
        expect(report.aborted).toBe("could-not-mark-request");
        expect(calls.charge).toHaveLength(0);
        const attempt = await attemptOf(ctx, s.sub);
        expect(attempt).toMatchObject({ status: "claimed", request_sent_at: null });
        expect((await run(ctx.store, provider)).examined).toBe(0);
        expect(calls.charge).toHaveLength(0);
        expect(await makeStale(ctx, s.sub)).toBe(1);
        const reconciled = await reconcileOpenAttempts({ store: ctx.store, provider, now: () => new Date() });
        expect(reconciled.notFound).toBe(1);
        expect((await attemptOf(ctx, s.sub)).reconciliation_note).toMatch(/never marked as sent/);
      });
    });

    it("the request of an attempt can be marked, and therefore sent, only once", async () => {
      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool);
        const claim = await tryClaim(ctx, s.sub);
        await ctx.store.markRequestSent(claim.attemptId as string);
        await expect(ctx.store.markRequestSent(claim.attemptId as string)).rejects.toThrow(/never sent twice/);
        await expect(ctx.store.recordProviderAnswer({ attemptId: claim.attemptId as string, providerPaymentId: "PAY-1", providerDocumentId: null, providerStatus: "000", providerValid: true, providerAmountAgorot: 3900 })).resolves.toBeUndefined();
        await expect(ctx.store.recordProviderAnswer({ attemptId: claim.attemptId as string, providerPaymentId: "PAY-2", providerDocumentId: null, providerStatus: "000", providerValid: true, providerAmountAgorot: 3900 })).rejects.toThrow(/another provider answer/);
      });
    });
  });

  describe("the atomic record of an outcome", () => {
    async function claimed(ctx: Ctx, s: { sub: string }) {
      const claim = await ctx.store.claim({ subscriptionId: s.sub, runId: cryptoRandomUuid(), environment: "test", cycleIndex: 0, kind: "charge", amountAgorot: 3900, dueAt: new Date(Date.now() - 86_400_000), periodStart: new Date(Date.now() - 86_400_000), periodEnd: new Date(Date.now() + 29 * 86_400_000), mode: "capture", afterCustomerConfirmation: false });
      return claim.attemptId as string;
    }
    const tx = (amount = 3900) => JSON.stringify({ providerTransactionId: "PAY-A", kind: "charge", status: "succeeded", amountAgorot: amount, occurredAt: new Date().toISOString(), failureReason: null });
    const patch = JSON.stringify({ status: "active", last_payment_succeeded_at: new Date().toISOString(), next_billing_at: new Date(Date.now() + 30 * 86_400_000).toISOString() });

    it("a problem anywhere rolls EVERYTHING back: a wrong amount, an unknown column, a forbidden status", async () => {
      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool);
        const id = await claimed(ctx, s);
        const before = await subOf(ctx, s.sub);
        const call = (patchJson: string, txJson: string | null) => ctx.db.pool.query("select * from public.apply_charge_outcome($1, 'succeeded', 'PAY-A', 'DOC-A', null, '000', null, $2::jsonb, $3::jsonb, 'subscription_activated', true, null)", [id, patchJson, txJson]);
        await expect(call(patch, tx(3800))).rejects.toThrow(/not the amount that was asked/);
        await expect(call(JSON.stringify({ status: "active", plan_id: "premium" }), tx())).rejects.toThrow(/may not be written/);
        await expect(call(JSON.stringify({ status: "canceled" }), tx())).rejects.toThrow(/active or grace-period/);
        expect(await subOf(ctx, s.sub)).toEqual(before); // untouched
        expect((await attemptOf(ctx, s.sub)).status).toBe("claimed");
        expect(await count(ctx, "billing_transactions")).toBe(0);
        expect(await count(ctx, "business_events_log", "event_type = 'subscription_activated'")).toBe(0);
        await call(patch, tx()); // the right one works
        expect((await subOf(ctx, s.sub)).status).toBe("active");
      });
    });

    it("recording the same result twice writes one transaction and one event; a conflicting second result is refused", async () => {
      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool);
        const id = await claimed(ctx, s);
        const apply = () => ctx.db.pool.query("select * from public.apply_charge_outcome($1, 'succeeded', 'PAY-A', 'DOC-A', '10000', '000', null, $2::jsonb, $3::jsonb, 'subscription_activated', true, null)", [id, patch, tx()]);
        await apply();
        await apply();
        expect(await count(ctx, "billing_transactions", "provider_payment_id = 'PAY-A'")).toBe(1);
        expect(await count(ctx, "business_events_log", "event_type = 'subscription_activated'")).toBe(1);
        expect(await one(ctx, "select provider_document_number from public.billing_transactions where provider_payment_id = 'PAY-A'")).toEqual({ provider_document_number: "10000" });
        await expect(ctx.db.pool.query("select * from public.apply_charge_outcome($1, 'succeeded', 'PAY-B', null, null, null, null, $2::jsonb, $3::jsonb, null, false, null)", [id, patch, tx()])).rejects.toThrow(/invalid transition/);
        await expect(ctx.db.pool.query("select * from public.apply_charge_outcome($1, 'rejected')", [id])).rejects.toThrow(/invalid transition/);
      });
    });

    it("two simultaneous applications of the same outcome: one transaction, one event", async () => {
      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool);
        const id = await claimed(ctx, s);
        const apply = () => ctx.db.pool.query("select * from public.apply_charge_outcome($1, 'succeeded', 'PAY-A', 'DOC-A', null, '000', null, $2::jsonb, $3::jsonb, 'subscription_activated', true, null)", [id, patch, tx()]);
        await Promise.all([apply(), apply(), apply(), apply()]);
        expect(await count(ctx, "billing_transactions", "provider_payment_id = 'PAY-A'")).toBe(1);
        expect(await count(ctx, "business_events_log", "event_type = 'subscription_activated'")).toBe(1);
      });
    });
  });

  describe("the candidates and the price hold", () => {
    it("only subscriptions that may be due are listed", async () => {
      await withDb(async (ctx) => {
        const due = await seed(ctx.db.pool);
        await seed(ctx.db.pool, { endsInDays: 5 }); // not due yet
        await seed(ctx.db.pool, { provider: "payme" });
        await seed(ctx.db.pool, { provider: null });
        await seed(ctx.db.pool, { billingTest: false }); // outside the pilot
        await seed(ctx.db.pool, { status: "grace-period" });
        await seed(ctx.db.pool, { status: "canceled" });
        await seed(ctx.db.pool, { registrationStatus: "pending" });
        const cancelling = await seed(ctx.db.pool);
        await ctx.db.pool.query("update public.business_subscriptions set next_billing_at = null where id = $1", [cancelling.sub]);
        const open = await seed(ctx.db.pool);
        await ctx.store.claim({ subscriptionId: open.sub, runId: cryptoRandomUuid(), environment: "test", cycleIndex: 0, kind: "charge", amountAgorot: 3900, dueAt: new Date(Date.now() - 86_400_000), periodStart: new Date(Date.now() - 86_400_000), periodEnd: new Date(Date.now() + 29 * 86_400_000), mode: "capture", afterCustomerConfirmation: false });
        const candidates = await ctx.store.listCandidates(50);
        expect(candidates.map((c) => c.subscriptionId)).toEqual([due.sub]);
        expect(candidates[0]).toMatchObject({ paidCycles: 0, planId: "plus", providerCustomerId: "2503329106", pilotAllowed: true, isLaunchPrice: true, priceAmountIls: 39 });
      });
    });

    it("a charge due after the launch year is HELD: not charged, not in grace, the business stays as it is, one attention item however many runs", async () => {
      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool, { trialStartedAt: new Date(Date.now() - 400 * 86_400_000).toISOString() });
        const { provider, calls } = mockProvider();
        const first = await run(ctx.store, provider);
        const second = await run(ctx.store, provider);
        expect(first.skipped).toEqual({ "price-not-defined": 1 });
        expect(second.skipped).toEqual({ "price-not-defined": 1 });
        expect(calls.charge).toHaveLength(0);
        expect(await count(ctx, "billing_charge_attempts")).toBe(0);
        expect((await subOf(ctx, s.sub)).status).toBe("trialing");
        expect(await count(ctx, "billing_events", "event_type = 'price-not-defined' and status = 'failed'")).toBe(1);
        expect((await one(ctx, "select status from public.business_registrations where id = $1", [s.reg])).status).toBe("approved");
      });
    });
  });

  describe("the sweep", () => {
    it("sweepAndEscalate: a stale claim becomes uncertain, and the same call escalates old uncertain attempts", async () => {
      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool);
        const claim = await ctx.store.claim({ subscriptionId: s.sub, runId: cryptoRandomUuid(), environment: "test", cycleIndex: 0, kind: "charge", amountAgorot: 3900, dueAt: new Date(Date.now() - 86_400_000), periodStart: new Date(Date.now() - 86_400_000), periodEnd: new Date(Date.now() + 29 * 86_400_000), mode: "capture", afterCustomerConfirmation: false });
        await ctx.db.pool.query("update public.billing_charge_attempts set claimed_at = now() - interval '5 days' where id = $1", [claim.attemptId]);
        expect(await sweepAndEscalate(ctx.store, 30)).toEqual({ staleClaims: 1, escalated: 1 });
        expect(await sweepAndEscalate(ctx.store, 30)).toEqual({ staleClaims: 0, escalated: 0 });
      });
    });
  });
});
