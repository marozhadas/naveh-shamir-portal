import { describe, expect, it, vi } from "vitest";
import { dueDateOfCycle } from "@/domain/billing/billing-schedule";
import { PaymentProviderError } from "@/domain/payments/payment-provider";
import { decideChargeOutcome } from "@/domain/billing/decide-charge-outcome";
import { runDueCharges, toApplyRequest } from "@/lib/billing/charge-runner";
import { cancelOwnSubscription, confirmResume, updateCardForSubscription } from "@/lib/billing/customer-actions";
import { deliverPendingNotices, type NoticeSender } from "@/lib/billing/deliver-notices";
import { handleBillingRun, MIN_SECRET_LENGTH } from "@/lib/billing/billing-endpoint";
import { createIsolatedDatabase, cryptoRandomUuid, dueWindow, seed, type Isolated } from "./db";
import { sendWithResend } from "@/lib/email/resend-transport";
import { fakeResend } from "./fake-resend";
import { mockProvider, paymentResult } from "./mock-provider";
import { createPgBillingStore } from "./pg-store";
import { createPgCustomerStore } from "./pg-customer-store";

/**
 * Stage 2C-4: the customer flows - replace the card, confirm a resume, cancel, and the notice outbox - and the scheduler endpoint with its
 * notice step, against a REAL local Postgres and a MOCK of SUMIT. Every test gets its own throw-away database. No network, no payment
 * call, nothing live. (Skipped without TEST_DATABASE_URL.)
 */
// the sender module is server-only in Next; here it runs in plain Node against a LOCAL FAKE of Resend (nothing leaves the machine)
vi.mock("server-only", () => ({}));
const { sendTransactionalNotice } = await import("@/lib/email/transactional-sender");
const enabled = Boolean(process.env.TEST_DATABASE_URL);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Ctx = { db: Isolated; billing: ReturnType<typeof createPgBillingStore>; customers: ReturnType<typeof createPgCustomerStore> };
async function withDb(fn: (ctx: Ctx) => Promise<void>, settings = "automatic_billing_enabled = true"): Promise<void> {
  const db = await createIsolatedDatabase(process.env.TEST_DATABASE_URL);
  try {
    if (settings) await db.pool.query(`update public.billing_settings set ${settings}`);
    await fn({ db, billing: createPgBillingStore(db.pool), customers: createPgCustomerStore(db.pool) });
  } finally {
    await db.drop();
  }
}
const one = async (ctx: Ctx, sql: string, params: unknown[] = []) => (await ctx.db.pool.query(sql, params)).rows[0];
const rowsOf = async (ctx: Ctx, sql: string, params: unknown[] = []) => (await ctx.db.pool.query(sql, params)).rows;
const count = async (ctx: Ctx, table: string, where = "true", params: unknown[] = []) => Number((await one(ctx, `select count(*)::int as n from public.${table} where ${where}`, params)).n);
const subOf = (ctx: Ctx, sub: string) => one(ctx, "select * from public.business_subscriptions where id = $1", [sub]);
const attemptsOf = (ctx: Ctx, sub: string) => rowsOf(ctx, "select * from public.billing_charge_attempts where subscription_id = $1 order by claimed_at, attempt_no", [sub]);

const rejecting = () =>
  mockProvider({
    charge: () => {
      throw new PaymentProviderError("rejected", "rejected", "card declined");
    },
  });
const runSchedule = (ctx: Ctx, provider: ReturnType<typeof mockProvider>["provider"]) => runDueCharges({ store: ctx.billing, provider, now: () => new Date(), environment: "test", runId: cryptoRandomUuid() });

/** A subscription whose first charge was declined: grace-period, the failure notice queued. */
async function failedSubscription(ctx: Ctx) {
  const s = await seed(ctx.db.pool);
  const failing = rejecting();
  const report = await runSchedule(ctx, failing.provider);
  expect(report).toMatchObject({ failed: 1 });
  expect((await subOf(ctx, s.sub)).status).toBe("grace-period");
  await sleep(25); // the card replacement must be strictly later than the failure
  return { ...s, failing };
}
const replaceCardOf = (ctx: Ctx, s: { reg: string; user: string }, provider: ReturnType<typeof mockProvider>["provider"]) =>
  updateCardForSubscription({ customers: ctx.customers, provider }, { registrationId: s.reg, ownerId: s.user, payer: { name: "דנה כהן", email: "dana@example.test", phone: "0501234567" }, singleUseToken: "one-time-token" });
const savingProvider = (extra: Parameters<typeof mockProvider>[0] = {}) => mockProvider({ ...extra, savePaymentMethod: () => ({ customerId: "2503329106", paymentMethodId: "77", cardMask: "XXXXXXXXXXXX1111" }) });
const resume = (ctx: Ctx, s: { reg: string; user: string }, provider: ReturnType<typeof mockProvider>["provider"], amount = 3900) =>
  confirmResume({ billing: ctx.billing, customers: ctx.customers, provider, now: () => new Date(), environment: "test", newRunId: cryptoRandomUuid }, { registrationId: s.reg, ownerId: s.user, confirmedAmountAgorot: amount });
const cancel = (ctx: Ctx, s: { reg: string; user: string }) => cancelOwnSubscription({ customers: ctx.customers, now: () => new Date() }, { registrationId: s.reg, ownerId: s.user });

describe.skipIf(!enabled)("the customer flows against a real local Postgres and a mocked SUMIT", () => {
  describe("replacing the card", () => {
    it("records the replacement with the database's own clock, logs it, and charges nothing", async () => {
      await withDb(async (ctx) => {
        const s = await failedSubscription(ctx);
        const saving = savingProvider();
        const before = await one(ctx, "select * from public.billing_payment_methods where business_registration_id = $1", [s.reg]);
        expect(before.card_updated_at).toBeNull();
        expect(await replaceCardOf(ctx, s, saving.provider)).toEqual({ status: "updated", recoveryNext: true });
        const after = await one(ctx, "select * from public.billing_payment_methods where business_registration_id = $1", [s.reg]);
        expect(after).toMatchObject({ provider_customer_id: "2503329106", provider_payment_method_id: "77", card_mask: "XXXXXXXXXXXX1111" });
        expect(new Date(after.card_updated_at).getTime()).toBeGreaterThan(new Date((await subOf(ctx, s.sub)).payment_failed_at).getTime());
        expect(saving.calls.save).toHaveLength(1);
        expect(saving.calls.charge).toHaveLength(0);
        expect(await count(ctx, "business_events_log", "event_type = 'payment_method_added' and metadata->>'stage' = 'replacement'")).toBe(1);
        expect(await count(ctx, "billing_charge_attempts", "subscription_id = $1", [s.sub])).toBe(1); // only the failed first charge
      });
    });

    it("the database refuses another owner, an ended subscription and a malformed customer id", async () => {
      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool);
        const stranger = await seed(ctx.db.pool);
        const call = (reg: string, owner: string, customer = "2503329106") => ctx.customers.replaceCard({ registrationId: reg, ownerId: owner, customerId: customer, paymentMethodId: null, cardMask: "XXXX1111" });
        await expect(call(s.reg, stranger.user)).rejects.toThrow(/subscription not found/);
        await expect(call(s.reg, s.user, "12; drop table x")).rejects.toThrow(/invalid customer id/);
        await ctx.db.pool.query("update public.business_subscriptions set status = 'canceled' where id = $1", [s.sub]);
        await expect(call(s.reg, s.user)).rejects.toThrow(/ended subscription/);
        expect(await count(ctx, "business_events_log", "event_type = 'payment_method_added'")).toBe(0);
      });
    });

    it("a PayMe subscription is not touched by the SUMIT card flow", async () => {
      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool, { provider: "payme" });
        await expect(ctx.customers.replaceCard({ registrationId: s.reg, ownerId: s.user, customerId: "2503329106", paymentMethodId: null, cardMask: null })).rejects.toThrow(/not a SUMIT subscription/);
        expect(await ctx.customers.getResumeContext(s.reg, s.user)).toBeNull();
      });
    });
  });

  describe("resuming after a failure needs the new card AND the customer's confirmation", () => {
    it("the whole recovery: declined -> nothing without a new card -> new card -> confirmation -> ONE charge -> active again", async () => {
      await withDb(async (ctx) => {
        const s = await failedSubscription(ctx);
        const provider = savingProvider();

        // 1) the schedule never retries by itself
        await runSchedule(ctx, provider.provider);
        await runSchedule(ctx, provider.provider);
        expect(provider.calls.charge).toHaveLength(0);

        // 2) a confirmation alone is not enough: the card was not replaced
        expect(await resume(ctx, s, provider.provider)).toEqual({ status: "refused", reason: "needs-card" });
        expect(provider.calls.charge).toHaveLength(0);
        expect(await count(ctx, "billing_customer_confirmations")).toBe(0);

        // 3) the card is replaced - still nothing is charged
        expect(await replaceCardOf(ctx, s, provider.provider)).toMatchObject({ status: "updated" });
        expect(provider.calls.charge).toHaveLength(0);
        await runSchedule(ctx, provider.provider);
        expect(provider.calls.charge).toHaveLength(0);

        // 4) a confirmation of a different amount than the one due is refused
        expect(await resume(ctx, s, provider.provider, 4900)).toEqual({ status: "refused", reason: "amount-changed" });
        expect(provider.calls.charge).toHaveLength(0);

        // 5) the customer confirms the exact amount: stored, then exactly one charge
        expect(await resume(ctx, s, provider.provider)).toEqual({ status: "paid" });
        expect(provider.calls.charge).toHaveLength(1);
        expect(provider.calls.charge[0]).toMatchObject({ amountAgorot: 3900, vatIncluded: true, sendDocumentByEmail: true, customerId: "2503329106" });

        const sub = await subOf(ctx, s.sub);
        expect(sub.status).toBe("active");
        expect(sub.payment_failed_at).toBeNull();
        expect(sub.grace_period_ends_at).toBeNull();
        expect(new Date(sub.next_billing_at).getTime()).toBe(dueDateOfCycle(new Date(sub.trial_ends_at), "monthly", 1).getTime());
        expect(await count(ctx, "billing_transactions", "kind = 'charge' and status = 'succeeded' and amount_agorot = 3900")).toBe(1);
        expect(await count(ctx, "billing_transactions", "kind = 'failed'")).toBe(1);
        expect(await count(ctx, "business_events_log", "event_type = 'payment_recovered'")).toBe(1);

        const attempts = await attemptsOf(ctx, s.sub);
        expect(attempts.map((a) => a.status)).toEqual(["failed", "succeeded"]);
        expect(attempts[1]).toMatchObject({ after_customer_confirmation: true, cycle_index: 0, mode: "capture" });
        const confirmation = await one(ctx, "select * from public.billing_customer_confirmations");
        expect(confirmation).toMatchObject({ amount_agorot: 3900, consumed_reason: "attempt", attempt_id: attempts[1].id });

        // 6) afterwards nothing can be charged again for this cycle: not by the schedule, not by another confirmation
        await runSchedule(ctx, provider.provider);
        expect(await resume(ctx, s, provider.provider)).toEqual({ status: "refused", reason: "not-needed" });
        expect(provider.calls.charge).toHaveLength(1);
      });
    });

    it("a confirmed retry that is declined again needs a NEW card replacement before the next confirmation, and queues its own notice", async () => {
      await withDb(async (ctx) => {
        const s = await failedSubscription(ctx);
        const provider = savingProvider({
          charge: () => {
            throw new PaymentProviderError("rejected", "rejected", "card declined again");
          },
        });
        await replaceCardOf(ctx, s, provider.provider);
        expect(await resume(ctx, s, provider.provider)).toEqual({ status: "declined" });
        expect(provider.calls.charge).toHaveLength(1);
        expect((await subOf(ctx, s.sub)).status).toBe("grace-period"); // not extended, not recovered

        await sleep(25);
        expect(await resume(ctx, s, provider.provider)).toEqual({ status: "refused", reason: "needs-card" }); // same card: no second try
        expect(provider.calls.charge).toHaveLength(1);

        await replaceCardOf(ctx, s, provider.provider);
        expect(await resume(ctx, s, provider.provider)).toEqual({ status: "declined" });
        expect(provider.calls.charge).toHaveLength(2);

        const notices = await rowsOf(ctx, "select kind, payload from public.billing_notices where subscription_id = $1 order by created_at", [s.sub]);
        expect(notices.map((n) => n.kind)).toEqual(["charge_failed", "charge_failed", "charge_failed"]);
        expect(notices.filter((n) => n.payload.afterConfirmation === true)).toHaveLength(2);
      });
    });

    it("an unclear answer to a confirmed charge blocks everything until a person resolves it - the customer is never charged twice", async () => {
      await withDb(async (ctx) => {
        const s = await failedSubscription(ctx);
        const provider = savingProvider({
          charge: () => {
            throw new PaymentProviderError("network", "timeout");
          },
        });
        await replaceCardOf(ctx, s, provider.provider);
        expect(await resume(ctx, s, provider.provider)).toEqual({ status: "uncertain" });
        expect((await attemptsOf(ctx, s.sub)).map((a) => a.status)).toEqual(["failed", "uncertain"]);
        expect((await subOf(ctx, s.sub)).status).toBe("grace-period");
        expect(await count(ctx, "billing_transactions", "kind in ('charge', 'renewal')")).toBe(0);

        expect(await resume(ctx, s, provider.provider)).toEqual({ status: "refused", reason: "in-progress" });
        await replaceCardOf(ctx, s, provider.provider);
        expect(await resume(ctx, s, provider.provider)).toEqual({ status: "refused", reason: "in-progress" });
        expect(provider.calls.charge).toHaveLength(1);
      });
    });

    it("two simultaneous confirmations (a double click) send ONE charge", async () => {
      await withDb(async (ctx) => {
        const s = await failedSubscription(ctx);
        const provider = savingProvider({
          charge: async (input) => {
            await sleep(60);
            return paymentResult({ amountAgorot: input.amountAgorot });
          },
        });
        await replaceCardOf(ctx, s, provider.provider);
        const results = await Promise.all([resume(ctx, s, provider.provider), resume(ctx, s, provider.provider), resume(ctx, s, provider.provider)]);
        expect(provider.calls.charge).toHaveLength(1);
        expect(results.filter((r) => r.status === "paid")).toHaveLength(1);
        expect(await count(ctx, "billing_transactions", "kind = 'charge' and status = 'succeeded'")).toBe(1);
        expect((await subOf(ctx, s.sub)).status).toBe("active");
      });
    });

    it("past-due works the same way; a customer who is outside the pilot or whose billing is off cannot resume", async () => {
      await withDb(async (ctx) => {
        const s = await failedSubscription(ctx);
        const provider = savingProvider();
        await ctx.db.pool.query("update public.business_subscriptions set status = 'past-due' where id = $1", [s.sub]);
        await replaceCardOf(ctx, s, provider.provider);
        await ctx.db.pool.query("update public.billing_settings set automatic_billing_enabled = false");
        expect(await resume(ctx, s, provider.provider)).toEqual({ status: "refused", reason: "billing-off" });
        await ctx.db.pool.query("update public.billing_settings set automatic_billing_enabled = true");
        await ctx.db.pool.query("update public.business_registrations set billing_test_enabled = false where id = $1", [s.reg]);
        expect(await resume(ctx, s, provider.provider)).toEqual({ status: "refused", reason: "billing-off" });
        await ctx.db.pool.query("update public.business_registrations set billing_test_enabled = true where id = $1", [s.reg]);
        expect(await resume(ctx, s, provider.provider)).toEqual({ status: "paid" });
        expect((await subOf(ctx, s.sub)).status).toBe("active");
        expect(provider.calls.charge).toHaveLength(1);
      });
    });

    it("someone else's subscription cannot be resumed, nor can another owner confirm", async () => {
      await withDb(async (ctx) => {
        const s = await failedSubscription(ctx);
        const stranger = await seed(ctx.db.pool);
        const provider = savingProvider();
        await replaceCardOf(ctx, s, provider.provider);
        expect(await resume(ctx, { reg: s.reg, user: stranger.user }, provider.provider)).toEqual({ status: "refused", reason: "not-found" });
        expect(await ctx.customers.recordConfirmation(s.reg, stranger.user, 3900)).toMatchObject({ refusedReason: "not-found" });
        expect(provider.calls.charge).toHaveLength(0);
      });
    });
  });

  describe("the database itself enforces the confirmation (whatever the application passes)", () => {
    async function prepared(ctx: Ctx) {
      const s = await failedSubscription(ctx);
      await replaceCardOf(ctx, s, savingProvider().provider);
      const sub = await subOf(ctx, s.sub);
      const dueAt = new Date(sub.trial_ends_at);
      const claim = (overrides: { confirm?: boolean; amount?: number } = {}) =>
        ctx.billing.claim({ subscriptionId: s.sub, runId: cryptoRandomUuid(), environment: "test", cycleIndex: 0, kind: "charge", amountAgorot: overrides.amount ?? 3900, dueAt, periodStart: dueAt, periodEnd: dueDateOfCycle(dueAt, "monthly", 1), mode: "capture", afterCustomerConfirmation: overrides.confirm ?? true });
      return { ...s, claim };
    }

    it("a charge after a failure is refused without a stored confirmation, or without the customer's flag", async () => {
      await withDb(async (ctx) => {
        const s = await prepared(ctx);
        expect((await s.claim()).refusedReason).toBe("confirmation-missing");
        expect((await s.claim({ confirm: false })).refusedReason).toBe("needs-customer-confirmation");
        expect(await count(ctx, "billing_charge_attempts", "subscription_id = $1 and status = 'claimed'", [s.sub])).toBe(0);
      });
    });

    it("OUTSIDE THE PILOT nothing can be confirmed or claimed - whatever the application passes: a business that is not flagged for billing tests is out of reach of the whole recovery", async () => {
      await withDb(async (ctx) => {
        const s = await prepared(ctx);
        await ctx.db.pool.query("update public.business_registrations set billing_test_enabled = false where id = $1", [s.reg]);
        expect((await ctx.customers.recordConfirmation(s.reg, s.user, 3900)).refusedReason).toBe("not-in-pilot");
        expect((await s.claim()).refusedReason).toBe("not-in-pilot");
        // and the scheduler never lists it
        expect((await ctx.billing.listCandidates(10)).map((c) => c.subscriptionId)).not.toContain(s.sub);
        expect(await count(ctx, "billing_charge_attempts", "subscription_id = $1 and status = 'claimed'", [s.sub])).toBe(0);
      });
    });

    it("a stored confirmation is checked for freshness, amount, the card update and its own order", async () => {
      await withDb(async (ctx) => {
        const s = await prepared(ctx);
        const stored = await ctx.customers.recordConfirmation(s.reg, s.user, 3900);
        expect(stored.refusedReason).toBeNull();

        expect((await s.claim({ amount: 4900 })).refusedReason).toBe("confirmation-amount-mismatch");

        await ctx.db.pool.query("update public.billing_customer_confirmations set confirmed_at = now() - interval '2 days', expires_at = now() - interval '1 day'");
        expect((await s.claim()).refusedReason).toBe("confirmation-stale");
        await ctx.db.pool.query("update public.billing_customer_confirmations set confirmed_at = now(), expires_at = now() + interval '1 day'");

        await ctx.db.pool.query("update public.billing_payment_methods set card_updated_at = (select payment_failed_at - interval '1 hour' from public.business_subscriptions where id = $1)", [s.sub]);
        expect((await s.claim()).refusedReason).toBe("card-not-updated-after-failure");
        await ctx.db.pool.query("update public.billing_payment_methods set card_updated_at = now()");

        await ctx.db.pool.query("update public.billing_customer_confirmations set confirmed_at = now() - interval '1 hour', expires_at = now() + interval '1 day'");
        expect((await s.claim()).refusedReason).toBe("confirmation-before-card-update");
        expect(await count(ctx, "billing_charge_attempts", "subscription_id = $1 and status = 'claimed'", [s.sub])).toBe(0);
      });
    });

    it("a confirmation is single use: it is consumed by the claim it authorised", async () => {
      await withDb(async (ctx) => {
        const s = await prepared(ctx);
        await ctx.customers.recordConfirmation(s.reg, s.user, 3900);
        const first = await s.claim();
        expect(first.attemptId).not.toBeNull();
        expect((await one(ctx, "select * from public.billing_customer_confirmations")).consumed_reason).toBe("attempt");
        await ctx.db.pool.query("select * from public.finish_charge_attempt($1, 'failed', null, null, null, 'declined')", [first.attemptId]);
        expect((await s.claim()).refusedReason).toBe("confirmation-missing");
      });
    });

    it("recording a confirmation is refused for a healthy subscription, for the wrong price, with billing off, without a new card and with an open attempt; a newer one replaces the older", async () => {
      await withDb(async (ctx) => {
        const s = await prepared(ctx);
        const healthy = await seed(ctx.db.pool);
        expect((await ctx.customers.recordConfirmation(healthy.reg, healthy.user, 3900)).refusedReason).toBe("not-in-trouble");

        expect((await ctx.customers.recordConfirmation(s.reg, s.user, 4900)).refusedReason).toBe("price-mismatch");
        await ctx.db.pool.query("update public.billing_settings set automatic_billing_enabled = false");
        expect((await ctx.customers.recordConfirmation(s.reg, s.user, 3900)).refusedReason).toBe("billing-disabled");
        await ctx.db.pool.query("update public.billing_settings set automatic_billing_enabled = true");

        const cardUpdatedAt = (await one(ctx, "select card_updated_at from public.billing_payment_methods where business_registration_id = $1", [s.reg])).card_updated_at;
        await ctx.db.pool.query("update public.billing_payment_methods set card_updated_at = null where business_registration_id = $1", [s.reg]);
        expect((await ctx.customers.recordConfirmation(s.reg, s.user, 3900)).refusedReason).toBe("card-not-updated-after-failure");
        await ctx.db.pool.query("update public.billing_payment_methods set card_updated_at = $2 where business_registration_id = $1", [s.reg, cardUpdatedAt]);

        await ctx.customers.recordConfirmation(s.reg, s.user, 3900);
        await ctx.customers.recordConfirmation(s.reg, s.user, 3900);
        expect(await count(ctx, "billing_customer_confirmations", "consumed_at is null")).toBe(1);
        expect(await count(ctx, "billing_customer_confirmations", "consumed_reason = 'superseded'")).toBe(1);

        const claimed = await s.claim();
        expect(claimed.attemptId).not.toBeNull();
        expect((await ctx.customers.recordConfirmation(s.reg, s.user, 3900)).refusedReason).toBe("open-attempt");
      });
    });
  });

  describe("cancelling", () => {
    it("a trial: canceled, access to the end of the trial, no more charges, one event and one notice - and a second cancel changes nothing", async () => {
      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool, { endsInDays: 10 });
        const result = await cancel(ctx, s);
        const sub = await subOf(ctx, s.sub);
        expect(result).toMatchObject({ status: "canceled", openAttemptRemains: false });
        expect(sub).toMatchObject({ status: "canceled", cancel_at_period_end: true, next_billing_at: null });
        expect(sub.canceled_at).not.toBeNull();
        expect(new Date(sub.current_period_ends_at).getTime()).toBe(new Date(sub.trial_ends_at).getTime());
        expect(await count(ctx, "business_events_log", "event_type = 'subscription_canceled'")).toBe(1);
        const notices = await rowsOf(ctx, "select kind, status, payload from public.billing_notices");
        expect(notices).toHaveLength(1);
        expect(notices[0]).toMatchObject({ kind: "subscription_canceled", status: "pending" });
        expect(notices[0].payload.accessUntil).toBeTruthy();

        expect(await cancel(ctx, s)).toEqual({ status: "refused", reason: "already-ended" });
        expect(await count(ctx, "billing_notices")).toBe(1);

        // the trial would be due now - a canceled subscription is never charged
        await ctx.db.pool.query("update public.business_subscriptions set trial_ends_at = now() - interval '1 day' where id = $1", [s.sub]);
        const provider = mockProvider();
        expect((await runSchedule(ctx, provider.provider)).examined).toBe(0);
        expect(provider.calls.charge).toHaveLength(0);
        expect((await ctx.billing.claim({ subscriptionId: s.sub, runId: cryptoRandomUuid(), environment: "test", cycleIndex: 0, kind: "charge", amountAgorot: 3900, ...dueWindow(), periodEnd: new Date(Date.now() + 86_400_000), mode: "capture", afterCustomerConfirmation: false })).refusedReason).toBe("subscription-ended");
      });
    });

    it("an active subscription keeps access to the end of the paid period, a grace subscription to the end of the grace; open confirmations are closed", async () => {
      await withDb(async (ctx) => {
        const s = await failedSubscription(ctx);
        await replaceCardOf(ctx, s, savingProvider().provider);
        await ctx.customers.recordConfirmation(s.reg, s.user, 3900);
        const grace = new Date((await subOf(ctx, s.sub)).grace_period_ends_at);
        const result = await cancel(ctx, s);
        expect(result).toMatchObject({ status: "canceled" });
        expect(new Date((await subOf(ctx, s.sub)).current_period_ends_at).getTime()).toBe(grace.getTime());
        expect(await count(ctx, "billing_customer_confirmations", "consumed_reason = 'canceled'")).toBe(1);
        // a canceled subscription cannot be resumed
        expect(await resume(ctx, s, savingProvider().provider)).toEqual({ status: "refused", reason: "not-needed" });

        const active = await seed(ctx.db.pool);
        await runSchedule(ctx, mockProvider().provider);
        expect((await subOf(ctx, active.sub)).status).toBe("active");
        const periodEnd = new Date((await subOf(ctx, active.sub)).current_period_ends_at);
        await cancel(ctx, active);
        expect(new Date((await subOf(ctx, active.sub)).current_period_ends_at).getTime()).toBe(periodEnd.getTime());
        expect((await subOf(ctx, active.sub)).status).toBe("canceled");
      });
    });

    it("another owner cannot cancel; a PayMe subscription is not cancelled by this flow", async () => {
      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool, { endsInDays: 10 });
        const stranger = await seed(ctx.db.pool);
        expect(await cancel(ctx, { reg: s.reg, user: stranger.user })).toEqual({ status: "refused", reason: "not-found" });
        const payme = await seed(ctx.db.pool, { provider: "payme" });
        expect(await cancel(ctx, payme)).toEqual({ status: "refused", reason: "not-found" });
        expect((await subOf(ctx, s.sub)).status).toBe("trialing");
        expect((await subOf(ctx, payme.sub)).status).toBe("trialing");
      });
    });

    it("the cancellation patch is whitelisted and must really cancel (the database does not trust the caller)", async () => {
      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool, { endsInDays: 10 });
        const call = (patch: Record<string, unknown>) => ctx.db.pool.query("select * from public.cancel_sumit_subscription($1, $2, 'trialing', $3::jsonb)", [s.reg, s.user, JSON.stringify(patch)]);
        const good = { status: "canceled", cancel_at_period_end: true, canceled_at: new Date().toISOString(), current_period_ends_at: new Date().toISOString(), next_billing_at: null };
        await expect(call({ ...good, plan_id: "premium" })).rejects.toThrow(/may not be written/);
        await expect(call({ ...good, status: "active" })).rejects.toThrow(/must set status canceled/);
        await expect(call({ ...good, next_billing_at: new Date().toISOString() })).rejects.toThrow(/must set status canceled/);
        await expect(call({ ...good, cancel_at_period_end: false })).rejects.toThrow(/must set status canceled/);
        expect((await subOf(ctx, s.sub)).status).toBe("trialing");
        expect((await call(good)).rows[0]).toMatchObject({ canceled: true });
        const stale = await ctx.db.pool.query("select * from public.cancel_sumit_subscription($1, $2, 'active', $3::jsonb)", [s.reg, s.user, JSON.stringify(good)]);
        expect(stale.rows[0]).toMatchObject({ canceled: false, refused_reason: "already-ended" });
      });
    });

    it("a charge already in flight when the customer cancels is recorded and flagged, but NEVER reactivates the subscription (the canceled state stands)", async () => {
      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool);
        const claim = await ctx.billing.claim({ subscriptionId: s.sub, runId: cryptoRandomUuid(), environment: "test", cycleIndex: 0, kind: "charge", amountAgorot: 3900, ...dueWindow(), periodEnd: new Date(Date.now() + 29 * 86_400_000), mode: "capture", afterCustomerConfirmation: false });
        const attemptId = claim.attemptId as string;
        await ctx.billing.markRequestSent(attemptId);
        const result = await cancel(ctx, s);
        expect(result).toMatchObject({ status: "canceled", openAttemptRemains: true });
        const canceled = await subOf(ctx, s.sub);

        // the runner decided with the state it read BEFORE the cancel (trialing): its outcome says "active"
        const outcome = { kind: "succeeded", providerPaymentId: "PAY-LATE", providerDocumentId: "DOC-LATE" } as const;
        const decision = decideChargeOutcome({
          subscription: { status: "trialing", paymentFailedAt: null, gracePeriodEndsAt: null },
          cycle: { cycleIndex: 0, dueAt: new Date(canceled.trial_ends_at), nextDueAt: dueDateOfCycle(new Date(canceled.trial_ends_at), "monthly", 1), amountAgorot: 3900 },
          attemptId,
          outcome,
          now: new Date(),
        });
        expect(decision.patch).toMatchObject({ status: "active" });
        await ctx.billing.applyOutcome(toApplyRequest({ attemptId, outcome, decision, result: null }));

        const after = await subOf(ctx, s.sub);
        expect(after.status).toBe("canceled");
        expect(after.cancel_at_period_end).toBe(true);
        expect(after.next_billing_at).toBeNull();
        expect(new Date(after.current_period_ends_at).getTime()).toBe(new Date(canceled.current_period_ends_at).getTime());
        expect((await one(ctx, "select active_plan_id from public.business_registrations where id = $1", [s.reg])).active_plan_id).not.toBe("plus");
        expect(await count(ctx, "business_events_log", "event_type in ('subscription_activated', 'payment_recovered')")).toBe(0);
        expect(await count(ctx, "billing_transactions", "provider_payment_id = 'PAY-LATE'")).toBe(1); // the money is recorded, never lost
        expect(await count(ctx, "billing_events", "event_type = 'charged-after-cancel' and status = 'failed'")).toBe(1); // and a person is told
      });
    });

    it("a DECLINED charge that arrives after the cancel opens no grace period and queues no failure notice", async () => {
      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool);
        const claim = await ctx.billing.claim({ subscriptionId: s.sub, runId: cryptoRandomUuid(), environment: "test", cycleIndex: 0, kind: "charge", amountAgorot: 3900, ...dueWindow(), periodEnd: new Date(Date.now() + 29 * 86_400_000), mode: "capture", afterCustomerConfirmation: false });
        const attemptId = claim.attemptId as string;
        await ctx.billing.markRequestSent(attemptId);
        await cancel(ctx, s);
        const sub = await subOf(ctx, s.sub);
        const outcome = { kind: "rejected", reason: "declined" } as const;
        const decision = decideChargeOutcome({
          subscription: { status: "trialing", paymentFailedAt: null, gracePeriodEndsAt: null },
          cycle: { cycleIndex: 0, dueAt: new Date(sub.trial_ends_at), nextDueAt: dueDateOfCycle(new Date(sub.trial_ends_at), "monthly", 1), amountAgorot: 3900 },
          attemptId,
          outcome,
          now: new Date(),
        });
        await ctx.billing.applyOutcome(toApplyRequest({ attemptId, outcome, decision, result: null }));
        const after = await subOf(ctx, s.sub);
        expect(after.status).toBe("canceled");
        expect(after.grace_period_ends_at).toBeNull();
        expect(after.payment_failed_at).toBeNull();
        expect(await count(ctx, "billing_notices", "kind = 'charge_failed'")).toBe(0);
        expect(await count(ctx, "business_events_log", "event_type = 'payment_failed'")).toBe(0);
      });
    });

    it("cancelling while the scheduler charges: never a charge after the cancel is seen, and never two charges", async () => {
      for (let round = 0; round < 3; round += 1) {
        await withDb(async (ctx) => {
          const s = await seed(ctx.db.pool);
          const provider = mockProvider({
            charge: async (input) => {
              await sleep(30);
              return paymentResult({ amountAgorot: input.amountAgorot });
            },
          });
          await Promise.all([runSchedule(ctx, provider.provider), sleep(round * 10).then(() => cancel(ctx, s))]);
          const sub = await subOf(ctx, s.sub);
          expect(sub.status).toBe("canceled"); // the customer's decision always stands
          expect(provider.calls.charge.length).toBeLessThanOrEqual(1);
          expect(await count(ctx, "billing_charge_attempts", "subscription_id = $1 and status = 'succeeded'", [s.sub])).toBeLessThanOrEqual(1);
          expect(await count(ctx, "billing_charge_attempts", "subscription_id = $1 and status in ('claimed', 'uncertain')", [s.sub])).toBe(0);
          // whatever was charged before the cancel is recorded; nothing was charged after it
          const claimAfter = await ctx.billing.claim({ subscriptionId: s.sub, runId: cryptoRandomUuid(), environment: "test", cycleIndex: 1, kind: "renewal", amountAgorot: 3900, ...dueWindow(), periodEnd: new Date(Date.now() + 29 * 86_400_000), mode: "capture", afterCustomerConfirmation: false });
          expect(claimAfter.attemptId).toBeNull();
        });
      }
    });
  });

  describe("the notices of the customer", () => {
    const sender = (log: string[], status: "sent" | "skipped" | "failed" = "sent"): NoticeSender => async ({ to, subject }) => {
      log.push(`${to}|${subject}`);
      return status === "failed" ? { status, error: "smtp down" } : { status };
    };
    const emailOf = async (ownerId: string) => `${ownerId}@example.test`;
    const deliver = (ctx: Ctx, send: NoticeSender, limit?: number) => deliverPendingNotices({ store: ctx.customers, send, resolveEmail: emailOf, siteOrigin: "https://neveshamir.example", limit });

    it("a declined charge always has its notice, written in the SAME transaction as the failure; a rolled-back outcome leaves none", async () => {
      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool);
        const claim = await ctx.billing.claim({ subscriptionId: s.sub, runId: cryptoRandomUuid(), environment: "test", cycleIndex: 0, kind: "charge", amountAgorot: 3900, ...dueWindow(), periodEnd: new Date(Date.now() + 29 * 86_400_000), mode: "capture", afterCustomerConfirmation: false });
        await ctx.billing.markRequestSent(claim.attemptId as string);
        await expect(
          ctx.billing.applyOutcome({ attemptId: claim.attemptId as string, outcome: "rejected", providerPaymentId: null, providerDocumentId: null, providerDocumentNumber: null, providerStatus: null, error: "declined", patch: { not_a_column: 1 } as never, transaction: null, businessEvent: null, activatePlan: false, attention: null }),
        ).rejects.toThrow();
        expect(await count(ctx, "billing_notices")).toBe(0);
        expect((await subOf(ctx, s.sub)).status).toBe("trialing");
      });

      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool);
        await runSchedule(ctx, rejecting().provider);
        const notices = await rowsOf(ctx, "select * from public.billing_notices");
        expect(notices).toHaveLength(1);
        expect(notices[0]).toMatchObject({ kind: "charge_failed", status: "pending", owner_id: s.user, attempts: 0 });
        expect(notices[0].payload).toMatchObject({ amountAgorot: 3900, afterConfirmation: false });
        expect(new Date(notices[0].payload.graceEndsAt).getTime()).toBe(new Date((await subOf(ctx, s.sub)).grace_period_ends_at).getTime());
        // an uncertain or successful charge sends no failure notice
        expect(await count(ctx, "billing_notices", "kind <> 'charge_failed'")).toBe(0);
      });
    });

    it("a paid or an uncertain charge queues no failure notice", async () => {
      await withDb(async (ctx) => {
        await seed(ctx.db.pool);
        await seed(ctx.db.pool);
        const provider = mockProvider({
          charge: (input, n) => {
            if (n === 1) throw new PaymentProviderError("network", "timeout");
            return paymentResult({ amountAgorot: input.amountAgorot });
          },
        });
        await runSchedule(ctx, provider.provider);
        expect(await count(ctx, "billing_notices")).toBe(0);
      });
    });

    it("with no email provider connected the notice is NOT marked sent: it stays pending and is shown as waiting; when a provider confirms it is marked sent, and a later run does not send it again", async () => {
      await withDb(async (ctx) => {
        await seed(ctx.db.pool);
        await runSchedule(ctx, rejecting().provider);

        const log: string[] = [];
        const skipped = await deliver(ctx, sender(log, "skipped"));
        expect(skipped).toMatchObject({ claimed: 1, sent: 0, skipped: 1 });
        let notice = await one(ctx, "select * from public.billing_notices");
        expect(notice).toMatchObject({ status: "pending", attempts: 0, last_result: "skipped", sent_at: null });

        const sent = await deliver(ctx, sender(log, "sent"));
        expect(sent).toMatchObject({ claimed: 1, sent: 1 });
        notice = await one(ctx, "select * from public.billing_notices");
        expect(notice).toMatchObject({ status: "sent", attempts: 1, last_result: "sent" });
        expect(notice.sent_at).not.toBeNull();

        const again = await deliver(ctx, sender(log, "sent"));
        expect(again.claimed).toBe(0);
        expect(log).toHaveLength(2); // one skipped attempt, one real send
        expect(log[1]).toContain("החיוב עבור המנוי");
      });
    });

    it("a failure reported as permanent stops the notice AT ONCE (no useless repeats); two senders at once never take the same notice (the outbox hands each one to a single sender)", async () => {
      await withDb(async (ctx) => {
        await seed(ctx.db.pool);
        await runSchedule(ctx, rejecting().provider);
        const log: string[] = [];
        expect(await deliver(ctx, sender(log, "failed"))).toMatchObject({ claimed: 1, failed: 1 });
        expect((await one(ctx, "select status, attempts, last_error from public.billing_notices"))).toMatchObject({ status: "failed", attempts: 1, last_error: "smtp down" });
        expect((await deliver(ctx, sender(log, "sent"))).claimed).toBe(0);
        expect(log).toHaveLength(1);
      });

      await withDb(async (ctx) => {
        for (let i = 0; i < 6; i += 1) {
          await seed(ctx.db.pool);
        }
        await runSchedule(ctx, rejecting().provider);
        expect(await count(ctx, "billing_notices")).toBe(6);
        const log: string[] = [];
        const slow: NoticeSender = async (message) => {
          log.push(message.to);
          await sleep(20);
          return { status: "sent" };
        };
        await Promise.all([deliver(ctx, slow, 4), deliver(ctx, slow, 4), deliver(ctx, slow, 4)]);
        expect(log).toHaveLength(6);
        expect(new Set(log).size).toBe(6);
        expect(await count(ctx, "billing_notices", "status = 'sent'")).toBe(6);
      });
    });

    it("a notice left 'sending' by a crashed sender becomes pending again after the lease; finishing something that is not being sent is refused", async () => {
      await withDb(async (ctx) => {
        await seed(ctx.db.pool);
        await runSchedule(ctx, rejecting().provider);
        const [claimed] = await ctx.customers.claimPendingNotices(5);
        expect(claimed).toBeDefined();
        expect(await ctx.customers.claimPendingNotices(5)).toEqual([]); // being sent
        await ctx.db.pool.query("update public.billing_notices set claimed_at = now() - interval '1 hour'");
        expect((await ctx.customers.claimPendingNotices(5)).map((n) => n.id)).toEqual([claimed.id]);
        await ctx.customers.finishNotice(claimed.id, "sent", null);
        await ctx.customers.finishNotice(claimed.id, "sent", null); // the same result again: nothing changes
        await expect(ctx.customers.finishNotice(claimed.id, "failed", "x")).rejects.toThrow(/not being sent/);
      });
    });

    it("the end of the grace period gets ONE notice, however often it is looked for", async () => {
      await withDb(async (ctx) => {
        const s = await failedSubscription(ctx);
        expect(await ctx.customers.enqueueDueNotices()).toBe(0); // still in grace
        await ctx.db.pool.query("update public.business_subscriptions set status = 'past-due' where id = $1", [s.sub]);
        expect(await ctx.customers.enqueueDueNotices()).toBe(1);
        expect(await ctx.customers.enqueueDueNotices()).toBe(0);
        expect(await count(ctx, "billing_notices", "kind = 'grace_ended'")).toBe(1);
        const log: string[] = [];
        await deliver(ctx, sender(log));
        expect(log.some((line) => line.includes("תקופת החסד"))).toBe(true);
      });
    });
  });

describe("the whole notice path through the real Resend transport, against a local FAKE of Resend", () => {
    const KEY = "re_" + "K".repeat(33);
    const ON = { RESEND_API_KEY: KEY, EMAIL_NOTICES_ENABLED: "true", VERCEL_ENV: "production" }; // production: no recipient list needed (the allow-list has its own tests)
    const emailOf = async (ownerId: string) => `${ownerId}@example.test`;
    /** The production sender (switch + configuration + transport), with only the network replaced by the fake. */
    const via = (fake: ReturnType<typeof fakeResend>, env: Record<string, string | undefined>): NoticeSender => (message) =>
      sendTransactionalNotice(message, env, (config, msg) => sendWithResend(config, msg, { fetch: fake.fetch }));
    const deliver = (ctx: Ctx, send: NoticeSender, store = ctx.customers) => deliverPendingNotices({ store, send, resolveEmail: emailOf, siteOrigin: "https://neveshamir.example" });
    const failedCharge = async (ctx: Ctx) => {
      const s = await seed(ctx.db.pool);
      await runSchedule(ctx, rejecting().provider);
      return s;
    };

    it("with the switch OFF nothing reaches the provider - not even with a valid key; the notice waits", async () => {
      await withDb(async (ctx) => {
        await failedCharge(ctx);
        const fake = fakeResend();
        for (const env of [{ RESEND_API_KEY: KEY }, { ...ON, EMAIL_NOTICES_ENABLED: "false" }, { ...ON, RESEND_FROM_EMAIL: "x@gmail.com" }]) {
          expect(await deliver(ctx, via(fake, env))).toMatchObject({ claimed: 1, sent: 0, skipped: 1 });
        }
        expect(fake.requests).toHaveLength(0);
        expect(await one(ctx, "select status, last_result from public.billing_notices")).toMatchObject({ status: "pending", last_result: "skipped" });
      });
    });

    it("with the switch ON: ONE request - the key only in the header, the verified sender, the owner as the recipient, the notice's own idempotency key - and the row is 'sent'", async () => {
      await withDb(async (ctx) => {
        const s = await failedCharge(ctx);
        const fake = fakeResend();
        expect(await deliver(ctx, via(fake, ON))).toMatchObject({ claimed: 1, sent: 1, failed: 0 });
        expect(fake.requests).toHaveLength(1);
        const [request] = fake.requests;
        const notice = await one(ctx, "select * from public.billing_notices");
        expect(request.url).toBe("https://api.resend.com/emails");
        expect(request.headers.Authorization).toBe(`Bearer ${KEY}`);
        expect(request.headers["Idempotency-Key"]).toBe(`billing-notice/${notice.id}`);
        expect(request.body.from).toBe("נווה שמיר <no-reply@updates.neveshamir.co.il>");
        expect(request.body.to).toEqual([`${s.user}@example.test`]);
        expect(request.body.subject).toContain("לא הצליח");
        expect(request.body.text).toContain("https://neveshamir.example/business/dashboard/subscription");
        expect(JSON.stringify(request.body)).not.toContain(KEY);
        expect(notice).toMatchObject({ status: "sent", attempts: 1, last_result: "sent" });
        expect(JSON.stringify(notice)).not.toContain(KEY);
        expect(fake.delivered).toHaveLength(1);
        expect((await deliver(ctx, via(fake, ON))).claimed).toBe(0); // nothing left to send
      });
    });

    it("a crash AFTER the provider accepted and BEFORE the row was marked: the lease hands the notice out again, and Resend's idempotency key absorbs the repeat (inside 24 hours)", async () => {
      await withDb(async (ctx) => {
        await failedCharge(ctx);
        const fake = fakeResend();
        const crashing = { ...ctx.customers, finishNotice: async () => { throw new Error("the process died"); } };
        expect((await deliver(ctx, via(fake, ON), crashing)).errored).toBe(true);
        expect(fake.delivered).toHaveLength(1);
        expect((await one(ctx, "select status from public.billing_notices")).status).toBe("sending");

        await ctx.db.pool.query("update public.billing_notices set claimed_at = now() - interval '1 hour'"); // the 15-minute lease passed
        expect(await deliver(ctx, via(fake, ON))).toMatchObject({ claimed: 1, sent: 1 });
        expect(fake.requests).toHaveLength(2); // asked twice ...
        expect(fake.delivered).toHaveLength(1); // ... delivered once
        expect((await one(ctx, "select status from public.billing_notices")).status).toBe("sent");
      });
    });

    it("THE LIMIT, handled: once Resend's 24-hour window is nearly over, an UNCERTAIN notice is NOT sent again by itself - it waits for a person (no second copy, no silent loss)", async () => {
      await withDb(async (ctx) => {
        await failedCharge(ctx);
        const fake = fakeResend();
        const crashing = { ...ctx.customers, finishNotice: async () => { throw new Error("the process died"); } };
        await deliver(ctx, via(fake, ON), crashing);
        expect(fake.delivered).toHaveLength(1);
        // the sender stopped long ago; its first hand-out was 24 hours ago (the provider has forgotten the key by now)
        await ctx.db.pool.query("update public.billing_notices set claimed_at = now() - interval '2 days', first_request_at = now() - interval '24 hours'");
        fake.advance(25 * 60 * 60 * 1000);
        expect(await deliver(ctx, via(fake, ON))).toMatchObject({ claimed: 0 });
        expect(fake.requests).toHaveLength(1); // not even asked again
        expect(fake.delivered).toHaveLength(1);
        expect(await one(ctx, "select status, last_result, delivery_uncertain_at from public.billing_notices")).toMatchObject({ status: "uncertain", last_result: "uncertain" });
        expect((await one(ctx, "select delivery_uncertain_at from public.billing_notices")).delivery_uncertain_at).not.toBeNull();
        // and it stays that way, however often the delivery looks
        expect((await deliver(ctx, via(fake, ON))).claimed).toBe(0);
        expect(fake.requests).toHaveLength(1);
      });
    });

    it("a lost ANSWER (accepted, but no reply) is 'uncertain': the repeat inside the window is absorbed by the key; the notice becomes sent without a second copy", async () => {
      await withDb(async (ctx) => {
        await failedCharge(ctx);
        const fake = fakeResend();
        fake.state.loseResponse = true;
        expect(await deliver(ctx, via(fake, ON))).toMatchObject({ claimed: 1, sent: 0, uncertain: 1 });
        expect(fake.delivered).toHaveLength(1); // it WAS delivered, we just do not know
        expect(await one(ctx, "select status, last_result, attempts from public.billing_notices")).toMatchObject({ status: "pending", last_result: "uncertain", attempts: 1 });

        fake.state.loseResponse = false;
        expect(await deliver(ctx, via(fake, ON))).toMatchObject({ claimed: 1, sent: 1 });
        expect(fake.requests).toHaveLength(2);
        expect(fake.delivered).toHaveLength(1);
        expect((await one(ctx, "select status from public.billing_notices")).status).toBe("sent");
      });
    });

    it("a server error (5xx) is uncertain too; after five uncertain answers the notice stops and waits for a person; a definite refusal (4xx) is not uncertain", async () => {
      await withDb(async (ctx) => {
        await failedCharge(ctx);
        const fake = fakeResend();
        fake.state.serverError = true;
        for (let i = 1; i <= 5; i += 1) expect(await deliver(ctx, via(fake, ON))).toMatchObject({ claimed: 1, uncertain: 1 });
        expect(await one(ctx, "select status, attempts from public.billing_notices")).toMatchObject({ status: "uncertain", attempts: 5 });
        expect((await deliver(ctx, via(fake, ON))).claimed).toBe(0);
        expect(fake.delivered).toHaveLength(0);
      });

      await withDb(async (ctx) => {
        await failedCharge(ctx);
        const fake = fakeResend();
        fake.state.fail = { status: 422, name: "missing_required_field", message: "Missing `to` field." }; // nothing was accepted - definitely not uncertain
        await deliver(ctx, via(fake, ON));
        expect(await one(ctx, "select status, last_result from public.billing_notices")).toMatchObject({ status: "failed", last_result: "failed" });
      });
    });

    it("a PERMANENT refusal (422) after an uncertain attempt clears the doubt - the provider checks the key first, so the first request was not accepted - and the notice stops as failed", async () => {
      await withDb(async (ctx) => {
        await failedCharge(ctx);
        const fake = fakeResend();
        fake.state.serverError = true;
        await deliver(ctx, via(fake, ON));
        fake.state.serverError = false;
        fake.state.fail = { status: 422, name: "invalid_parameter", message: "Invalid `to` field." };
        expect(await deliver(ctx, via(fake, ON))).toMatchObject({ claimed: 1, failed: 1 });
        expect(await one(ctx, "select status, attempts from public.billing_notices")).toMatchObject({ status: "failed", attempts: 2 });
        expect(fake.delivered).toHaveLength(0);
      });
    });

    it("a person resolves an uncertain notice: 'sent' (verified), 'resend' (accepts a second copy - a NEW idempotency key), or 'abandon'; each needs who and a note", async () => {
      await withDb(async (ctx) => {
        const s = await failedCharge(ctx);
        const fake = fakeResend();
        const crashing = { ...ctx.customers, finishNotice: async () => { throw new Error("the process died"); } };
        await deliver(ctx, via(fake, ON), crashing);
        await ctx.db.pool.query("update public.billing_notices set claimed_at = now() - interval '2 days', first_request_at = now() - interval '24 hours'");
        await deliver(ctx, via(fake, ON)); // -> uncertain
        const notice = await one(ctx, "select id from public.billing_notices");

        await expect(ctx.customers.resolveNotice({ id: notice.id, action: "resend", resolvedBy: s.user, note: "קצר" })).rejects.toThrow(/at least 10 characters/);
        await expect(ctx.customers.resolveNotice({ id: notice.id, action: "resend", resolvedBy: null as unknown as string, note: "בדקתי ב-Resend ואין אותה" })).rejects.toThrow(/who resolved it/);
        await expect(ctx.customers.resolveNotice({ id: notice.id, action: "bogus" as never, resolvedBy: s.user, note: "בדקתי ב-Resend ואין אותה" })).rejects.toThrow(/invalid action/);
        expect((await one(ctx, "select status from public.billing_notices")).status).toBe("uncertain");

        // the person accepts a second copy: a fresh key, a fresh start
        await ctx.customers.resolveNotice({ id: notice.id, action: "resend", resolvedBy: s.user, note: "בדקתי ב-Resend ואין עדות שההודעה הגיעה, מאשרת שליחה חוזרת" });
        expect(await one(ctx, "select status, request_epoch, attempts, resolved_by from public.billing_notices")).toMatchObject({ status: "pending", request_epoch: 1, attempts: 0, resolved_by: s.user });
        expect(await deliver(ctx, via(fake, ON))).toMatchObject({ claimed: 1, sent: 1 });
        expect(fake.requests.at(-1)?.headers["Idempotency-Key"]).toBe(`billing-notice/${notice.id}/r1`);
        expect(fake.delivered).toHaveLength(2); // the second copy the person knowingly accepted
        expect((await one(ctx, "select status from public.billing_notices")).status).toBe("sent");
        // a notice that is not waiting for a person cannot be resolved
        await expect(ctx.customers.resolveNotice({ id: notice.id, action: "resend", resolvedBy: s.user, note: "ניסיון נוסף שלא אמור להתקבל" })).rejects.toThrow(/waiting for a person/);
      });

      await withDb(async (ctx) => {
        const s = await failedCharge(ctx);
        const [claimed] = await ctx.customers.claimPendingNotices(5);
        await ctx.customers.finishNotice(claimed.id, "uncertain", "x");
        await ctx.db.pool.query("update public.billing_notices set status = 'uncertain'");
        await ctx.customers.resolveNotice({ id: claimed.id, action: "sent", resolvedBy: s.user, note: "ראיתי בלוח של Resend שההודעה נמסרה" });
        expect(await one(ctx, "select status, last_result from public.billing_notices")).toMatchObject({ status: "sent", last_result: "sent-confirmed-by-person" });
        await ctx.customers.resolveNotice({ id: claimed.id, action: "sent", resolvedBy: s.user, note: "ראיתי בלוח של Resend שההודעה נמסרה" }); // the same resolution again: nothing changes
        await ctx.db.pool.query("update public.billing_notices set status = 'failed'");
        await ctx.customers.resolveNotice({ id: claimed.id, action: "abandon", resolvedBy: s.user, note: "הלקוח כבר עודכן בטלפון, אין צורך" });
        expect((await one(ctx, "select status from public.billing_notices")).status).toBe("abandoned");
      });
    });

    it("a repeat whose message CHANGED (409 invalid_idempotent_request) is not sent: the row stays unsent, with a reason, and is not delivered a second time", async () => {
      await withDb(async (ctx) => {
        const s = await failedCharge(ctx);
        const fake = fakeResend();
        const crashing = { ...ctx.customers, finishNotice: async () => { throw new Error("the process died"); } };
        await deliver(ctx, via(fake, ON), crashing);
        await ctx.db.pool.query("update public.business_registrations set business_name = 'שם אחר לגמרי' where id = $1", [s.reg]);
        await ctx.db.pool.query("update public.billing_notices set claimed_at = now() - interval '1 hour'");
        // the first one may have gone out: this is UNCERTAIN (not a plain failure), so after the retries it waits for a person
        expect(await deliver(ctx, via(fake, ON))).toMatchObject({ claimed: 1, sent: 0, failed: 0, uncertain: 1 });
        const notice = await one(ctx, "select status, attempts, last_result, last_error from public.billing_notices");
        expect(notice).toMatchObject({ status: "pending", last_result: "uncertain" });
        expect(notice.last_error).toMatch(/different message/);
        expect(fake.delivered).toHaveLength(1);
        for (let i = 0; i < 4; i += 1) await deliver(ctx, via(fake, ON));
        expect((await one(ctx, "select status, attempts from public.billing_notices"))).toMatchObject({ status: "uncertain", attempts: 5 });
        expect(fake.delivered).toHaveLength(1);
      });
    });

    it("a PERMANENT refusal (400 / 422 / any other 4xx we do not know) fails the notice at once: ONE request, no useless repeats; a person fixes the cause", async () => {
      for (const failure of [{ status: 422, name: "invalid_parameter", message: "Invalid `to` field." }, { status: 400, name: "validation_error", message: "Invalid email." }, { status: 418, name: "teapot", message: "?" }]) {
        await withDb(async (ctx) => {
          await failedCharge(ctx);
          const fake = fakeResend();
          fake.state.fail = failure;
          expect(await deliver(ctx, via(fake, ON))).toMatchObject({ claimed: 1, sent: 0, failed: 1 });
          expect(await one(ctx, "select status, attempts from public.billing_notices")).toMatchObject({ status: "failed", attempts: 1 });
          expect((await deliver(ctx, via(fake, ON))).claimed).toBe(0); // not handed out again
          expect(fake.requests).toHaveLength(1);
        });
      }
    });

    it("a CONFIGURATION refusal (401 / 403 / 404 / 405: key, domain, permission) is nobody's notice's fault: the run STOPS after one request, the rest of the batch is untouched, nothing is counted, and once fixed the notices go out", async () => {
      for (const failure of [{ status: 403, name: "validation_error", message: "The updates.neveshamir.co.il domain is not verified." }, { status: 401, name: "restricted_api_key", message: "API key is invalid" }, { status: 404, name: "not_found", message: "x" }]) {
        await withDb(async (ctx) => {
          for (let i = 0; i < 3; i += 1) await seed(ctx.db.pool);
          await runSchedule(ctx, rejecting().provider);
          expect(await count(ctx, "billing_notices")).toBe(3);
          const fake = fakeResend();
          fake.state.fail = failure;
          const report = await deliver(ctx, via(fake, ON));
          expect(report).toMatchObject({ claimed: 3, sent: 0, failed: 0 });
          expect(report.stoppedBecause).toMatch(/configuration problem/);
          expect(fake.requests).toHaveLength(1); // not three
          const rows = await rowsOf(ctx, "select status, attempts, last_result from public.billing_notices");
          expect(rows.every((row) => row.status === "pending" && row.attempts === 0 && row.last_result === "skipped")).toBe(true);

          fake.state.fail = null; // fixed
          expect(await deliver(ctx, via(fake, ON))).toMatchObject({ claimed: 3, sent: 3 });
          expect(fake.delivered).toHaveLength(3);
        });
      }
    });

    it("THROTTLING (429: rate limit or quota) also stops the run without counting an attempt; a later run goes on", async () => {
      await withDb(async (ctx) => {
        for (let i = 0; i < 2; i += 1) await seed(ctx.db.pool);
        await runSchedule(ctx, rejecting().provider);
        const fake = fakeResend();
        fake.state.fail = { status: 429, name: "rate_limit_exceeded", message: "Too many requests." };
        expect(await deliver(ctx, via(fake, ON))).toMatchObject({ claimed: 2, sent: 0 });
        expect(fake.requests).toHaveLength(1);
        expect((await rowsOf(ctx, "select attempts, status from public.billing_notices")).every((row) => row.attempts === 0 && row.status === "pending")).toBe(true);
        fake.state.fail = null;
        expect(await deliver(ctx, via(fake, ON))).toMatchObject({ sent: 2 });
      });
    });

    it("a hand-out that made NO request does not start the 24-hour clock: only a notice that really went out uncertain is held at 23 hours", async () => {
      await withDb(async (ctx) => {
        await failedCharge(ctx);
        const fake = fakeResend();
        fake.state.fail = { status: 403, name: "validation_error", message: "domain" };
        await deliver(ctx, via(fake, ON));
        expect((await one(ctx, "select first_request_at, last_result from public.billing_notices"))).toMatchObject({ first_request_at: null, last_result: "skipped" });
      });
    });

    it("the RECIPIENT allow-list: outside production a list is REQUIRED, and only listed addresses are sent to; an address that is not listed is skipped (nothing sent, nothing held against the notice)", async () => {
      await withDb(async (ctx) => {
        const s = await failedCharge(ctx);
        const fake = fakeResend();
        const preview = { RESEND_API_KEY: KEY, EMAIL_NOTICES_ENABLED: "true", VERCEL_ENV: "preview" };
        // no list outside production: nobody
        expect(await deliver(ctx, via(fake, preview))).toMatchObject({ claimed: 1, sent: 0, skipped: 1 });
        // a list that does not contain the owner: nobody
        expect(await deliver(ctx, via(fake, { ...preview, EMAIL_NOTICES_ALLOWED_RECIPIENTS: "someone.else@example.test" }))).toMatchObject({ sent: 0, skipped: 1 });
        expect(fake.requests).toHaveLength(0);
        expect(await one(ctx, "select status, attempts, last_result from public.billing_notices")).toMatchObject({ status: "pending", attempts: 0, last_result: "skipped" });
        // the owner's own address (compared exactly, case-insensitively)
        expect(await deliver(ctx, via(fake, { ...preview, EMAIL_NOTICES_ALLOWED_RECIPIENTS: `other@example.test, ${s.user.toUpperCase()}@Example.Test` }))).toMatchObject({ sent: 1 });
        expect(fake.requests).toHaveLength(1);
      });
    });

    it("the PILOT scope applies to notices too: while pilot_only is on, a notice of a business that is not flagged for billing tests is never handed out - not even to a sender that could send it", async () => {
      await withDb(async (ctx) => {
        const flagged = await seed(ctx.db.pool);
        const stranger = await seed(ctx.db.pool, { billingTest: false });
        // both failed charges (the unflagged one is queued by a direct claim, as a real production customer's would be)
        await runSchedule(ctx, rejecting().provider);
        await ctx.db.pool.query("insert into public.billing_notices (kind, subscription_id, business_registration_id, owner_id, dedupe_key) values ('charge_failed', $1, $2, $3, 'manual:1')", [stranger.sub, stranger.reg, stranger.user]);
        expect(await count(ctx, "billing_notices")).toBe(2);
        const fake = fakeResend();
        expect(await deliver(ctx, via(fake, ON))).toMatchObject({ claimed: 1, sent: 1 });
        expect(fake.delivered.map((mail) => mail.to[0])).toEqual([`${flagged.user}@example.test`]);
        expect(await one(ctx, "select status from public.billing_notices where owner_id = $1", [stranger.user])).toMatchObject({ status: "pending" });
        // with the pilot switch off the unflagged one WOULD be in scope (the sender's own allow-list is the second wall)
        await ctx.db.pool.query("update public.billing_settings set pilot_only = false");
        expect(await deliver(ctx, via(fake, { ...ON, VERCEL_ENV: "preview", EMAIL_NOTICES_ALLOWED_RECIPIENTS: `${flagged.user}@example.test` }))).toMatchObject({ claimed: 1, sent: 0, skipped: 1 });
        expect(fake.delivered).toHaveLength(1);
      });
    });
  });

  describe("the scheduler endpoint with the notice step", () => {
    const SECRET = "s".repeat(MIN_SECRET_LENGTH + 4);
    const post = () => new Request("https://example.test/api/billing/run", { method: "POST", headers: { authorization: `Bearer ${SECRET}` } });
    const endpoint = (ctx: Ctx, provider: ReturnType<typeof mockProvider>["provider"], send: NoticeSender) => ({
      env: { BILLING_RUNNER_ENABLED: "true", BILLING_RUNNER_SECRET: SECRET },
      getStore: () => ctx.billing,
      getProvider: () => provider,
      getEnvironment: () => "test" as const,
      now: () => new Date(),
      newRunId: cryptoRandomUuid,
      getNotices: () => ({ store: ctx.customers, send, resolveEmail: async (ownerId: string) => `${ownerId}@example.test`, siteOrigin: "https://neveshamir.example" }),
    });

    it("one authorised call: the declined charge is recorded and its notice goes out in the SAME call - only counts are returned; with no email provider the notice stays pending", async () => {
      await withDb(async (ctx) => {
        const s = await seed(ctx.db.pool);
        const failing = rejecting();
        const log: string[] = [];
        const response = await handleBillingRun(post(), endpoint(ctx, failing.provider, async (message) => (log.push(message.to), { status: "sent" })));
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body).toMatchObject({ ok: true, run: { examined: 1, failed: 1, providerCalls: 1 }, notices: { claimed: 1, sent: 1 } });
        expect(JSON.stringify(body)).not.toContain(s.user);
        expect(log).toEqual([`${s.user}@example.test`]);
        expect((await one(ctx, "select status from public.billing_notices")).status).toBe("sent");
        // a second call charges nothing and sends nothing
        const second = await (await handleBillingRun(post(), endpoint(ctx, failing.provider, async () => ({ status: "sent" })))).json();
        expect(second.run.examined).toBe(0);
        expect(second.notices.claimed).toBe(0);
        expect(failing.calls.charge).toHaveLength(1);
      });

      await withDb(async (ctx) => {
        await seed(ctx.db.pool);
        const body = await (await handleBillingRun(post(), endpoint(ctx, rejecting().provider, async () => ({ status: "skipped", error: "no provider" })))).json();
        expect(body.notices).toMatchObject({ claimed: 1, sent: 0, skipped: 1 });
        expect((await one(ctx, "select status, last_result from public.billing_notices"))).toMatchObject({ status: "pending", last_result: "skipped" });
      });
    });

    it("a notice problem never turns a finished run into a failure, and a disabled database switch means no charge at all", async () => {
      await withDb(async (ctx) => {
        await seed(ctx.db.pool);
        const deps = endpoint(ctx, mockProvider().provider, async () => ({ status: "sent" }));
        const broken = { ...deps, getNotices: () => { throw new Error("notice setup failed"); } };
        const response = await handleBillingRun(post(), broken);
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body.run.charged).toBe(1);
        expect(body.notices).toEqual({ errored: true });
      });

      await withDb(
        async (ctx) => {
          await seed(ctx.db.pool);
          const provider = mockProvider();
          const body = await (await handleBillingRun(post(), endpoint(ctx, provider.provider, async () => ({ status: "sent" })))).json();
          expect(body.run.disabled).toBe(true);
          expect(provider.calls.charge).toHaveLength(0);
        },
        "",
      );
    });
  });
});
