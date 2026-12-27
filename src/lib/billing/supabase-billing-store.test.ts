import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin-client", () => ({ createAdminSupabaseClient: () => { throw new Error("the real client must not be used"); } }));

import { createSupabaseBillingStore, type BillingRpcClient } from "./supabase-billing-store";

type Call = { fn: string; args: Record<string, unknown> | undefined };
function fakeClient(reply: (fn: string) => { data: unknown; error: { message: string } | null }, settingsRows: unknown[] = []) {
  const calls: Call[] = [];
  const client: BillingRpcClient = {
    rpc: async (fn, args) => {
      calls.push({ fn, args });
      return reply(fn);
    },
    from: (table) => ({ select: () => ({ limit: async () => (table === "billing_settings" ? { data: settingsRows, error: null } : { data: [], error: null }) }) }),
  };
  return { client, calls };
}
const ok = (data: unknown) => ({ data, error: null });

describe("the production store talks to the database with the same function and argument names the migrations define", () => {
  it("claim: named arguments, ISO times, and the refusal reason is returned", async () => {
    const { client, calls } = fakeClient(() => ok([{ attempt_id: null, refused_reason: "open-attempt" }]));
    const result = await createSupabaseBillingStore(client).claim({
      subscriptionId: "s1", runId: "r1", environment: "test", cycleIndex: 0, kind: "charge", amountAgorot: 3900,
      dueAt: new Date("2026-11-24T10:30:41.274Z"), periodStart: new Date("2026-11-24T10:30:41.274Z"), periodEnd: new Date("2026-12-24T10:30:41.274Z"), mode: "capture", afterCustomerConfirmation: false,
    });
    expect(result).toEqual({ attemptId: null, refusedReason: "open-attempt" });
    expect(calls[0]).toEqual({
      fn: "claim_charge_attempt",
      args: { p_subscription_id: "s1", p_run_id: "r1", p_environment: "test", p_cycle_index: 0, p_kind: "charge", p_amount_agorot: 3900, p_due_at: "2026-11-24T10:30:41.274Z", p_period_start: "2026-11-24T10:30:41.274Z", p_period_end: "2026-12-24T10:30:41.274Z", p_mode: "capture", p_after_customer_confirmation: false },
    });
  });

  it("markRequestSent returns what to send; an empty answer is an error (nothing may be sent without it)", async () => {
    const good = fakeClient(() => ok([{ out_customer_id: "77", out_correlation_ref: "NS-1", out_request_sent_at: "2026-11-24T10:31:00.123456+00:00" }]));
    expect(await createSupabaseBillingStore(good.client).markRequestSent("a1")).toMatchObject({ providerCustomerId: "77", correlationRef: "NS-1" });
    expect(good.calls[0]).toEqual({ fn: "mark_request_sent", args: { p_attempt_id: "a1" } });
    const bad = fakeClient(() => ok([]));
    await expect(createSupabaseBillingStore(bad.client).markRequestSent("a1")).rejects.toThrow(/did not confirm/);
  });

  it("applyOutcome sends the whole decision in one call; recordProviderAnswer, attention and reconciliation use their own functions", async () => {
    const { client, calls } = fakeClient(() => ok(null));
    const store = createSupabaseBillingStore(client);
    await store.applyOutcome({ attemptId: "a1", outcome: "succeeded", providerPaymentId: "PAY-1", providerDocumentId: "DOC-1", providerDocumentNumber: null, providerStatus: "000", error: null, patch: { status: "active" }, transaction: null, businessEvent: "subscription_activated", activatePlan: true, attention: null });
    await store.recordProviderAnswer({ attemptId: "a1", providerPaymentId: "PAY-1", providerDocumentId: null, providerStatus: "000", providerValid: true, providerAmountAgorot: 3900 });
    await store.recordAttentionEvent({ providerEventId: "price-hold:s1:cycle-0", eventType: "price-not-defined", registrationId: "reg", subscriptionId: "s1", message: "m", summary: { a: 1 } });
    await store.recordReconciliation({ attemptId: "a1", result: "payment-found", paymentId: "PAY-1", note: "n" });
    expect(calls.map((c) => c.fn)).toEqual(["apply_charge_outcome", "record_provider_answer", "record_attention_event", "record_reconciliation"]);
    expect(calls[0].args).toEqual({ p_attempt_id: "a1", p_outcome: "succeeded", p_provider_payment_id: "PAY-1", p_provider_document_id: "DOC-1", p_provider_document_number: null, p_provider_status: "000", p_error: null, p_patch: { status: "active" }, p_transaction: null, p_business_event: "subscription_activated", p_activate_plan: true, p_attention: null, p_resolved_by: null, p_resolution_note: null, p_manual_evidence: false });
  });

  it("sweep sends an interval, escalation takes none, and counts come back as numbers", async () => {
    const { client, calls } = fakeClient((fn) => ok(fn === "sweep_stale_claims" ? 2 : 1));
    const store = createSupabaseBillingStore(client);
    expect(await store.sweepStaleClaims(30)).toBe(2);
    expect(await store.escalateUncertainAttempts()).toBe(1);
    expect(calls[0]).toEqual({ fn: "sweep_stale_claims", args: { p_lease: "30 minutes" } });
    expect(calls[1]).toEqual({ fn: "escalate_uncertain_attempts", args: {} });
  });

  it("rows become typed values: dates (with milliseconds), numbers, booleans", async () => {
    const { client } = fakeClient(() =>
      ok([{ subscription_id: "s1", business_registration_id: "r1", status: "trialing", plan_id: "plus", billing_interval: "monthly", trial_ends_at: "2026-11-24T10:30:41.274+00:00", next_billing_at: "2026-11-24T10:30:41.274+00:00", paid_cycles: 0, cancel_at_period_end: false, payment_failed_at: null, price_amount_ils: 39, price_version: "launch-2026", is_launch_price: true, launch_price_ends_at: "2027-10-25T09:30:41.274+00:00", provider_customer_id: "2503329106", pilot_allowed: true }]),
    );
    const [c] = await createSupabaseBillingStore(client).listCandidates(10);
    expect(c.trialEndsAt?.toISOString()).toBe("2026-11-24T10:30:41.274Z");
    expect(c).toMatchObject({ subscriptionId: "s1", paidCycles: 0, priceAmountIls: 39, isLaunchPrice: true, providerCustomerId: "2503329106", pilotAllowed: true, paymentFailedAt: null });
  });

  it("settings: a missing row means everything off; a database error is an error", async () => {
    const empty = fakeClient(() => ok(null), []);
    expect((await createSupabaseBillingStore(empty.client).getSettings()).automaticBillingEnabled).toBe(false);
    const row = fakeClient(() => ok(null), [{ automatic_billing_enabled: true, pilot_only: true, customer_failure_notices_ready: false, max_charges_per_run: 10, max_amount_agorot: 200000 }]);
    expect(await createSupabaseBillingStore(row.client).getSettings()).toEqual({ automaticBillingEnabled: true, pilotOnly: true, customerFailureNoticesReady: false, maxChargesPerRun: 10, maxAmountAgorot: 200000 });
    const failing = fakeClient(() => ({ data: null, error: { message: "boom" } }));
    await expect(createSupabaseBillingStore(failing.client).listCandidates(5)).rejects.toThrow(/list_charge_candidates: boom/);
    await expect(createSupabaseBillingStore(failing.client).sweepStaleClaims(30)).rejects.toThrow(/boom/);
  });
});
