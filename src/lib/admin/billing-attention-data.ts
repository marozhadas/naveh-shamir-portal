import "server-only";
import { createAdminSupabaseClient } from "@/lib/supabase/admin-client";
import { createSupabaseBillingStore } from "@/lib/billing/supabase-billing-store";
import type { BillingSettings } from "@/lib/billing/billing-store";
import { isRunnerEnabled } from "@/lib/billing/billing-endpoint";
import { buildAttemptRows, type AttemptRow } from "./billing-attention-view";

export type AttentionEventRow = { id: string; eventType: string; message: string; registrationId: string | null; businessName: string; receivedAt: string };

/** A customer notice that stopped and needs a person: its delivery is uncertain, or it failed five times. */
export type NoticeNeedingPerson = { id: string; kind: string; status: "uncertain" | "failed"; businessName: string; firstRequestAt: string | null; lastError: string | null };

export type NoticeSummary = {
  pending: number;
  sending: number;
  failed: number;
  uncertain: number;
  sent: number;
  needsPerson: NoticeNeedingPerson[];
  /** When the oldest notice still waiting was queued: a notice that waits is a customer who has not been told. */
  oldestWaitingAt: string | null;
  /** The last provider answer of a waiting notice, in words ("skipped" = no email provider is connected, nothing was sent). */
  lastResult: string | null;
};

export type BillingAttentionView = {
  settings: BillingSettings | null;
  runnerEndpointEnabled: boolean;
  attempts: AttemptRow[];
  events: AttentionEventRow[];
  notices: NoticeSummary | null;
  error: string | null;
};

type LooseSelect = { select: (columns: string) => { order: (column: string, options: { ascending: boolean }) => { limit: (count: number) => PromiseLike<{ data: unknown; error: unknown }> } } };

async function loadNoticeSummary(client: unknown): Promise<NoticeSummary | null> {
  try {
    const { data, error } = await (client as { from: (table: string) => LooseSelect }).from("billing_notices").select("id, kind, status, created_at, last_result, last_error, first_request_at, business_registration_id").order("created_at", { ascending: true }).limit(1000);
    if (error || !Array.isArray(data)) return null;
    const rows = data as Array<{ id: string; kind: string; status: string; created_at: string; last_result: string | null; last_error: string | null; first_request_at: string | null; business_registration_id: string }>;
    const summary: NoticeSummary = { pending: 0, sending: 0, failed: 0, uncertain: 0, sent: 0, needsPerson: [], oldestWaitingAt: null, lastResult: null };
    const names = new Map<string, string>();
    const waitingIds = [...new Set(rows.filter((row) => row.status === "uncertain" || row.status === "failed").map((row) => row.business_registration_id))];
    if (waitingIds.length > 0) {
      const { data: registrations } = await (client as { from: (table: string) => { select: (columns: string) => { in: (column: string, values: string[]) => PromiseLike<{ data: unknown }> } } }).from("business_registrations").select("id, business_name").in("id", waitingIds);
      for (const row of (registrations as Array<{ id: string; business_name: string }> | null) ?? []) names.set(row.id, row.business_name);
    }
    for (const row of rows) {
      if (row.status === "pending") summary.pending += 1;
      else if (row.status === "sending") summary.sending += 1;
      else if (row.status === "failed") summary.failed += 1;
      else if (row.status === "uncertain") summary.uncertain += 1;
      else if (row.status === "sent") summary.sent += 1;
      if (row.status === "uncertain" || row.status === "failed") {
        summary.needsPerson.push({ id: row.id, kind: row.kind, status: row.status, businessName: names.get(row.business_registration_id) ?? "—", firstRequestAt: row.first_request_at, lastError: row.last_error });
      }
      if ((row.status === "pending" || row.status === "failed" || row.status === "uncertain") && !summary.oldestWaitingAt) summary.oldestWaitingAt = row.created_at;
      if (row.status === "pending" && row.last_result) summary.lastResult = row.last_result;
    }
    return summary;
  } catch {
    return null;
  }
}

/** Reads (never writes) what the admin screen shows: the open attempts, the attention items, and whether the two switches are on. */
export async function loadBillingAttentionView(now = new Date()): Promise<BillingAttentionView> {
  const runnerEndpointEnabled = isRunnerEnabled({ BILLING_RUNNER_ENABLED: process.env.BILLING_RUNNER_ENABLED, BILLING_RUNNER_SECRET: process.env.BILLING_RUNNER_SECRET });
  try {
    const store = createSupabaseBillingStore();
    const [settings, open] = await Promise.all([store.getSettings(), store.listOpenAttempts()]);
    const admin = createAdminSupabaseClient();
    const { data: events } = await admin
      .from("billing_events")
      .select("id, event_type, error, business_registration_id, received_at")
      .eq("provider", "sumit")
      .eq("status", "failed")
      .order("received_at", { ascending: false })
      .limit(50);
    const ids = [...new Set([...open.map((attempt) => attempt.registrationId), ...(events ?? []).map((event) => event.business_registration_id).filter((id): id is string => Boolean(id))])];
    const names = new Map<string, string>();
    if (ids.length > 0) {
      const { data: rows } = await admin.from("business_registrations").select("id, business_name").in("id", ids);
      for (const row of rows ?? []) names.set(row.id, row.business_name);
    }
    return {
      settings,
      runnerEndpointEnabled,
      attempts: buildAttemptRows(open, names, now),
      events: (events ?? []).map((event) => ({
        id: event.id,
        eventType: event.event_type,
        message: event.error ?? event.event_type,
        registrationId: event.business_registration_id,
        businessName: (event.business_registration_id && names.get(event.business_registration_id)) || "—",
        receivedAt: event.received_at,
      })),
      notices: await loadNoticeSummary(admin),
      error: null,
    };
  } catch {
    // The billing migrations are not applied yet (or the database could not be read): the screen says so instead of failing.
    return { settings: null, runnerEndpointEnabled, attempts: [], events: [], notices: null, error: "מנגנון החיוב האוטומטי עדיין לא הוגדר במסד הנתונים." };
  }
}
