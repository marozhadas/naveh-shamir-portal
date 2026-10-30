import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchPriceEndsAt } from "@/domain/billing/billing-schedule";
import { claim, createIsolatedDatabase, cryptoRandomUuid, DATA_FIX_SQL, read, seed, type Isolated } from "./db";

/**
 * Stage 2C-2: the billing foundation migration, against a REAL Postgres on this machine (a throw-away database created for the run).
 * Run it with `npm run billing:db-test` after starting a local Postgres - see scripts/billing-db-test/README.md. Without
 * TEST_DATABASE_URL every test here is skipped, and the URL must be local (guard.ts). Nothing here touches the live database.
 */

const enabled = Boolean(process.env.TEST_DATABASE_URL);
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString();

describe.skipIf(!enabled)("billing foundation (isolated Postgres)", () => {
  let db: Isolated;

  const setSettings = (sql: string) => db.pool.query(`update public.billing_settings set ${sql}`);
  const turnOn = () => setSettings("automatic_billing_enabled = true, pilot_only = true, max_charges_per_run = 10, max_amount_agorot = 200000, customer_failure_notices_ready = false");
  const turnOff = () => setSettings("automatic_billing_enabled = false");
  const status = async (sub: string) => (await db.pool.query("select status from public.business_subscriptions where id = $1", [sub])).rows[0].status as string;

  beforeAll(async () => {
    db = await createIsolatedDatabase(process.env.TEST_DATABASE_URL);
  }, 120_000);
  afterAll(async () => {
    await db?.drop();
  }, 60_000);

  describe("the kill switch is OFF by default", () => {
    it("starts off, pilot-only, with no production readiness - and a single settings row", async () => {
      const row = (await db.pool.query("select * from public.billing_settings")).rows;
      expect(row).toHaveLength(1);
      expect(row[0]).toMatchObject({ automatic_billing_enabled: false, pilot_only: true, customer_failure_notices_ready: false, max_charges_per_run: 10, max_amount_agorot: 200000 });
      await expect(db.pool.query("insert into public.billing_settings (id) values (false)")).rejects.toThrow();
      await expect(db.pool.query("insert into public.billing_settings default values")).rejects.toThrow();
    });

    it("while off, nothing can be claimed; a missing settings row also means off", async () => {
      const s = await seed(db.pool);
      expect(await claim(db.pool, s.sub)).toEqual({ attempt_id: null, refused_reason: "billing-disabled" });
      const client = await db.connect(); // a deleted settings row, inside a transaction that is rolled back
      try {
        await client.query("begin");
        await client.query("delete from public.billing_settings");
        expect(await claim(client, s.sub)).toEqual({ attempt_id: null, refused_reason: "billing-disabled" });
        await client.query("rollback");
      } finally {
        await client.end();
      }
      expect((await db.pool.query("select count(*)::int as n from public.billing_charge_attempts")).rows[0].n).toBe(0);
    });

    it("production is refused (loudly) until customer failure notices are ready (policy H)", async () => {
      await turnOn();
      const s = await seed(db.pool);
      await expect(claim(db.pool, s.sub, { env: "production" })).rejects.toThrow(/customer_failure_notices_ready/);
      await setSettings("customer_failure_notices_ready = true");
      expect((await claim(db.pool, s.sub, { env: "production" })).attempt_id).not.toBeNull();
      await setSettings("customer_failure_notices_ready = false");
    });
  });

  describe("claiming: every rule is re-checked under the row lock", () => {
    const cases: Array<[string, Parameters<typeof seed>[1], Parameters<typeof claim>[2], string]> = [
      ["not a SUMIT subscription", { provider: "payme" }, {}, "not-sumit"],
      ["a card-less subscription", { provider: null }, {}, "not-sumit"],
      ["no saved card", { card: false }, {}, "no-card"],
      ["the business is not approved", { registrationStatus: "pending" }, {}, "business-not-approved"],
      ["outside the pilot", { billingTest: false }, {}, "not-in-pilot"],
      ["canceled", { status: "canceled" }, {}, "subscription-ended"],
      ["expired", { status: "expired" }, {}, "subscription-ended"],
      ["paused", { status: "paused" }, {}, "subscription-ended"],
      ["an amount that is not the subscription's own price", {}, { amount: 3800 }, "price-mismatch"],
      ["an amount above the cap", { priceIls: 3000 }, { amount: 300000 }, "amount-above-cap"],
      ["grace without the customer's confirmation", { status: "grace-period" }, {}, "needs-customer-confirmation"],
      ["past-due without the customer's confirmation", { status: "past-due" }, {}, "needs-customer-confirmation"],
      ["a cycle that is not the next unpaid one", {}, { cycle: 1, kind: "renewal" }, "cycle-mismatch"],
      ["a period that is not consistent", {}, { start: day(-1), due: day(-2) }, "invalid-period"],
    ];
    it.each(cases)("refuses %s -> %s", async (_label, seedOptions, claimOptions, reason) => {
      await turnOn();
      const s = await seed(db.pool, seedOptions);
      const result = await claim(db.pool, s.sub, claimOptions);
      expect(result).toEqual({ attempt_id: null, refused_reason: reason });
      expect((await db.pool.query("select count(*)::int as n from public.billing_charge_attempts where subscription_id = $1", [s.sub])).rows[0].n).toBe(0);
    });

    it("a due date that differs from the start of its period by ONE MILLISECOND is refused (the cause of the one flaky run: two separate clock reads in a test)", async () => {
      await turnOn();
      const s = await seed(db.pool);
      const at = Date.now() - 86_400_000;
      const exact = await claim(db.pool, s.sub, { due: new Date(at).toISOString(), start: new Date(at).toISOString() });
      expect(exact.refused_reason).toBeNull();
      const other = await seed(db.pool);
      const off = await claim(db.pool, other.sub, { due: new Date(at).toISOString(), start: new Date(at + 1).toISOString() });
      expect(off).toEqual({ attempt_id: null, refused_reason: "invalid-period" });
    });

    it("refuses a charge that is not due yet, a scheduled cancel, and a launch period that starts after the launch year", async () => {
      await turnOn();
      const early = await seed(db.pool, { endsInDays: 5 });
      expect((await claim(db.pool, early.sub, { due: day(5), end: day(35) })).refused_reason).toBe("not-due");
      const cancelled = await seed(db.pool);
      await db.pool.query("update public.business_subscriptions set cancel_at_period_end = true where id = $1", [cancelled.sub]);
      expect((await claim(db.pool, cancelled.sub)).refused_reason).toBe("cancel-scheduled");
      // a subscription whose launch year is already over (joined 400 days ago) and whose next period is due now
      const late = await seed(db.pool, { trialStartedAt: new Date(Date.now() - 400 * 86_400_000).toISOString() });
      expect((await claim(db.pool, late.sub)).refused_reason).toBe("price-hold");
    });

    it("a launch snapshot without an end date is refused; a non-launch (approved) snapshot is claimable after the launch year", async () => {
      await turnOn();
      const client = await db.connect(); // a legacy row (no end date), inside a transaction that is rolled back
      try {
        await client.query("begin");
        await client.query("alter table public.business_subscriptions disable trigger business_subscriptions_launch_end");
        const noEnd = await seed(client);
        await client.query("alter table public.business_subscriptions enable trigger business_subscriptions_launch_end");
        expect((await client.query("select launch_price_ends_at from public.business_subscriptions where id = $1", [noEnd.sub])).rows[0].launch_price_ends_at).toBeNull();
        expect((await claim(client, noEnd.sub)).refused_reason).toBe("launch-end-missing");
        await client.query("rollback");
      } finally {
        await client.end();
      }
      const approved = await seed(db.pool, { launch: false, trialStartedAt: new Date(Date.now() - 400 * 86_400_000).toISOString() });
      expect((await claim(db.pool, approved.sub)).attempt_id).not.toBeNull();
    });

    it("one run cannot exceed its cap, even from many connections at once", async () => {
      await turnOn();
      await setSettings("max_charges_per_run = 5");
      const run = cryptoRandomUuid();
      const subs = await Promise.all(Array.from({ length: 20 }, () => seed(db.pool)));
      const results = await Promise.all(subs.map((s) => claim(db.pool, s.sub, { run })));
      expect(results.filter((r) => r.attempt_id).length).toBe(5);
      expect(results.filter((r) => r.refused_reason === "run-cap-reached").length).toBe(15);
      await setSettings("max_charges_per_run = 10");
    });
  });

  describe("no double charge, also under parallel runs", () => {
    it("25 simultaneous claims for ONE subscription: exactly one attempt, the rest refused", async () => {
      await turnOn();
      const s = await seed(db.pool);
      const results = await Promise.all(Array.from({ length: 25 }, () => claim(db.pool, s.sub)));
      expect(results.filter((r) => r.attempt_id).length).toBe(1);
      for (const r of results.filter((x) => !x.attempt_id)) expect(["open-attempt", "locked"]).toContain(r.refused_reason);
      const rows = (await db.pool.query("select status from public.billing_charge_attempts where subscription_id = $1", [s.sub])).rows;
      expect(rows).toEqual([{ status: "claimed" }]);
    });

    it("three runners racing over 30 subscriptions: each subscription is claimed exactly once, by exactly one runner", async () => {
      await turnOn();
      await setSettings("max_charges_per_run = 50");
      const subs = await Promise.all(Array.from({ length: 30 }, () => seed(db.pool)));
      const runs = [cryptoRandomUuid(), cryptoRandomUuid(), cryptoRandomUuid()];
      const tasks = runs.flatMap((run) => subs.map((s) => claim(db.pool, s.sub, { run }).then((r) => ({ run, sub: s.sub, ...r }))));
      const results = await Promise.all(tasks);
      expect(results.filter((r) => r.attempt_id).length).toBe(30);
      const perSub = (await db.pool.query("select subscription_id, count(*)::int as n from public.billing_charge_attempts where subscription_id = any($1) group by subscription_id", [subs.map((s) => s.sub)])).rows;
      expect(perSub).toHaveLength(30);
      expect(perSub.every((row) => row.n === 1)).toBe(true);
      await setSettings("max_charges_per_run = 10");
    });

    it("a claimed attempt blocks the subscription; an UNCERTAIN one keeps blocking until a person abandons it", async () => {
      await turnOn();
      const s = await seed(db.pool);
      const first = await claim(db.pool, s.sub);
      expect((await claim(db.pool, s.sub)).refused_reason).toBe("open-attempt");
      await db.pool.query("select * from public.finish_charge_attempt($1, 'uncertain', null, null, 'timeout', 'no answer')", [first.attempt_id]);
      expect((await claim(db.pool, s.sub)).refused_reason).toBe("open-attempt");
      await expect(db.pool.query("select * from public.abandon_charge_attempt($1, $2, 'too short')", [first.attempt_id, s.user])).rejects.toThrow(/note/);
      await db.pool.query("select * from public.abandon_charge_attempt($1, $2, 'checked in SUMIT: no payment exists for this customer')", [first.attempt_id, s.user]);
      const second = await claim(db.pool, s.sub);
      expect(second.attempt_id).not.toBeNull();
      expect((await db.pool.query("select attempt_no from public.billing_charge_attempts where id = $1", [second.attempt_id])).rows[0].attempt_no).toBe(2);
    });

    it("two simultaneous re-claims after an abandon: only one gets through", async () => {
      await turnOn();
      const s = await seed(db.pool);
      const first = await claim(db.pool, s.sub);
      await db.pool.query("select * from public.abandon_charge_attempt($1, $2, 'nothing was sent, run crashed before the request')", [first.attempt_id, s.user]);
      const results = await Promise.all(Array.from({ length: 10 }, () => claim(db.pool, s.sub)));
      expect(results.filter((r) => r.attempt_id).length).toBe(1);
    });

    it("a paid cycle can never be claimed or paid twice; a payment id belongs to one attempt only", async () => {
      await turnOn();
      const s = await seed(db.pool);
      const c = await claim(db.pool, s.sub);
      await db.pool.query("select * from public.finish_charge_attempt($1, 'succeeded', 'PAY-1', 'DOC-1', '000', null)", [c.attempt_id]);
      expect((await claim(db.pool, s.sub)).refused_reason).toMatch(/cycle-mismatch|status-cycle-mismatch/);
      const other = await seed(db.pool);
      const c2 = await claim(db.pool, other.sub);
      await expect(db.pool.query("select * from public.finish_charge_attempt($1, 'succeeded', 'PAY-1', null, null, null)", [c2.attempt_id])).rejects.toThrow(/duplicate|unique/i);
      // the database also refuses a second paid attempt of the same cycle outright, whatever any code does
      await expect(
        db.pool.query(
          `insert into public.billing_charge_attempts (subscription_id, business_registration_id, environment, run_id, cycle_index, cycle_key, attempt_no, kind, amount_agorot, due_at, period_start, period_end, status, finished_at, provider_payment_id)
           select subscription_id, business_registration_id, 'test', gen_random_uuid(), 0, 'cycle-0', 9, 'charge', 3900, due_at, period_start, period_end, 'succeeded', now(), 'PAY-OTHER' from public.billing_charge_attempts where id = $1`,
          [c.attempt_id],
        ),
      ).rejects.toThrow(/unique|duplicate/i);
    });

    it("simultaneous final results: the same one is harmless, a conflicting one is refused", async () => {
      await turnOn();
      const s = await seed(db.pool);
      const c = await claim(db.pool, s.sub);
      const same = await Promise.all([1, 2, 3].map(() => db.pool.query("select * from public.finish_charge_attempt($1, 'succeeded', 'PAY-SAME', null, null, null)", [c.attempt_id])));
      expect(same.every((r) => r.rows[0].status === "succeeded")).toBe(true);
      const s2 = await seed(db.pool);
      const c2 = await claim(db.pool, s2.sub);
      const mixed = await Promise.allSettled([
        db.pool.query("select * from public.finish_charge_attempt($1, 'succeeded', 'PAY-MIX', null, null, null)", [c2.attempt_id]),
        db.pool.query("select * from public.finish_charge_attempt($1, 'failed', null, null, null, 'declined')", [c2.attempt_id]),
      ]);
      expect(mixed.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(mixed.filter((r) => r.status === "rejected")).toHaveLength(1);
    });

    it("a stale claim becomes uncertain - never free - and a fresh one is untouched", async () => {
      await turnOn();
      const stale = await seed(db.pool);
      const fresh = await seed(db.pool);
      const a = await claim(db.pool, stale.sub);
      const b = await claim(db.pool, fresh.sub);
      await db.pool.query("update public.billing_charge_attempts set claimed_at = now() - interval '2 hours' where id = $1", [a.attempt_id]);
      await db.pool.query("select public.sweep_stale_claims(interval '15 minutes')");
      expect((await db.pool.query("select status from public.billing_charge_attempts where id = $1", [a.attempt_id])).rows[0].status).toBe("uncertain");
      expect((await db.pool.query("select status from public.billing_charge_attempts where id = $1", [b.attempt_id])).rows[0].status).toBe("claimed");
      expect((await claim(db.pool, stale.sub)).refused_reason).toBe("open-attempt");
      await expect(db.pool.query("select public.sweep_stale_claims(interval '10 seconds')")).rejects.toThrow(/lease/);
    });

    it("deleting a registration (the cleanup procedure) removes its attempts with it", async () => {
      await turnOn();
      const s = await seed(db.pool);
      await claim(db.pool, s.sub);
      await db.pool.query("delete from public.business_registrations where id = $1", [s.reg]);
      expect((await db.pool.query("select count(*)::int as n from public.billing_charge_attempts where subscription_id = $1", [s.sub])).rows[0].n).toBe(0);
    });
  });

  describe("permissions: service_role only", () => {
    const denied = [
      "select * from public.billing_charge_attempts",
      "insert into public.billing_charge_attempts (subscription_id) values (gen_random_uuid())",
      "update public.billing_charge_attempts set status = 'abandoned'",
      "delete from public.billing_charge_attempts",
      "select * from public.billing_settings",
      "update public.billing_settings set automatic_billing_enabled = true",
      "select * from public.claim_charge_attempt(gen_random_uuid(), gen_random_uuid(), 'test', 0, 'charge', 3900, now(), now(), now() + interval '1 day')",
      "select * from public.finish_charge_attempt(gen_random_uuid(), 'failed')",
      "select * from public.abandon_charge_attempt(gen_random_uuid(), gen_random_uuid(), 'a long enough resolution note')",
      "select public.sweep_stale_claims(interval '1 hour')",
      "select public.expire_due_trials()",
    ];
    async function as(role: string, sql: string): Promise<string> {
      const client = await db.connect();
      try {
        await client.query(`set role ${role}`);
        await client.query(sql);
        return "ok";
      } catch (error) {
        return (error as Error).message;
      } finally {
        await client.end();
      }
    }
    it.each(["anon", "authenticated"])("%s can neither read, write nor execute anything new", async (role) => {
      for (const sql of denied) expect(await as(role, sql), `${role}: ${sql}`).toMatch(/permission denied/i);
    });
    it("service_role can use all of it", async () => {
      expect(await as("service_role", "select * from public.billing_settings")).toBe("ok");
      expect(await as("service_role", "select * from public.billing_charge_attempts")).toBe("ok");
      expect(await as("service_role", "select public.sweep_stale_claims(interval '1 hour')")).toBe("ok");
    });
  });

  describe("expire_due_trials(): existing behaviour is kept, nothing is left unhandled", () => {
    const providers = [null, "payme", "sumit"] as const;
    const offsets = [-10, -2, -0.04, 1];
    const statuses = ["trialing", "active"];

    async function outcome(fn: string) {
      const client = await db.connect();
      try {
        await client.query("begin");
        const keys: Array<{ key: string; sub: string; reg: string }> = [];
        for (const provider of providers) for (const endsInDays of offsets) for (const status of statuses) {
          const s = await seed(client, { provider, endsInDays, status });
          if (provider === "payme") await client.query("update public.business_subscriptions set provider_subscription_id = $2 where id = $1", [s.sub, `SUB-${s.sub}`]);
          keys.push({ key: `${provider}|${endsInDays}|${status}`, sub: s.sub, reg: s.reg });
        }
        const returned = (await client.query(`select public.${fn}() as n`)).rows[0].n as number;
        const result: Record<string, unknown> = {};
        for (const k of keys) {
          const row = (await client.query("select s.status, r.active_plan_id, (select count(*)::int from public.business_events_log e where e.business_registration_id = r.id and e.event_type = 'trial_expired') as events from public.business_subscriptions s join public.business_registrations r on r.id = s.business_registration_id where s.id = $1", [k.sub])).rows[0];
          result[k.key] = row;
        }
        await client.query("rollback");
        return { returned: Number(returned), result };
      } finally {
        await client.end();
      }
    }

    it("billing OFF: the replacement behaves exactly like the function that was live before, on a 24-row matrix (statuses, active plan, events, count)", async () => {
      await turnOff();
      const before = await outcome("expire_due_trials_before_2c");
      const after = await outcome("expire_due_trials");
      expect(after.result).toEqual(before.result);
      expect(after.returned).toBe(before.returned);
    });

    it("billing ON: PayMe and card-less subscriptions are untouched by the change; SUMIT trials are handled or expired, never left behind", async () => {
      await turnOn();
      const client = await db.connect();
      try {
        await client.query("begin");
        const within = await seed(client, { endsInDays: -2 });
        const old = await seed(client, { endsInDays: -10 });
        const noCard = await seed(client, { endsInDays: -2, card: false });
        const outsidePilot = await seed(client, { endsInDays: -2, billingTest: false });
        const canceling = await seed(client, { endsInDays: -2 });
        await client.query("update public.business_subscriptions set cancel_at_period_end = true where id = $1", [canceling.sub]);
        const open = await seed(client, { endsInDays: -10 });
        const tenDaysAgo = day(-10); // ONE clock read: a due date and a period start read separately differ by a millisecond now and then
        const claimed = await claim(client, open.sub, { due: tenDaysAgo, start: tenDaysAgo, end: day(20) });
        const payme = await seed(client, { provider: "payme", endsInDays: -2 });
        const cardLess = await seed(client, { provider: null, endsInDays: -1 });
        await client.query("select public.expire_due_trials()");
        const st = async (x: { sub: string }) => (await client.query("select status from public.business_subscriptions where id = $1", [x.sub])).rows[0].status as string;
        expect(await st(within)).toBe("trialing"); // the runner is about to charge it
        expect(await st(old)).toBe("expired"); // 10 days late and nothing happened: handled as before
        expect(await st(noCard)).toBe("expired");
        expect(await st(outsidePilot)).toBe("expired");
        expect(await st(canceling)).toBe("expired");
        expect(claimed, JSON.stringify(claimed)).toMatchObject({ refused_reason: null });
        expect(await st(open)).toBe("trialing"); // an open attempt: we may have been paid - never expire it
        expect(await st(payme)).toBe("expired");
        expect(await st(cardLess)).toBe("expired");
        await client.query("rollback");
      } finally {
        await client.end();
      }
    });

    it("billing ON with the pilot switched off: every SUMIT trial with a card is in the runner's hands for the window", async () => {
      await turnOn();
      await setSettings("pilot_only = false");
      const client = await db.connect();
      try {
        await client.query("begin");
        const s = await seed(client, { endsInDays: -2, billingTest: false });
        await client.query("select public.expire_due_trials()");
        expect((await client.query("select status from public.business_subscriptions where id = $1", [s.sub])).rows[0].status).toBe("trialing");
        await client.query("rollback");
      } finally {
        await client.end();
        await setSettings("pilot_only = true");
      }
    });
  });

  describe("launch_price_ends_at", () => {
    it("is filled once on insert (a launch snapshot only), as one calendar year in Israel time, and is immutable", async () => {
      const launch = await seed(db.pool, { trialStartedAt: "2026-10-25T10:30:41.274Z" });
      const row = (await db.pool.query("select launch_price_ends_at from public.business_subscriptions where id = $1", [launch.sub])).rows[0];
      expect(new Date(row.launch_price_ends_at as string).toISOString()).toBe("2027-10-25T09:30:41.274Z");
      await expect(db.pool.query("update public.business_subscriptions set launch_price_ends_at = now() where id = $1", [launch.sub])).rejects.toThrow(/written once/);
      await expect(db.pool.query("update public.business_subscriptions set launch_price_ends_at = null where id = $1", [launch.sub])).rejects.toThrow(/written once/);
      const plain = await seed(db.pool, { launch: false });
      expect((await db.pool.query("select launch_price_ends_at from public.business_subscriptions where id = $1", [plain.sub])).rows[0].launch_price_ends_at).toBeNull();
    });

    it("equals the application's launchPriceEndsAt() on month ends, leap days and the daylight-saving seasons", async () => {
      const samples = ["2026-01-31T08:00:00Z", "2028-02-29T10:00:00Z", "2027-10-25T09:00:00Z", "2026-03-26T22:30:00Z", "2026-03-27T00:30:00Z", "2026-10-24T20:59:59Z", "2026-12-31T21:59:59.999Z", "2026-06-30T21:00:00Z", "2100-02-28T12:00:00Z"];
      for (const sample of samples) {
        const s = await seed(db.pool, { trialStartedAt: sample });
        const stored = new Date((await db.pool.query("select launch_price_ends_at from public.business_subscriptions where id = $1", [s.sub])).rows[0].launch_price_ends_at as string);
        expect(stored.toISOString(), sample).toBe(launchPriceEndsAt(new Date(sample)).toISOString());
      }
    });

    it("the one known difference is documented: a result that falls in the autumn double hour is a valid instant in both, one hour apart at most", async () => {
      const sample = "2025-10-24T22:30:00Z"; // 01:30 local; a year later 01:30 local happens twice
      const s = await seed(db.pool, { trialStartedAt: sample });
      const stored = new Date((await db.pool.query("select launch_price_ends_at from public.business_subscriptions where id = $1", [s.sub])).rows[0].launch_price_ends_at as string);
      const app = launchPriceEndsAt(new Date(sample));
      expect(Math.abs(stored.getTime() - app.getTime())).toBeLessThanOrEqual(3_600_000);
    });

    it("existing inserts keep working unchanged: a PayMe subscription with only the legacy columns", async () => {
      const s = await seed(db.pool, { provider: "payme" });
      await db.pool.query("update public.business_subscriptions set provider_subscription_id = $2, status = 'active' where id = $1", [s.sub, `SUB-${s.sub}`]);
      expect(await status(s.sub)).toBe("active");
      await db.pool.query("insert into public.billing_transactions (provider, provider_transaction_id, kind, status, amount_agorot, occurred_at) values ('payme', $1, 'charge', 'succeeded', 3900, now())", [`tx-${s.sub}`]);
    });
  });

  describe("the back-fill data fix for existing subscriptions", () => {
    it("fills only launch rows that have no end, from their ORIGINAL start, never overwriting, never restarting the benefit", async () => {
      const legacy = async (trialStartedAt: string, launch = true) => {
        await db.pool.query("alter table public.business_subscriptions disable trigger business_subscriptions_launch_end");
        try {
          return await seed(db.pool, { trialStartedAt, launch });
        } finally {
          await db.pool.query("alter table public.business_subscriptions enable trigger business_subscriptions_launch_end");
        }
      };
      const old = await legacy(new Date(Date.now() - 430 * 86_400_000).toISOString()); // the launch year is already over
      const recent = await legacy(new Date(Date.now() - 90 * 86_400_000).toISOString());
      const notLaunch = await legacy(new Date(Date.now() - 90 * 86_400_000).toISOString(), false);
      const already = await legacy(new Date(Date.now() - 60 * 86_400_000).toISOString());
      await db.pool.query("alter table public.business_subscriptions disable trigger business_subscriptions_launch_end");
      await db.pool.query("update public.business_subscriptions set launch_price_ends_at = '2030-01-01T00:00:00Z' where id = $1", [already.sub]);
      await db.pool.query("alter table public.business_subscriptions enable trigger business_subscriptions_launch_end");

      const before = (await db.pool.query("select id, trial_started_at, price_amount_ils, status from public.business_subscriptions where id = any($1) order by id", [[old.sub, recent.sub, notLaunch.sub, already.sub]])).rows;
      const pending = (await db.pool.query("select count(*)::int as n from public.business_subscriptions where is_launch_price is true and trial_started_at is not null and launch_price_ends_at is null")).rows[0].n as number;
      expect(pending).toBe(2);

      const fix = read(DATA_FIX_SQL);
      await expect(db.pool.query(fix)).rejects.toThrow(/set v_expected/); // the placeholder is refused
      await expect(db.pool.query(fix.replace("/*EXPECTED_COUNT*/ -1", String(pending + 1)))).rejects.toThrow(/ABORT/); // a wrong count writes nothing
      expect((await db.pool.query("select count(*)::int as n from public.business_subscriptions where launch_price_ends_at is null and is_launch_price is true")).rows[0].n).toBe(pending);

      await db.pool.query(fix.replace("/*EXPECTED_COUNT*/ -1", String(pending)));

      const rows = (await db.pool.query("select id, launch_price_ends_at, trial_started_at, price_amount_ils, status from public.business_subscriptions where id = any($1)", [[old.sub, recent.sub, notLaunch.sub, already.sub]])).rows;
      const byId = new Map(rows.map((r) => [r.id as string, r]));
      expect(new Date(byId.get(old.sub)!.launch_price_ends_at as string).toISOString()).toBe(launchPriceEndsAt(new Date(byId.get(old.sub)!.trial_started_at as string)).toISOString());
      expect(new Date(byId.get(old.sub)!.launch_price_ends_at as string).getTime()).toBeLessThan(Date.now()); // not restarted: its year is over
      expect(new Date(byId.get(recent.sub)!.launch_price_ends_at as string).getTime()).toBeGreaterThan(Date.now());
      expect(byId.get(notLaunch.sub)!.launch_price_ends_at).toBeNull();
      expect(new Date(byId.get(already.sub)!.launch_price_ends_at as string).toISOString()).toBe("2030-01-01T00:00:00.000Z"); // never overwritten
      for (const b of before) {
        const a = byId.get(b.id as string)!;
        expect(new Date(a.trial_started_at as string).toISOString()).toBe(new Date(b.trial_started_at as string).toISOString());
        expect(a.price_amount_ils).toBe(b.price_amount_ils);
        expect(a.status).toBe(b.status);
      }
      // running it again changes nothing (zero rows left)
      await db.pool.query(fix.replace("/*EXPECTED_COUNT*/ -1", "0"));
    });
  });

  describe("the new columns of billing_transactions", () => {
    it("are optional, and an attempt that disappears leaves the transaction in place", async () => {
      await turnOn();
      const s = await seed(db.pool);
      const c = await claim(db.pool, s.sub);
      await db.pool.query("insert into public.billing_transactions (provider, provider_transaction_id, kind, status, amount_agorot, occurred_at, attempt_id, provider_document_id, provider_document_number) values ('sumit', 'tx-doc', 'charge', 'succeeded', 3900, now(), $1, 'DOC-9', '10000')", [c.attempt_id]);
      await db.pool.query("delete from public.billing_charge_attempts where id = $1", [c.attempt_id]);
      const row = (await db.pool.query("select attempt_id, provider_document_id from public.billing_transactions where provider_transaction_id = 'tx-doc'")).rows[0];
      expect(row).toEqual({ attempt_id: null, provider_document_id: "DOC-9" });
    });
  });
});
