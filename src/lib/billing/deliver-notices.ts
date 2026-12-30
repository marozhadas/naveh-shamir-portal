import { renderBillingNotice } from "@/domain/billing/notices";
import { renderBrandedEmailHtml } from "@/lib/email/branded-email-html";
import type { NoticeStore } from "./customer-store";

/**
 * Delivers the customer's billing notices from the outbox. Never throws, takes each notice once per run, and never claims a notice was
 * sent unless the email provider said so: with no provider connected the notice stays pending ("skipped") and the admin screen shows it
 * as waiting.
 *
 * Delivery is AT LEAST ONCE, not exactly once: if the process dies (or the provider does not answer) after the provider may have accepted a
 * message, the row is marked UNCERTAIN and handed out again after its lease. The provider's idempotency key absorbs that repeat only within
 * Resend's 24 hours and only for an unchanged message (see resend-transport.ts). The database therefore never hands out an uncertain notice
 * again once 23 hours have passed since its first hand-out: it becomes status 'uncertain' and waits for a person (resolve_notice) - a repeat
 * after the window could send a second copy, and silence would lose the notice.
 *
 * It only reads the outbox and sends emails: it charges nothing and changes no subscription.
 */

/** stopRun: every other notice would fail the same way (key, domain, permission, rate limit): stop, and put the rest of the batch back untouched. */
export type NoticeSendResult = { status: "sent" | "failed" | "uncertain" | "skipped"; error?: string; stopRun?: boolean };
/** idempotencyKey: one per notice. It lets the provider drop a repeat of the same message within ITS 24-hour window - it is not a guarantee against duplicates beyond that. */
export type NoticeSender = (message: { to: string; subject: string; text: string; html?: string; idempotencyKey: string }) => Promise<NoticeSendResult>;

export type NoticeReport = { queued: number; claimed: number; sent: number; failed: number; uncertain: number; skipped: number; errored: boolean; stoppedBecause?: string };

export const noticeIdempotencyKey = (noticeId: string, requestEpoch: number): string => (requestEpoch > 0 ? `billing-notice/${noticeId}/r${requestEpoch}` : `billing-notice/${noticeId}`);

/** Notices addressed to the PORTAL OWNER (the admin), not to the business owner. */
const TO_PORTAL_OWNER = new Set(["owner_trial_followup"]);

export async function deliverPendingNotices(deps: {
  store: NoticeStore;
  send: NoticeSender;
  resolveEmail: (ownerId: string) => Promise<string | null>;
  siteOrigin: string;
  limit?: number;
  /** Where the portal owner's own notices go (PORTAL_OWNER_NOTIFICATION_EMAIL). Missing = those notices wait ("skipped"), they are never sent to the customer instead. */
  portalOwnerEmail?: string | null;
}): Promise<NoticeReport> {
  const report: NoticeReport = { queued: 0, claimed: 0, sent: 0, failed: 0, uncertain: 0, skipped: 0, errored: false };
  try {
    report.queued = await deps.store.enqueueDueNotices();
    const notices = await deps.store.claimPendingNotices(deps.limit ?? 20);
    report.claimed = notices.length;
    for (const [position, notice] of notices.entries()) {
      let result: NoticeSendResult;
      try {
        const toPortalOwner = TO_PORTAL_OWNER.has(notice.kind);
        const to = toPortalOwner ? (deps.portalOwnerEmail ?? null) : await deps.resolveEmail(notice.ownerId);
        if (!to && toPortalOwner) {
          result = { status: "skipped", error: "No portal owner address is configured (PORTAL_OWNER_NOTIFICATION_EMAIL)." };
        } else if (!to) {
          result = { status: "failed", error: "The owner has no email address." };
        } else {
          const rendered = renderBillingNotice({ kind: notice.kind, businessName: notice.businessName, payload: notice.payload, siteOrigin: deps.siteOrigin });
          // a person who knowingly accepted a second copy raised the epoch: that is a NEW key (the old one may still be remembered by the provider)
          result = await deps.send({ to, subject: rendered.subject, text: rendered.text, html: renderBrandedEmailHtml({ subject: rendered.subject, text: rendered.text, siteOrigin: deps.siteOrigin }), idempotencyKey: noticeIdempotencyKey(notice.id, notice.requestEpoch) });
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
      if (result.stopRun) {
        // a problem that every remaining notice would share: release them untouched (no attempt counted) instead of failing each one
        report.stoppedBecause = result.error ?? "stopped";
        for (const rest of notices.slice(position + 1)) {
          try {
            await deps.store.finishNotice(rest.id, "skipped", "Not tried: the run was stopped by an earlier problem.");
            report.skipped += 1;
          } catch {
            report.errored = true;
          }
        }
        break;
      }
    }
  } catch {
    report.errored = true;
  }
  return report;
}
