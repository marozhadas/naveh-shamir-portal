import { describe, expect, it } from "vitest";
import type { NoticeResult, NoticeStore, PendingNotice } from "./customer-store";
import { deliverPendingNotices, type NoticeSender } from "./deliver-notices";

const notice = (id: string, overrides: Partial<PendingNotice> = {}): PendingNotice => ({
  id,
  kind: "charge_failed",
  subscriptionId: "s1",
  registrationId: "r1",
  ownerId: `owner-${id}`,
  businessName: "עסק",
  payload: { amountAgorot: 3900, graceEndsAt: "2026-12-01T10:35:00.000Z" },
  attempts: 0,
  requestEpoch: 0,
  ...overrides,
});

function fakeStore(pending: PendingNotice[], opts: { queued?: number; failClaim?: boolean; failFinish?: boolean } = {}) {
  const finished: Array<{ id: string; result: NoticeResult; error: string | null }> = [];
  const store: NoticeStore = {
    async enqueueDueNotices() {
      return opts.queued ?? 0;
    },
    async claimPendingNotices(limit) {
      if (opts.failClaim) throw new Error("db down");
      return pending.slice(0, limit);
    },
    async finishNotice(id, result, error) {
      if (opts.failFinish) throw new Error("db down");
      finished.push({ id, result, error });
    },
    async resolveNotice() {
      throw new Error("the delivery never resolves a notice: only a person does");
    },
  };
  return { store, finished };
}
const deps = (store: NoticeStore, send: NoticeSender, resolveEmail: (ownerId: string) => Promise<string | null> = async (id) => `${id}@example.com`) => ({ store, send, resolveEmail, siteOrigin: "https://neveshamir.example" });

describe("deliverPendingNotices", () => {
  it("renders the notice, sends it to the owner's address and records 'sent' only when the provider says so", async () => {
    const f = fakeStore([notice("a")], { queued: 2 });
    const sent: Array<{ to: string; subject: string; text: string; idempotencyKey: string }> = [];
    const report = await deliverPendingNotices(deps(f.store, async (message) => (sent.push(message), { status: "sent" })));
    expect(report).toEqual({ queued: 2, claimed: 1, sent: 1, failed: 0, uncertain: 0, skipped: 0, errored: false });
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("owner-a@example.com");
    expect(sent[0].subject).toContain("עסק");
    expect(sent[0].text).toContain("https://neveshamir.example/business/dashboard/subscription");
    expect(sent[0].idempotencyKey).toBe("billing-notice/a");
    expect(f.finished).toEqual([{ id: "a", result: "sent", error: null }]);
  });

  it("a notice a person resent on purpose uses a NEW idempotency key (the epoch is part of it)", async () => {
    const f = fakeStore([notice("a", { requestEpoch: 2 })]);
    const keys: string[] = [];
    await deliverPendingNotices(deps(f.store, async (message) => (keys.push(message.idempotencyKey), { status: "sent" })));
    expect(keys).toEqual(["billing-notice/a/r2"]);
  });

  it("an answer that may have been accepted is recorded as 'uncertain', never as sent or as a plain failure", async () => {
    const f = fakeStore([notice("a")]);
    const report = await deliverPendingNotices(deps(f.store, async () => ({ status: "uncertain", error: "timeout" })));
    expect(report).toMatchObject({ claimed: 1, sent: 0, failed: 0, uncertain: 1 });
    expect(f.finished).toEqual([{ id: "a", result: "uncertain", error: "timeout" }]);
  });

  it("with no email provider connected nothing is recorded as sent: the notice stays pending", async () => {
    const f = fakeStore([notice("a"), notice("b")]);
    const report = await deliverPendingNotices(deps(f.store, async () => ({ status: "skipped", error: "no provider" })));
    expect(report).toMatchObject({ claimed: 2, sent: 0, skipped: 2, failed: 0 });
    expect(f.finished.map((entry) => entry.result)).toEqual(["skipped", "skipped"]);
  });

  it("a provider error or an owner without an address is a failure of that notice only; the others still go out", async () => {
    const f = fakeStore([notice("a"), notice("b"), notice("c")]);
    const report = await deliverPendingNotices(
      deps(
        f.store,
        async (message) => {
          if (message.to.startsWith("owner-a")) throw new Error("smtp down");
          return { status: "sent" };
        },
        async (ownerId) => (ownerId === "owner-b" ? null : `${ownerId}@example.com`),
      ),
    );
    expect(report).toMatchObject({ claimed: 3, sent: 1, failed: 2 });
    expect(f.finished.map((entry) => `${entry.id}:${entry.result}`)).toEqual(["a:failed", "b:failed", "c:sent"]);
    expect(f.finished[0].error).toBe("smtp down");
  });

  it("a problem every notice would share (stopRun) ends the run after ONE request, and the rest of the batch is put back untouched (skipped, no attempt)", async () => {
    const f = fakeStore([notice("a"), notice("b"), notice("c")]);
    let calls = 0;
    const report = await deliverPendingNotices(deps(f.store, async () => (calls += 1, { status: "skipped", error: "domain not verified", stopRun: true })));
    expect(calls).toBe(1);
    expect(report).toMatchObject({ claimed: 3, sent: 0, failed: 0, skipped: 3, stoppedBecause: "domain not verified" });
    expect(f.finished.map((entry) => `${entry.id}:${entry.result}`)).toEqual(["a:skipped", "b:skipped", "c:skipped"]);
  });

  it("a permanent failure of one notice does not stop the others", async () => {
    const f = fakeStore([notice("a"), notice("b")]);
    const report = await deliverPendingNotices(deps(f.store, async (message) => (message.to.startsWith("owner-a") ? { status: "failed", error: "invalid address" } : { status: "sent" })));
    expect(report).toMatchObject({ claimed: 2, sent: 1, failed: 1 });
    expect(report.stoppedBecause).toBeUndefined();
  });

  it("never throws: a database problem is reported as errored", async () => {
    expect((await deliverPendingNotices(deps(fakeStore([], { failClaim: true }).store, async () => ({ status: "sent" })))).errored).toBe(true);
    const f = fakeStore([notice("a")], { failFinish: true });
    expect((await deliverPendingNotices(deps(f.store, async () => ({ status: "sent" })))).errored).toBe(true);
  });

  it("respects the limit", async () => {
    const f = fakeStore([notice("a"), notice("b"), notice("c")]);
    const report = await deliverPendingNotices({ ...deps(f.store, async () => ({ status: "sent" })), limit: 2 });
    expect(report.claimed).toBe(2);
  });
});
