import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin-client", () => ({ isSupabaseAdminConfigured: () => true, createAdminSupabaseClient: () => { throw new Error("the real database must not be used"); } }));

import { PaymentProviderError, type PaymentProvider } from "@/domain/payments/payment-provider";
import { continueSubscriptionWithSumitCard, getOwnerContinueState, type ContinueAdminClient } from "./continue-subscription-service";

const REG = "66666666-6666-6666-6666-666666666666";
const SUB = "sub-1";
const OWNER = "owner-uuid-1";
const EMAIL = "noa@example.com";
const TOKEN = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const DAY = 86_400_000;
const START = new Date("2026-12-02T10:00:00.000Z");
const END = new Date(START.getTime() + 14 * DAY);
const at = (days: number) => new Date(START.getTime() + days * DAY);

type Row = Record<string, unknown>;
const db = {
  tables: {} as Record<string, Row[]>,
  rpcResult: "continued-in-trial" as unknown,
  rpcError: null as null | { message: string },
  upsertError: null as null | { message: string },
  rpcCalls: [] as Array<{ fn: string; args: Row }>,
};

/** In-memory tables with the query shapes the service uses (select/eq/maybeSingle, thenable select, upsert, delete). */
function from(table: string) {
  const filters: Array<[string, unknown]> = [];
  let op: "select" | "upsert" | "delete" = "select";
  let payload: Row = {};
  const rows = () => (db.tables[table] ??= []);
  const matching = () => rows().filter((row) => filters.every(([k, v]) => row[k] === v));
  async function exec() {
    if (op === "select") return { data: matching(), error: null };
    if (op === "upsert") {
      if (db.upsertError) return { data: null, error: db.upsertError };
      const existing = rows().find((row) => row.business_registration_id === payload.business_registration_id);
      if (existing) Object.assign(existing, payload);
      else rows().push({ id: `card-${rows().length + 1}`, ...payload });
      return { data: null, error: null };
    }
    const doomed = matching();
    db.tables[table] = rows().filter((row) => !doomed.includes(row));
    return { data: doomed, error: null };
  }
  const q = {
    select: () => q,
    eq(column: string, value: unknown) {
      filters.push([column, value]);
      return q;
    },
    upsert(row: Row) {
      op = "upsert";
      payload = row;
      return q;
    },
    delete() {
      op = "delete";
      return q;
    },
    async maybeSingle() {
      const { data, error } = await exec();
      return { data: Array.isArray(data) ? (data[0] ?? null) : null, error };
    },
    then(resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) {
      return exec().then(resolve, reject);
    },
  };
  return q;
}
const admin: ContinueAdminClient = {
  from,
  rpc: async (fn, args) => {
    db.rpcCalls.push({ fn, args });
    return { data: db.rpcError ? null : db.rpcResult, error: db.rpcError };
  },
};

function makeProvider(overrides: Partial<PaymentProvider> = {}) {
  const provider = {
    id: "sumit",
    dryRun: true,
    savePaymentMethod: vi.fn(async () => ({ customerId: "77", paymentMethodId: "5", cardMask: "458045******4580" })),
    getPaymentMethod: vi.fn(),
    removePaymentMethod: vi.fn(async () => undefined),
    charge: vi.fn(),
    getPayment: vi.fn(),
    ...overrides,
  };
  return provider as unknown as PaymentProvider & { savePaymentMethod: ReturnType<typeof vi.fn>; removePaymentMethod: ReturnType<typeof vi.fn>; charge: ReturnType<typeof vi.fn> };
}

const ENV_KEYS = ["PAYMENTS_PROVIDER", "SUMIT_COMPANY_ID", "SUMIT_API_KEY", "SUMIT_API_PUBLIC_KEY", "SUMIT_ENVIRONMENT", "SUMIT_TEST_COMPANY_ID", "SUMIT_TEST_EMAILS"] as const;
function configureSumit() {
  process.env.SUMIT_COMPANY_ID = "123456";
  process.env.SUMIT_API_KEY = "secret-api-key-for-tests";
  process.env.SUMIT_API_PUBLIC_KEY = "public-key-for-tests";
  process.env.SUMIT_ENVIRONMENT = "test";
  process.env.SUMIT_TEST_COMPANY_ID = "123456";
  process.env.SUMIT_TEST_EMAILS = EMAIL;
}

function seed(o: { status?: string; activePlan?: string; card?: boolean; purgedAt?: string | null } = {}) {
  db.tables = {
    business_registrations: [{ id: REG, owner_id: OWNER, business_name: "הסטודיו של נועה", active_plan_id: o.activePlan ?? "plus", status: "approved" }],
    trial_lifecycle: [{ business_registration_id: REG, subscription_id: SUB, content_purged_at: o.purgedAt ?? null, purge_due_at: null }],
    business_subscriptions: [{ id: SUB, status: o.status ?? "trialing", plan_id: "plus", trial_started_at: START.toISOString(), trial_ends_at: END.toISOString(), billing_interval: "monthly", price_amount_ils: 39 }],
    billing_payment_methods: o.card ? [{ id: "card-0", business_registration_id: REG, owner_id: OWNER, provider: "sumit", provider_customer_id: "70" }] : [],
  };
}

const run = (provider = makeProvider(), days = 10, over: Partial<Parameters<typeof continueSubscriptionWithSumitCard>[0]> = {}) =>
  continueSubscriptionWithSumitCard({ ownerId: OWNER, ownerEmail: EMAIL, payer: { name: "Noa Levi", email: EMAIL, phone: "0545218644" }, singleUseToken: TOKEN, ...over }, { provider, admin, now: () => at(days) });

beforeEach(() => {
  seed();
  db.rpcResult = "continued-in-trial";
  db.rpcError = null;
  db.upsertError = null;
  db.rpcCalls = [];
  configureSumit();
});
afterEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
});

describe("getOwnerContinueState", () => {
  it("finds the owner's no-card trial and says what the page may offer", async () => {
    expect(await getOwnerContinueState(OWNER, { admin, now: () => at(10) })).toEqual({ registrationId: REG, businessName: "הסטודיו של נועה", planId: "plus", price: { amountIls: 39, interval: "monthly" }, option: { kind: "in-trial", firstChargeAt: END } });
  });

  it("someone else's business, or a business without a lifecycle row, is never returned", async () => {
    expect(await getOwnerContinueState("someone-else", { admin })).toBeNull();
    db.tables.trial_lifecycle = [];
    expect(await getOwnerContinueState(OWNER, { admin })).toBeNull();
  });
});

describe("continueSubscriptionWithSumitCard (mocks only - no real SUMIT, no real database)", () => {
  it("in the trial: saves the card at SUMIT, records only ids and the mask, and hands the trial to the runner - charging nothing", async () => {
    const provider = makeProvider();
    expect(await run(provider)).toEqual({ success: true, outcome: "continued-in-trial" });
    expect(provider.savePaymentMethod).toHaveBeenCalledWith({ externalCustomerId: REG, customer: { name: "Noa Levi", email: EMAIL, phone: "0545218644" }, paymentToken: TOKEN });
    expect(provider.charge).not.toHaveBeenCalled();
    expect(db.tables.billing_payment_methods).toEqual([expect.objectContaining({ business_registration_id: REG, owner_id: OWNER, provider: "sumit", provider_token: null, provider_customer_id: "77", provider_payment_method_id: "5", card_mask: "458045******4580" })]);
    expect(JSON.stringify(db.tables)).not.toContain(TOKEN);
    expect(db.rpcCalls).toEqual([{ fn: "attach_card_to_trial", args: { p_registration_id: REG, p_owner_id: OWNER } }]);
  });

  it("after the downgrade, with the content still kept: saves the card and reopens", async () => {
    seed({ status: "expired", activePlan: "basic" });
    db.rpcResult = "reopened";
    expect(await run(makeProvider(), 20)).toEqual({ success: true, outcome: "reopened" });
  });

  it("is closed to anyone outside the SUMIT test list, and while SUMIT is not configured", async () => {
    const provider = makeProvider();
    expect(await run(provider, 10, { ownerEmail: "other@example.com" })).toEqual({ success: false, reason: "sumit-not-configured" });
    process.env.SUMIT_ENVIRONMENT = "production";
    expect(await run(provider)).toEqual({ success: false, reason: "sumit-not-configured" });
    expect(provider.savePaymentMethod).not.toHaveBeenCalled();
  });

  it("never asks SUMIT for anything when there is nothing to continue: a card already saved, content deleted, a paying business", async () => {
    const provider = makeProvider();
    seed({ card: true });
    expect(await run(provider)).toEqual({ success: false, reason: "not-eligible" });
    seed({ status: "expired", activePlan: "basic", purgedAt: at(44).toISOString() });
    expect(await run(provider, 50)).toEqual({ success: false, reason: "not-eligible" });
    seed({ status: "active" });
    expect(await run(provider)).toEqual({ success: false, reason: "not-eligible" });
    expect(provider.savePaymentMethod).not.toHaveBeenCalled();
  });

  it("refuses an input that is not a plausible one-time token or has no payer name", async () => {
    const provider = makeProvider();
    expect(await run(provider, 10, { singleUseToken: "4580458045804580" })).toEqual({ success: false, reason: "invalid-input" });
    expect(await run(provider, 10, { payer: { name: "  " } })).toEqual({ success: false, reason: "invalid-input" });
    expect(provider.savePaymentMethod).not.toHaveBeenCalled();
  });

  it("a card SUMIT rejects is reported as such, and nothing is recorded", async () => {
    const provider = makeProvider({ savePaymentMethod: vi.fn(async () => { throw new PaymentProviderError("rejected", "rejected", "declined"); }) });
    expect(await run(provider)).toEqual({ success: false, reason: "rejected" });
    expect(db.tables.billing_payment_methods).toEqual([]);
    expect(db.rpcCalls).toEqual([]);
  });

  it("when the database refuses at the last step, the card is removed at SUMIT again and our row is deleted - nothing chargeable is left", async () => {
    const provider = makeProvider();
    db.rpcResult = "content-purged";
    expect(await run(provider)).toEqual({ success: false, reason: "not-eligible" });
    expect(provider.removePaymentMethod).toHaveBeenCalledWith("77");
    expect(db.tables.billing_payment_methods).toEqual([]);
  });

  it("when recording the card fails, the card is removed at SUMIT and the trial is not touched", async () => {
    const provider = makeProvider();
    db.upsertError = { message: "boom" };
    expect(await run(provider)).toEqual({ success: false, reason: "unknown-error" });
    expect(provider.removePaymentMethod).toHaveBeenCalledWith("77");
    expect(db.rpcCalls).toEqual([]);
  });
});
