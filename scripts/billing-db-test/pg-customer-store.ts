import type { Pool } from "pg";
import type { CustomerBillingStore, NoticeStore } from "@/lib/billing/customer-store";
import { CUSTOMER_FUNCTIONS, cancelArgs, mapCancelResult, mapConfirmationResult, mapPendingNotice, mapResumeContext, replaceCardArgs } from "@/lib/billing/customer-rows";

/** The customer store over a direct connection to the LOCAL test database: the same SQL functions, the same argument names as production. */
export function createPgCustomerStore(pool: Pool): CustomerBillingStore & NoticeStore {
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
    async getResumeContext(registrationId, ownerId) {
      const row = (await call(CUSTOMER_FUNCTIONS.resumeContext, { p_registration_id: registrationId, p_owner_id: ownerId }))[0];
      return row ? mapResumeContext(row) : null;
    },
    async replaceCard(request) {
      const row = (await call(CUSTOMER_FUNCTIONS.replaceCard, replaceCardArgs(request)))[0];
      return new Date(row[CUSTOMER_FUNCTIONS.replaceCard] as Date);
    },
    async recordConfirmation(registrationId, ownerId, amountAgorot) {
      return mapConfirmationResult((await call(CUSTOMER_FUNCTIONS.recordConfirmation, { p_registration_id: registrationId, p_owner_id: ownerId, p_amount_agorot: amountAgorot }))[0]);
    },
    async cancelSubscription(request) {
      return mapCancelResult((await call(CUSTOMER_FUNCTIONS.cancel, cancelArgs(request)))[0]);
    },
    async enqueueDueNotices() {
      return Number((await call(CUSTOMER_FUNCTIONS.enqueueDueNotices))[0][CUSTOMER_FUNCTIONS.enqueueDueNotices]);
    },
    async claimPendingNotices(limit) {
      return (await call(CUSTOMER_FUNCTIONS.claimPendingNotices, { p_limit: limit })).map(mapPendingNotice);
    },
    async finishNotice(id, result, error) {
      await call(CUSTOMER_FUNCTIONS.finishNotice, { p_id: id, p_result: result, p_error: error });
    },
    async resolveNotice(request) {
      await call(CUSTOMER_FUNCTIONS.resolveNotice, { p_id: request.id, p_action: request.action, p_resolved_by: request.resolvedBy, p_note: request.note });
    },
  };
}
