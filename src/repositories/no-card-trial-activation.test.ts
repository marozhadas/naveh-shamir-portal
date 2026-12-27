import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin-client", () => ({ isSupabaseAdminConfigured: () => true, createAdminSupabaseClient: () => { throw new Error("the real database must not be used"); } }));

import { activateNoCardTrialAtRegistration, type NoCardTrialAdminClient } from "./no-card-trial-activation";

const REGISTRATION_ID = "66666666-6666-6666-6666-666666666666";
const OWNER = "owner-uuid-1";
const NOW = new Date("2026-12-02T10:00:00.000Z");

type Row = Record<string, unknown>;
type Table = "business_registrations" | "business_subscriptions" | "business_events_log" | "trial_lifecycle";

const state = {
  business_registrations: [] as Row[],
  business_subscriptions: [] as Row[],
  business_events_log: [] as Row[],
  trial_lifecycle: [] as Row[],
  approveMatchesNothing: false,
  nextId: 1,
};

/** In-memory stand-in: UNIQUE(business_registration_id) on subscriptions, filtered updates, and a tick between steps so concurrent calls interleave. */
function from(table: Table) {
  const filters: Array<[string, unknown]> = [];
  let op: "select" | "insert" | "update" | "delete" = "select";
  let payload: Row = {};
  const matching = () => state[table].filter((row) => filters.every(([column, value]) => row[column] === value));

  async function exec(): Promise<{ rows: Row[]; error: { code?: string; message: string } | null }> {
    await Promise.resolve();
    await Promise.resolve();
    if (op === "select") return { rows: matching(), error: null };
    if (op === "insert") {
      if (table === "business_subscriptions" && state.business_subscriptions.some((row) => row.business_registration_id === payload.business_registration_id)) {
        return { rows: [], error: { code: "23505", message: "duplicate key" } };
      }
      const row = { id: `${table}-${state.nextId++}`, created_at: NOW.toISOString(), updated_at: NOW.toISOString(), ...payload };
      state[table].push(row);
      return { rows: [row], error: null };
    }
    if (op === "update") {
      if (table === "business_registrations" && state.approveMatchesNothing) return { rows: [], error: null };
      const rows = matching();
      for (const row of rows) Object.assign(row, payload);
      return { rows, error: null };
    }
    const doomed = matching();
    state[table] = state[table].filter((row) => !doomed.includes(row));
    return { rows: doomed, error: null };
  }

  const query = {
    select: () => query,
    eq(column: string, value: unknown) {
      filters.push([column, value]);
      return query;
    },
    insert(row: Row) {
      op = "insert";
      payload = row;
      return query;
    },
    update(row: Row) {
      op = "update";
      payload = row;
      return query;
    },
    delete() {
      op = "delete";
      return query;
    },
    async maybeSingle() {
      const { rows, error } = await exec();
      return { data: rows[0] ?? null, error };
    },
    async single() {
      const { rows, error } = await exec();
      return { data: rows[0] ?? null, error };
    },
    then(resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) {
      return exec().then(({ rows, error }) => ({ data: rows, error })).then(resolve, reject);
    },
  };
  return query;
}

const admin = { from: (table: string) => from(table as Table) } as unknown as NoCardTrialAdminClient;
const run = (ownerId = OWNER) => activateNoCardTrialAtRegistration(REGISTRATION_ID, ownerId, { admin, now: () => NOW });
const registration = () => state.business_registrations[0];

beforeEach(() => {
  state.business_registrations = [{ id: REGISTRATION_ID, status: "pending", slug: "noa-studio", owner_id: OWNER, plan_tier: "premium", selected_billing_interval: "monthly", offer_code: "launch_standard", active_plan_id: "basic", reviewed_at: null, rejection_reason: null }];
  state.business_subscriptions = [];
  state.business_events_log = [];
  state.trial_lifecycle = [];
  state.approveMatchesNothing = false;
  state.nextId = 1;
});

describe("starting the free trial at registration (no card, no approval)", () => {
  it("starts a 14-day trial with no payment provider and publishes the business on the chosen plan", async () => {
    const result = await run();
    expect(result).toMatchObject({ success: true, offerCode: "launch_standard", trialDays: 14, trialEndsAt: "2026-12-16T10:00:00.000Z" });
    expect(state.business_subscriptions).toHaveLength(1);
    expect(state.business_subscriptions[0]).toMatchObject({
      business_registration_id: REGISTRATION_ID,
      owner_id: OWNER,
      plan_id: "premium",
      status: "trialing",
      trial_started_at: NOW.toISOString(),
      trial_ends_at: "2026-12-16T10:00:00.000Z",
      trial_days: 14,
      price_amount_ils: 49,
      is_launch_price: true,
      payment_provider: null,
      provider_subscription_id: null,
      next_billing_at: null,
    });
    expect(registration()).toMatchObject({ status: "approved", active_plan_id: "premium", reviewed_at: NOW.toISOString() });
  });

  it("logs a trial_started event that says it started at registration, without a card", async () => {
    await run();
    expect(state.business_events_log).toHaveLength(1);
    expect(state.business_events_log[0]).toMatchObject({ event_type: "trial_started", actor_id: OWNER, metadata: { startedAtRegistration: true, noCard: true, trialDays: 14, planId: "premium" } });
  });

  it("opts the trial into the lifecycle job (one trial_lifecycle row for this business and subscription)", async () => {
    await run();
    expect(state.trial_lifecycle).toHaveLength(1);
    expect(state.trial_lifecycle[0]).toMatchObject({ business_registration_id: REGISTRATION_ID, subscription_id: state.business_subscriptions[0].id });
  });

  it("no lifecycle row when the trial did not start", async () => {
    state.approveMatchesNothing = true;
    await run();
    expect(state.trial_lifecycle).toHaveLength(0);
  });

  it("a yearly track keeps the yearly price snapshot", async () => {
    state.business_registrations[0].selected_billing_interval = "yearly";
    state.business_registrations[0].plan_tier = "plus";
    await run();
    expect(state.business_subscriptions[0]).toMatchObject({ plan_id: "plus", billing_interval: "yearly", price_amount_ils: 390 });
  });

  it("only the owner of the row can start it - nobody else, and not an empty id", async () => {
    expect(await run("someone-else")).toEqual({ success: false, reason: "not-owner" });
    expect(await run("")).toEqual({ success: false, reason: "not-owner" });
    expect(state.business_subscriptions).toHaveLength(0);
    expect(registration().status).toBe("pending");
  });

  it("refuses a business that is not pending (already approved, rejected) or has no clean English slug", async () => {
    state.business_registrations[0].status = "rejected";
    expect(await run()).toEqual({ success: false, reason: "not-pending" });
    state.business_registrations[0].status = "pending";
    state.business_registrations[0].slug = "נועה-סטודיו";
    expect(await run()).toEqual({ success: false, reason: "invalid-slug" });
    expect(state.business_subscriptions).toHaveLength(0);
  });

  it("a business on the free tier gets no trial", async () => {
    state.business_registrations[0].plan_tier = "free";
    expect(await run()).toEqual({ success: false, reason: "invalid-plan" });
    expect(state.business_subscriptions).toHaveLength(0);
  });

  it("two simultaneous submissions start exactly one trial; the trial is never restarted", async () => {
    const [a, b] = await Promise.all([run(), run()]);
    expect([a.success, b.success].filter(Boolean)).toHaveLength(1);
    expect(state.business_subscriptions).toHaveLength(1);
    expect(await run()).toEqual({ success: false, reason: "not-pending" });
  });

  it("if publishing fails, the subscription it wrote is removed again - never a half-started trial", async () => {
    state.approveMatchesNothing = true;
    expect(await run()).toEqual({ success: false, reason: "approve-failed" });
    expect(state.business_subscriptions).toHaveLength(0);
    expect(registration()).toMatchObject({ status: "pending", active_plan_id: "basic" });
  });
});
