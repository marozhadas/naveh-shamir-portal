import "server-only";
import { createAdminSupabaseClient } from "@/lib/supabase/admin-client";
import type { CustomerBillingStore, NoticeStore } from "./customer-store";
import { CUSTOMER_FUNCTIONS, cancelArgs, mapCancelResult, mapConfirmationResult, mapPendingNotice, mapResumeContext, replaceCardArgs } from "./customer-rows";

/**
 * The production CustomerBillingStore and NoticeStore: the SQL functions of 20261028000000_billing_customer_flows.sql through the
 * service-role client. Thin on purpose - the rules are in the database and in domain/billing. The generated client types do not know
 * these functions until the migration is applied, hence the narrow structural type.
 */

type Row = Record<string, unknown>;
type Result = { data: unknown; error: { message: string } | null };
export type CustomerRpcClient = { rpc: (fn: string, args?: Record<string, unknown>) => PromiseLike<Result> };

const rows = (data: unknown): Row[] => (Array.isArray(data) ? (data as Row[]) : data && typeof data === "object" ? [data as Row] : []);

export function createSupabaseCustomerStore(client: CustomerRpcClient = createAdminSupabaseClient() as unknown as CustomerRpcClient): CustomerBillingStore & NoticeStore {
  const call = async (fn: string, args: Record<string, unknown> = {}): Promise<Row[]> => {
    const { data, error } = await client.rpc(fn, args);
    if (error) throw new Error(`${fn}: ${error.message}`);
    return rows(data);
  };
  const scalar = async (fn: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    const { data, error } = await client.rpc(fn, args);
    if (error) throw new Error(`${fn}: ${error.message}`);
    return data;
  };

  return {
    async getResumeContext(registrationId, ownerId) {
      const row = (await call(CUSTOMER_FUNCTIONS.resumeContext, { p_registration_id: registrationId, p_owner_id: ownerId }))[0];
      return row ? mapResumeContext(row) : null;
    },
    async replaceCard(request) {
      return new Date(String(await scalar(CUSTOMER_FUNCTIONS.replaceCard, replaceCardArgs(request))));
    },
    async recordConfirmation(registrationId, ownerId, amountAgorot) {
      return mapConfirmationResult((await call(CUSTOMER_FUNCTIONS.recordConfirmation, { p_registration_id: registrationId, p_owner_id: ownerId, p_amount_agorot: amountAgorot }))[0]);
    },
    async cancelSubscription(request) {
      return mapCancelResult((await call(CUSTOMER_FUNCTIONS.cancel, cancelArgs(request)))[0]);
    },
    async enqueueDueNotices() {
      return Number((await scalar(CUSTOMER_FUNCTIONS.enqueueDueNotices)) ?? 0);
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
