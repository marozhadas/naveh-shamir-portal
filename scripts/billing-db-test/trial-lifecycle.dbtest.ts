import { afterAll, describe, expect, it } from "vitest";
import path from "node:path";
import { createIsolatedDatabase, dropAllIsolatedDatabases, read, ROOT, type Isolated } from "./db";
import { decideTrialLifecycle, type TrialLifecycleStep } from "@/domain/trial-lifecycle";

/**
 * The no-card trial lifecycle (business model of 2026-12-02): supabase/pending-migrations/20261202000000_trial_lifecycle.sql against a REAL
 * local Postgres. Proves that run_trial_lifecycle() takes exactly the steps the application's decideTrialLifecycle() takes, that it is
 * idempotent (twice in a row, and in parallel), that the purge removes exactly the inner-page content and only from a business that is still
 * expired and basic, and that nobody but service_role may call it. (Skipped without TEST_DATABASE_URL.)
 */
const enabled = Boolean(process.env.TEST_DATABASE_URL);
const TRIAL_LIFECYCLE_SQL = path.join(ROOT, "supabase", "pending-migrations", "20261202000000_trial_lifecycle.sql");
const TRIAL_LIFECYCLE_DOWN_SQL = path.join(ROOT, "supabase", "pending-migrations", "rollback", "20261202990000_trial_lifecycle.DOWN.sql");
const DAY = 86_400_000;
const START = new Date("2026-12-02T10:00:00.000Z");
const END = new Date(START.getTime() + 14 * DAY);
const at = (days: number) => new Date(START.getTime() + days * DAY);

afterAll(async () => {
  if (enabled) await dropAllIsolatedDatabases();
});

async function withDb(fn: (db: Isolated) => Promise<void>): Promise<void> {
  const db = await createIsolatedDatabase(process.env.TEST_DATABASE_URL);
  try {
    // the inner-page columns exist in the live table; the baseline subset does not carry them
    await db.pool.query(`alter table public.business_registrations
      add column if not exists description text not null default '', add column if not exists short_description text,
      add column if not exists cover_image text, add column if not exists gallery jsonb, add column if not exists services jsonb,
      add column if not exists opening_hours jsonb, add column if not exists testimonials jsonb, add column if not exists promotion jsonb,
      add column if not exists contact_name text, add column if not exists phone text, add column if not exists email text`);
    const exists = (await db.pool.query("select to_regclass('public.trial_lifecycle') is not null as ok")).rows[0].ok;
    if (!exists) await db.pool.query(read(TRIAL_LIFECYCLE_SQL));
    await fn(db);
  } finally {
    await db.drop();
  }
}

type SeedOptions = { status?: string; activePlan?: string; card?: boolean; done?: Partial<Record<"welcome_at" | "payment_link_at" | "owner_followup_at" | "moved_to_free_at" | "purge_warning_at" | "content_purged_at", Date>> };

/** A business on the no-card trial that started at START, with full inner-page content and a trial_lifecycle row. */
async function seedTrial(db: Isolated, o: SeedOptions = {}) {
  const user = (await db.pool.query("insert into auth.users default values returning id")).rows[0].id as string;
  const reg = (
    await db.pool.query(
      `insert into public.business_registrations (owner_id, slug, status, active_plan_id, billing_test_enabled, description, short_description, cover_image, gallery, services, opening_hours, testimonials, promotion)
       values ($1, 'biz-' || substr(md5(random()::text), 1, 8), 'approved', $2, true, 'תיאור מלא וארוך', 'תיאור קצר', 'https://x/cover.webp',
               '[{"url":"https://x/g1.webp","alt":"","order":0},{"url":"https://x/g2.webp","alt":"","order":1}]', '[{"title":"שירות"}]', '{"sun":"9-17"}',
               '[{"authorName":"נועה","text":"מעולה","imageUrl":"https://x/t1.webp"}]', '{"title":"מבצע"}') returning id`,
      [user, o.activePlan ?? "plus"],
    )
  ).rows[0].id as string;
  if (o.card) await db.pool.query("insert into public.billing_payment_methods (business_registration_id, owner_id, provider, provider_customer_id) values ($1, $2, 'sumit', '2503329106')", [reg, user]);
  const sub = (
    await db.pool.query(
      `insert into public.business_subscriptions (business_registration_id, owner_id, plan_id, status, trial_started_at, trial_ends_at, billing_interval, price_amount_ils, price_version, is_launch_price, payment_provider, offer_code, trial_days)
       values ($1, $2, 'plus', $3, $4, $5, 'monthly', 39, 'launch-2026', true, null, 'launch_standard', 14) returning id`,
      [reg, user, o.status ?? "trialing", START.toISOString(), END.toISOString()],
    )
  ).rows[0].id as string;
  const d = o.done ?? {};
  await db.pool.query(
    `insert into public.trial_lifecycle (business_registration_id, subscription_id, welcome_at, payment_link_at, owner_followup_at, moved_to_free_at, purge_warning_at, content_purged_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [reg, sub, d.welcome_at ?? null, d.payment_link_at ?? null, d.owner_followup_at ?? null, d.moved_to_free_at ?? null, d.purge_warning_at ?? null, d.content_purged_at ?? null],
  );
  return { user, reg, sub };
}

const run = async (db: Isolated, now: Date) => (await db.pool.query("select public.run_trial_lifecycle($1) as r", [now.toISOString()])).rows[0].r as Record<string, number>;
const kinds = async (db: Isolated, sub: string) => (await db.pool.query("select kind from public.billing_notices where subscription_id = $1 order by kind", [sub])).rows.map((r) => r.kind as string);
const registrationOf = async (db: Isolated, reg: string) => (await db.pool.query("select * from public.business_registrations where id = $1", [reg])).rows[0];
const lifecycleOf = async (db: Isolated, reg: string) => (await db.pool.query("select * from public.trial_lifecycle where business_registration_id = $1", [reg])).rows[0];

const STEP_TO_KIND: Record<Exclude<TrialLifecycleStep, "purge-content">, string> = {
  welcome: "trial_welcome",
  "payment-link": "trial_payment_link",
  "owner-followup": "owner_trial_followup",
  "moved-to-free": "trial_moved_to_free",
  "purge-warning": "trial_purge_warning",
};

describe.skipIf(!enabled)("run_trial_lifecycle (local Postgres)", () => {
  it("takes exactly the steps the application decides, over a matrix of days, states and cards", async () => {
    await withDb(async (db) => {
      const cases: Array<{ status: string; activePlan: string; card: boolean; days: number }> = [];
      for (const days of [0, 5, 10, 13.9, 14, 20, 37, 40, 44, 50]) {
        cases.push({ status: "trialing", activePlan: "plus", card: false, days });
        cases.push({ status: "trialing", activePlan: "plus", card: true, days });
        cases.push({ status: "expired", activePlan: "basic", card: false, days });
        cases.push({ status: "active", activePlan: "plus", card: true, days });
      }
      for (const c of cases) {
        const s = await seedTrial(db, c);
        // only THIS business may be in the run's scope: the others of the matrix were finished (purged) by their own case
        await run(db, at(c.days));
        const expected = decideTrialLifecycle({
          subscription: { status: c.status, trialStartedAt: START.toISOString(), trialEndsAt: END.toISOString() },
          hasSavedCard: c.card,
          activePlanId: c.activePlan,
          done: { welcomeAt: null, paymentLinkAt: null, ownerFollowupAt: null, movedToFreeAt: null, purgeWarningAt: null, contentPurgedAt: null },
          now: at(c.days),
        });
        const label = JSON.stringify(c);
        const expectedKinds = expected.filter((step): step is Exclude<TrialLifecycleStep, "purge-content"> => step !== "purge-content").map((step) => STEP_TO_KIND[step]).sort();
        expect(await kinds(db, s.sub), label).toEqual(expectedKinds);
        expect(Boolean((await lifecycleOf(db, s.reg)).content_purged_at), label).toBe(expected.includes("purge-content"));
        // finish this business so later cases' runs leave it alone
        await db.pool.query("update public.trial_lifecycle set content_purged_at = coalesce(content_purged_at, now()) where business_registration_id = $1", [s.reg]);
      }
    });
  });

  it("the owner's follow-up carries who to call; the customer's notices carry no contact details", async () => {
    await withDb(async (db) => {
      const s = await seedTrial(db);
      await db.pool.query("update public.business_registrations set contact_name = 'נועה כהן', phone = '050-1234567', email = 'noa@example.com' where id = $1", [s.reg]);
      await run(db, at(10));
      const notices = (await db.pool.query("select kind, payload from public.billing_notices where subscription_id = $1", [s.sub])).rows as Array<{ kind: string; payload: Record<string, unknown> }>;
      expect(notices.find((n) => n.kind === "owner_trial_followup")?.payload).toMatchObject({ contactName: "נועה כהן", phone: "050-1234567", email: "noa@example.com", registrationId: s.reg, amountIls: 39 });
      for (const n of notices.filter((x) => x.kind !== "owner_trial_followup")) expect(n.payload, n.kind).not.toHaveProperty("phone");
    });
  });

  it("is idempotent: a second run, and ten parallel runs, enqueue nothing more", async () => {
    await withDb(async (db) => {
      const s = await seedTrial(db);
      await run(db, at(10));
      expect(await kinds(db, s.sub)).toEqual(["owner_trial_followup", "trial_payment_link", "trial_welcome"]);
      await run(db, at(11));
      await Promise.all(Array.from({ length: 10 }, () => run(db, at(12))));
      expect(await kinds(db, s.sub)).toEqual(["owner_trial_followup", "trial_payment_link", "trial_welcome"]);
    });
  });

  it("the purge removes exactly the inner-page content, keeps the card listing, and records the images to delete", async () => {
    await withDb(async (db) => {
      const s = await seedTrial(db, { status: "expired", activePlan: "basic" });
      const report = await run(db, at(44));
      expect(report.purged).toBe(1);
      const reg = await registrationOf(db, s.reg);
      expect(reg).toMatchObject({ description: "תיאור קצר", short_description: "תיאור קצר", cover_image: "https://x/cover.webp", gallery: null, services: null, opening_hours: null, testimonials: null, promotion: null });
      const life = await lifecycleOf(db, s.reg);
      expect(life.content_purged_at).not.toBeNull();
      expect(life.purged_media).toEqual(["https://x/g1.webp", "https://x/g2.webp", "https://x/t1.webp"]);
      // a later run does nothing more
      expect((await run(db, at(50))).purged).toBe(0);
    });
  });

  it("a business that paid before day 44 is never warned or purged", async () => {
    await withDb(async (db) => {
      const s = await seedTrial(db, { status: "expired", activePlan: "basic" });
      await db.pool.query("update public.business_subscriptions set status = 'active' where id = $1", [s.sub]);
      await db.pool.query("update public.business_registrations set active_plan_id = 'plus' where id = $1", [s.reg]);
      expect(await run(db, at(44))).toMatchObject({ purged: 0, purge_warning: 0, moved_to_free: 0 });
      expect((await registrationOf(db, s.reg)).gallery).not.toBeNull();
    });
  });

  it("a trial without a trial_lifecycle row (legacy, started by an admin) is never touched", async () => {
    await withDb(async (db) => {
      const s = await seedTrial(db, { status: "expired", activePlan: "basic" });
      await db.pool.query("delete from public.trial_lifecycle where business_registration_id = $1", [s.reg]);
      await run(db, at(50));
      expect(await kinds(db, s.sub)).toEqual([]);
      expect((await registrationOf(db, s.reg)).gallery).not.toBeNull();
    });
  });

  it("the admin's handled mark: only on an open follow-up, needs an admin id, keeps the note", async () => {
    await withDb(async (db) => {
      const s = await seedTrial(db);
      const admin = (await db.pool.query("insert into auth.users default values returning id")).rows[0].id as string;
      expect((await db.pool.query("select public.mark_trial_followup_handled($1, $2, 'x') as ok", [s.reg, admin])).rows[0].ok).toBe(false); // no follow-up yet
      await run(db, at(10));
      await expect(db.pool.query("select public.mark_trial_followup_handled($1, null, 'x')", [s.reg])).rejects.toThrow(/admin id required/);
      expect((await db.pool.query("select public.mark_trial_followup_handled($1, $2, '  דיברתי איתה, ממשיכה  ') as ok", [s.reg, admin])).rows[0].ok).toBe(true);
      expect(await lifecycleOf(db, s.reg)).toMatchObject({ followup_handled_by: admin, followup_note: "דיברתי איתה, ממשיכה" });
      expect((await db.pool.query("select public.mark_trial_followup_handled($1, $2, 'again') as ok", [s.reg, admin])).rows[0].ok).toBe(false);
    });
  });

  it("the rollback removes everything it added and restores the outbox's kind list; a second UP then works again", async () => {
    await withDb(async (db) => {
      const s = await seedTrial(db);
      await run(db, at(10));
      await db.pool.query(read(TRIAL_LIFECYCLE_DOWN_SQL));
      const objects = (await db.pool.query("select to_regclass('public.trial_lifecycle') as t, to_regprocedure('public.run_trial_lifecycle(timestamptz)') as f, to_regprocedure('public.mark_trial_followup_handled(uuid,uuid,text)') as m, to_regprocedure('public.attach_card_to_trial(uuid,uuid)') as a")).rows[0];
      expect(objects).toEqual({ t: null, f: null, m: null, a: null });
      expect(await kinds(db, s.sub)).toEqual([]);
      await expect(db.pool.query("insert into public.billing_notices (kind, subscription_id, business_registration_id, owner_id, dedupe_key) values ('trial_welcome', $1, $2, $3, 'x')", [s.sub, s.reg, s.user])).rejects.toThrow(/billing_notices_kind/);
      await db.pool.query(read(TRIAL_LIFECYCLE_SQL));
    });
  });

  describe("attach_card_to_trial (the 'continue the subscription' page)", () => {
    const attach = async (db: Isolated, reg: string, owner: string) => (await db.pool.query("select public.attach_card_to_trial($1, $2) as r", [reg, owner])).rows[0].r as string;
    const subOf = async (db: Isolated, sub: string) => (await db.pool.query("select * from public.business_subscriptions where id = $1", [sub])).rows[0];
    const liveTrial = async (db: Isolated, o: SeedOptions = {}) => {
      const s = await seedTrial(db, o);
      // a trial that is running NOW (the matrix above uses fixed dates; this function checks against the real clock)
      await db.pool.query("update public.business_subscriptions set trial_started_at = now() - interval '10 days', trial_ends_at = now() + interval '4 days' where id = $1", [s.sub]);
      return s;
    };

    it("in the trial: hands it to the runner with the first charge at the END of the trial; charges nothing", async () => {
      await withDb(async (db) => {
        const s = await liveTrial(db, { card: true });
        const before = await subOf(db, s.sub);
        expect(await attach(db, s.reg, s.user)).toBe("continued-in-trial");
        const after = await subOf(db, s.sub);
        expect(after).toMatchObject({ status: "trialing", payment_provider: "sumit" });
        expect(new Date(after.next_billing_at).getTime()).toBe(new Date(before.trial_ends_at).getTime());
        expect(new Date(after.trial_ends_at).getTime()).toBe(new Date(before.trial_ends_at).getTime());
        expect(Number((await db.pool.query("select count(*)::int as n from public.billing_transactions")).rows[0].n)).toBe(0);
      });
    });

    it("after the downgrade: reopens with the first charge due now, keeps the business basic until it is paid, and fixes the deletion date", async () => {
      await withDb(async (db) => {
        const s = await seedTrial(db, { status: "expired", activePlan: "basic", card: true });
        await db.pool.query("update public.business_subscriptions set trial_started_at = now() - interval '20 days', trial_ends_at = now() - interval '6 days' where id = $1", [s.sub]);
        const originalPurge = new Date(Date.now() - 6 * DAY + 30 * DAY);
        expect(await attach(db, s.reg, s.user)).toBe("reopened");
        const sub = await subOf(db, s.sub);
        expect(sub).toMatchObject({ status: "trialing", payment_provider: "sumit" });
        expect(Math.abs(new Date(sub.next_billing_at).getTime() - Date.now())).toBeLessThan(60_000);
        expect((await registrationOf(db, s.reg)).active_plan_id).toBe("basic");
        expect(Math.abs(new Date((await lifecycleOf(db, s.reg)).purge_due_at).getTime() - originalPurge.getTime())).toBeLessThan(60_000);
      });
    });

    it("refuses without touching anything: another owner, no card, content already deleted, a paying subscription, no lifecycle row", async () => {
      await withDb(async (db) => {
        const s = await liveTrial(db, { card: true });
        const stranger = (await db.pool.query("insert into auth.users default values returning id")).rows[0].id as string;
        expect(await attach(db, s.reg, stranger)).toBe("not-owner");

        const noCard = await liveTrial(db);
        expect(await attach(db, noCard.reg, noCard.user)).toBe("no-card");

        const purged = await seedTrial(db, { status: "expired", activePlan: "basic", card: true, done: { content_purged_at: new Date() } });
        expect(await attach(db, purged.reg, purged.user)).toBe("content-purged");

        const paying = await liveTrial(db, { card: true });
        await db.pool.query("update public.business_subscriptions set status = 'active' where id = $1", [paying.sub]);
        expect(await attach(db, paying.reg, paying.user)).toBe("not-eligible");

        const legacy = await liveTrial(db, { card: true });
        await db.pool.query("delete from public.trial_lifecycle where business_registration_id = $1", [legacy.reg]);
        expect(await attach(db, legacy.reg, legacy.user)).toBe("not-a-registration-trial");

        expect((await subOf(db, noCard.sub)).payment_provider).toBeNull();
      });
    });
  });

  it("only service_role may run it, read the table or mark a follow-up", async () => {
    await withDb(async (db) => {
      for (const role of ["anon", "authenticated"]) {
        const client = await db.connect();
        try {
          await client.query(`set role ${role}`);
          await expect(client.query("select public.run_trial_lifecycle()")).rejects.toThrow(/permission denied/);
          await expect(client.query("select * from public.trial_lifecycle")).rejects.toThrow(/permission denied/);
          await expect(client.query("select public.mark_trial_followup_handled(gen_random_uuid(), gen_random_uuid())")).rejects.toThrow(/permission denied/);
          await expect(client.query("select public.attach_card_to_trial(gen_random_uuid(), gen_random_uuid())")).rejects.toThrow(/permission denied/);
        } finally {
          await client.end();
        }
      }
      const client = await db.connect();
      try {
        await client.query("set role service_role");
        await client.query("select public.run_trial_lifecycle()");
      } finally {
        await client.end();
      }
    });
  });
});

describe.skipIf(!enabled)("set_business_pilot (20261231000000_pilot_group.sql)", () => {
  const PILOT_SQL = path.join(ROOT, "supabase", "pending-migrations", "20261231000000_pilot_group.sql");
  const PILOT_DOWN_SQL = path.join(ROOT, "supabase", "pending-migrations", "rollback", "20261231990000_pilot_group.DOWN.sql");

  /** The baseline subset has no offer_code; databases are reused between tests, so apply the migration only when it is not there. */
  async function applyPilot(db: Isolated) {
    await db.pool.query("alter table public.business_registrations add column if not exists offer_code text not null default 'launch_standard'");
    const applied = (await db.pool.query("select to_regprocedure('public.set_business_pilot(uuid,boolean)') is not null as ok")).rows[0].ok;
    if (!applied) await db.pool.query(read(PILOT_SQL));
    await db.pool.query("create or replace trigger offer_freeze_test before update of offer_code on public.business_registrations for each row execute function public.prevent_offer_change_after_subscription()");
  }

  async function seedRecent(db: Isolated, startedDaysAgo: number, status = "trialing") {
    await applyPilot(db);
    const seeded = await seedTrial(db, { status, activePlan: status === "expired" ? "basic" : "plus" });
    await db.pool.query("update public.business_subscriptions set trial_started_at = now() - make_interval(days => $2), trial_ends_at = now() - make_interval(days => $2) + interval '14 days' where id = $1", [seeded.sub, startedDaysAgo]);
    return seeded;
  }
  const mark = async (db: Isolated, reg: string, pilot: boolean) => (await db.pool.query("select public.set_business_pilot($1, $2) as r", [reg, pilot])).rows[0].r as string;
  const subOf = async (db: Isolated, sub: string) => (await db.pool.query("select *, round(extract(epoch from trial_ends_at - trial_started_at) / 86400) as days from public.business_subscriptions where id = $1", [sub])).rows[0];

  it("extends a running trial to 60 days, moves the reminder, and can be undone", () =>
    withDb(async (db) => {
      const { reg, sub } = await seedRecent(db, 11);
      await run(db, new Date());
      expect(await kinds(db, sub)).toContain("trial_payment_link");
      expect(await mark(db, reg, true)).toBe("saved");
      expect(await subOf(db, sub)).toMatchObject({ offer_code: "pilot_2026", trial_days: 60, days: "60", status: "trialing" });
      expect((await registrationOf(db, reg)).offer_code).toBe("pilot_2026");
      expect((await lifecycleOf(db, reg)).payment_link_at).toBeNull();
      expect((await run(db, new Date())).payment_link).toBe(0);
      expect((await run(db, new Date(Date.now() + 46 * DAY))).payment_link).toBe(1);
      expect(await mark(db, reg, true)).toBe("unchanged");
      expect(await mark(db, reg, false)).toBe("saved");
      expect(await subOf(db, sub)).toMatchObject({ offer_code: "launch_standard", trial_days: 14, days: "14" });
      await expect(db.pool.query("update public.business_registrations set offer_code = 'pilot_2026' where id = $1", [reg])).rejects.toThrow(/offer_code cannot be changed/);
    }));

  it("reopens a trial that just ended, refuses a paying subscription and one older than two months", () =>
    withDb(async (db) => {
      const ended = await seedRecent(db, 20, "expired");
      expect(await mark(db, ended.reg, true)).toBe("reopened");
      expect((await registrationOf(db, ended.reg)).active_plan_id).toBe("plus");
      expect((await subOf(db, ended.sub)).status).toBe("trialing");
      await db.pool.query("update public.business_subscriptions set status = 'active' where id = $1", [ended.sub]);
      expect(await mark(db, ended.reg, false)).toBe("paying");
      await db.pool.query("update public.business_subscriptions set status = 'expired', trial_started_at = now() - interval '70 days', trial_ends_at = now() - interval '56 days' where id = $1", [ended.sub]);
      const old = await seedTrial(db, { status: "expired", activePlan: "basic" });
      await db.pool.query("update public.business_subscriptions set trial_started_at = now() - interval '70 days', trial_ends_at = now() - interval '56 days' where id = $1", [old.sub]);
      expect(await mark(db, old.reg, true)).toBe("too-late");
    }));

  it("only service_role may call it, and DOWN removes it", () =>
    withDb(async (db) => {
      await applyPilot(db);
      const can = async (role: string) => (await db.pool.query("select has_function_privilege($1, 'public.set_business_pilot(uuid,boolean)', 'execute') as ok", [role])).rows[0].ok;
      expect([await can("anon"), await can("authenticated"), await can("service_role")]).toEqual([false, false, true]);
      await db.pool.query(read(PILOT_DOWN_SQL));
      expect((await db.pool.query("select to_regprocedure('public.set_business_pilot(uuid,boolean)') as f")).rows[0].f).toBeNull();
    }));
});
