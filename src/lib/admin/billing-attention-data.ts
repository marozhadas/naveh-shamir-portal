import "server-only";
import { createAdminSupabaseClient } from "@/lib/supabase/admin-client";
import { createSupabaseBillingStore } from "@/lib/billing/supabase-billing-store";
import type { BillingSettings } from "@/lib/billing/billing-store";
import { isRunnerEnabled } from "@/lib/billing/billing-endpoint";
import { buildAttemptRows, type AttemptRow } from "./billing-attention-view";

export type AttentionEventRow = { id: string; eventType: string; message: string; registrationId: string | null; businessName: string; receivedAt: string };

export type BillingAttentionView = {
  settings: BillingSettings | null;
  runnerEndpointEnabled: boolean;
  attempts: AttemptRow[];
  events: AttentionEventRow[];
  error: string | null;
};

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
      error: null,
    };
  } catch {
    // The billing migrations are not applied yet (or the database could not be read): the screen says so instead of failing.
    return { settings: null, runnerEndpointEnabled, attempts: [], events: [], error: "מנגנון החיוב האוטומטי עדיין לא הוגדר במסד הנתונים." };
  }
}
