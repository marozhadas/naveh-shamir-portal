import "server-only";
import { createAdminSupabaseClient } from "@/lib/supabase/admin-client";
import type { BillingStore } from "./billing-store";
import { FUNCTIONS, SETTINGS_OFF, abandonArgs, applyOutcomeArgs, attentionEventArgs, claimArgs, mapCandidate, mapAttemptDetail, mapClaimResult, mapOpenAttempt, mapSentAttempt, mapSettings, providerAnswerArgs, reconciliationArgs } from "./billing-rows";

/**
 * The production BillingStore: the SQL functions of the 2C-2 / 2C-3 migrations through the service-role client. Thin on purpose - all
 * rules live in the database functions and in domain/billing. The Supabase client's generated types do not know these functions
 * until the migrations are applied (and the types regenerated), hence the narrow structural type below.
 */

type Row = Record<string, unknown>;
type Result = { data: unknown; error: { message: string } | null };
export type BillingRpcClient = {
  rpc: (fn: string, args?: Record<string, unknown>) => PromiseLike<Result>;
  from: (table: string) => { select: (columns: string) => { limit: (count: number) => PromiseLike<Result> } };
};

const rows = (data: unknown): Row[] => (Array.isArray(data) ? (data as Row[]) : data && typeof data === "object" ? [data as Row] : []);

export function createSupabaseBillingStore(client: BillingRpcClient = createAdminSupabaseClient() as unknown as BillingRpcClient): BillingStore {
  const call = async (fn: string, args: Record<string, unknown> = {}): Promise<Row[]> => {
    const { data, error } = await client.rpc(fn, args);
    if (error) throw new Error(`${fn}: ${error.message}`);
    return rows(data);
  };

  return {
    async getSettings() {
      const { data, error } = await client.from("billing_settings").select("*").limit(1);
      if (error) throw new Error(`billing_settings: ${error.message}`);
      const row = rows(data)[0];
      return row ? mapSettings(row) : SETTINGS_OFF;
    },
    async listCandidates(limit) {
      return (await call(FUNCTIONS.listCandidates, { p_limit: limit })).map(mapCandidate);
    },
    async claim(request) {
      return mapClaimResult((await call(FUNCTIONS.claim, claimArgs(request)))[0]);
    },
    async markRequestSent(attemptId) {
      return mapSentAttempt((await call(FUNCTIONS.markRequestSent, { p_attempt_id: attemptId }))[0]);
    },
    async recordProviderAnswer(record) {
      await call(FUNCTIONS.recordProviderAnswer, providerAnswerArgs(record));
    },
    async applyOutcome(request) {
      await call(FUNCTIONS.applyOutcome, applyOutcomeArgs(request));
    },
    async recordAttentionEvent(request) {
      await call(FUNCTIONS.recordAttentionEvent, attentionEventArgs(request));
    },
    async sweepStaleClaims(leaseMinutes) {
      const { data, error } = await client.rpc(FUNCTIONS.sweepStaleClaims, { p_lease: `${Math.max(1, Math.floor(leaseMinutes))} minutes` });
      if (error) throw new Error(`${FUNCTIONS.sweepStaleClaims}: ${error.message}`);
      return Number(data ?? 0);
    },
    async escalateUncertainAttempts() {
      const { data, error } = await client.rpc(FUNCTIONS.escalateUncertainAttempts, {});
      if (error) throw new Error(`${FUNCTIONS.escalateUncertainAttempts}: ${error.message}`);
      return Number(data ?? 0);
    },
    async listOpenAttempts() {
      return (await call(FUNCTIONS.listOpenAttempts)).map(mapOpenAttempt);
    },
    async getAttempt(attemptId) {
      const row = (await call(FUNCTIONS.getAttempt, { p_attempt_id: attemptId }))[0];
      return row ? mapAttemptDetail(row) : null;
    },
    async recordReconciliation(record) {
      await call(FUNCTIONS.recordReconciliation, reconciliationArgs(record));
    },
    async abandonAttempt(request) {
      await call(FUNCTIONS.abandonAttempt, abandonArgs(request));
    },
  };
}
