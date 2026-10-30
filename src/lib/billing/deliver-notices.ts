import { renderBillingNotice } from "@/domain/billing/notices";
import type { NoticeStore } from "./customer-store";

/**
 * Delivers the customer's billing notices from the outbox. Never throws, takes each notice once per run, and never claims a notice was
 * sent unless the email provider said so: with no provider connected the notice stays pending ("skipped") and the admin screen shows it
 * as waiting.
 *
 * Delivery is AT LEAST ONCE, not exactly once: if the process dies after the provider accepted a message and before the outbox row is
 * marked sent, the row is handed out again after its 15-minute lease. The provider's idempotency key absorbs that repeat only within
 * Resend's 24 hours and only for an unchanged message (see resend-transport.ts); beyond that a repeat would send a second copy.
 *
 * It only reads the outbox and sends emails: it charges nothing and changes no subscription.
 */

export type NoticeSendResult = { status: "sent" | "failed" | "skipped"; error?: string };
/** idempotencyKey: one per notice. It lets the provider drop a repeat of the same message within ITS 24-hour window - it is not a guarantee against duplicates beyond that. */
export type NoticeSender = (message: { to: string; subject: string; text: string; idempotencyKey: string }) => Promise<NoticeSendResult>;

export type NoticeReport = { queued: number; claimed: number; sent: number; failed: number; skipped: number; errored: boolean };

export async function deliverPendingNotices(deps: { store: NoticeStore; send: NoticeSender; resolveEmail: (ownerId: string) => Promise<string | null>; siteOrigin: string; limit?: number }): Promise<NoticeReport> {
  const report: NoticeReport = { queued: 0, claimed: 0, sent: 0, failed: 0, skipped: 0, errored: false };
  try {
    report.queued = await deps.store.enqueueDueNotices();
    const notices = await deps.store.claimPendingNotices(deps.limit ?? 20);
    report.claimed = notices.length;
    for (const notice of notices) {
      let result: NoticeSendResult;
      try {
        const to = await deps.resolveEmail(notice.ownerId);
        if (!to) {
          result = { status: "failed", error: "The owner has no email address." };
        } else {
          const rendered = renderBillingNotice({ kind: notice.kind, businessName: notice.businessName, payload: notice.payload, siteOrigin: deps.siteOrigin });
          result = await deps.send({ to, subject: rendered.subject, text: rendered.text, idempotencyKey: `billing-notice/${notice.id}` });
        }
      } catch (error) {
        result = { status: "failed", error: error instanceof Error ? error.message : "unknown error" };
      }
      try {
        await deps.store.finishNotice(notice.id, result.status, result.error ?? null);
      } catch {
        report.errored = true;
      }
      report[result.status] += 1;
    }
  } catch {
    report.errored = true;
  }
  return report;
}
