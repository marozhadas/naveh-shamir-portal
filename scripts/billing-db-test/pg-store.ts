import type { Pool } from "pg";
import type { BillingStore } from "@/lib/billing/billing-store";
import { FUNCTIONS, SETTINGS_OFF, abandonArgs, applyOutcomeArgs, attentionEventArgs, claimArgs, mapCandidate, mapAttemptDetail, mapClaimResult, mapOpenAttempt, mapSentAttempt, mapSettings, providerAnswerArgs, reconciliationArgs } from "@/lib/billing/billing-rows";

/** The BillingStore over a direct connection to the LOCAL test database: the same SQL functions, the same argument names as production. */
export function createPgBillingStore(pool: Pool): BillingStore {
  type Row = Record<string, unknown>;
  const call = async (fn: string, args: Record<string, unknown> = {}): Promise<Row[]> => {
    const keys = Object.keys(args);
    const values = keys.map((key) => {
      const value = args[key];
      return value !== null && typeof value === "object" && !(value instanceof Date) ? JSON.stringify(value) : value;
    });
    const sql = `select * from public.${fn}(${keys.map((key, index) => `${key} => $${index + 1}`).join(", ")})`;
    return (await pool.query(sql, values)).rows as Row[];
  };

  return {
    async getSettings() {
      const row = (await pool.query("select * from public.billing_settings limit 1")).rows[0];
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
      return Number((await call(FUNCTIONS.sweepStaleClaims, { p_lease: `${leaseMinutes} minutes` }))[0].sweep_stale_claims);
    },
    async escalateUncertainAttempts() {
      return Number((await call(FUNCTIONS.escalateUncertainAttempts))[0].escalate_uncertain_attempts);
    },
    async listOpenAttempts() {
      return (await call(FUNCTIONS.listOpenAttempts)).map(mapOpenAttempt);
    },
    async getAttempt(attemptId) {
      const row = (await call(FUNCTIONS.getAttempt, { p_attempt_id: attemptId }))[0];
      const detail = row ? (row.get_charge_attempt as Row | null) : null;
      return detail ? mapAttemptDetail(detail) : null;
    },
    async recordReconciliation(record) {
      await call(FUNCTIONS.recordReconciliation, reconciliationArgs(record));
    },
    async abandonAttempt(request) {
      await call(FUNCTIONS.abandonAttempt, abandonArgs(request));
    },
  };
}

/** A store that behaves like `inner` except where a method is overridden - used to simulate a crash at an exact moment. */
export function withOverrides(inner: BillingStore, overrides: Partial<BillingStore>): BillingStore {
  return { ...inner, ...overrides };
}
