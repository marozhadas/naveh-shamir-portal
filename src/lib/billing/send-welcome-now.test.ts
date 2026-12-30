import { describe, expect, it, vi } from "vitest";
import { sendTrialWelcomeNow } from "./send-welcome-now";
import type { NoticeReport } from "./deliver-notices";

const report = (over: Partial<NoticeReport> = {}): NoticeReport => ({ queued: 0, claimed: 1, sent: 1, failed: 0, uncertain: 0, skipped: 0, errored: false, ...over });

describe("sendTrialWelcomeNow", () => {
  it("runs the lifecycle job first and then delivers", async () => {
    const order: string[] = [];
    const result = await sendTrialWelcomeNow({
      runLifecycle: async () => (order.push("lifecycle"), { error: null }),
      deliver: async () => (order.push("deliver"), report()),
      log: vi.fn(),
    });
    expect(order).toEqual(["lifecycle", "deliver"]);
    expect(result.delivered).toBe(true);
  });

  it("does not deliver when the lifecycle job fails, and does not throw", async () => {
    const deliver = vi.fn();
    const log = vi.fn();
    const result = await sendTrialWelcomeNow({ runLifecycle: async () => ({ error: { message: "boom" } }), deliver, log });
    expect(deliver).not.toHaveBeenCalled();
    expect(result.delivered).toBe(false);
    expect(log).toHaveBeenCalled();
  });

  it("never throws when delivery throws", async () => {
    const log = vi.fn();
    const result = await sendTrialWelcomeNow({
      runLifecycle: async () => ({ error: null }),
      deliver: async () => {
        throw new Error("network");
      },
      log,
    });
    expect(result.delivered).toBe(false);
    expect(log).toHaveBeenCalled();
  });

  it("reports not delivered when nothing was sent (switch off or pilot-gated)", async () => {
    const result = await sendTrialWelcomeNow({
      runLifecycle: async () => ({ error: null }),
      deliver: async () => report({ sent: 0, skipped: 1 }),
      log: vi.fn(),
    });
    expect(result.delivered).toBe(false);
  });
});
