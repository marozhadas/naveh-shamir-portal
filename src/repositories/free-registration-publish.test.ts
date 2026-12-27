import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin-client", () => ({ isSupabaseAdminConfigured: () => true, createAdminSupabaseClient: () => { throw new Error("the real database must not be used"); } }));

import { publishFreeRegistration, type FreePublishClient } from "./free-registration-publish";

type Row = Record<string, unknown>;
const NOW = new Date("2026-12-02T10:00:00.000Z");

/** A tiny in-memory table: filtered update that returns the rows it changed. */
function client(rows: Row[], failWith?: string): FreePublishClient {
  return {
    from: () => {
      const filters: Array<[string, unknown]> = [];
      let payload: Row = {};
      const q = {
        update(row: Row) {
          payload = row;
          return q;
        },
        eq(column: string, value: unknown) {
          filters.push([column, value]);
          return q;
        },
        async select() {
          if (failWith) return { data: null, error: { message: failWith } };
          const hit = rows.filter((row) => filters.every(([k, v]) => row[k] === v));
          for (const row of hit) Object.assign(row, payload);
          return { data: hit.map((row) => ({ id: row.id })), error: null };
        },
      };
      return q;
    },
  } as unknown as FreePublishClient;
}

const pendingFree = (over: Row = {}): Row => ({ id: "r1", status: "pending", plan_tier: "free", active_plan_id: "basic", rejection_reason: "old", ...over });

describe("publishFreeRegistration", () => {
  it("publishes a pending free registration and nothing else about it", async () => {
    const rows = [pendingFree()];
    expect(await publishFreeRegistration("r1", { admin: client(rows), now: () => NOW })).toBe(true);
    expect(rows[0]).toMatchObject({ status: "approved", reviewed_at: NOW.toISOString(), rejection_reason: null, active_plan_id: "basic", plan_tier: "free" });
  });

  it("never publishes a paid-plan registration (those start through the trial path)", async () => {
    for (const plan of ["plus", "premium"]) {
      const rows = [pendingFree({ plan_tier: plan })];
      expect(await publishFreeRegistration("r1", { admin: client(rows) })).toBe(false);
      expect(rows[0].status).toBe("pending");
    }
  });

  it("never re-publishes a business an admin rejected or already published, and never touches another row", async () => {
    for (const status of ["rejected", "approved"]) {
      const rows = [pendingFree({ status })];
      expect(await publishFreeRegistration("r1", { admin: client(rows) })).toBe(false);
      expect(rows[0].status).toBe(status);
    }
    const rows = [pendingFree({ id: "other" })];
    expect(await publishFreeRegistration("r1", { admin: client(rows) })).toBe(false);
    expect(rows[0].status).toBe("pending");
  });

  it("a database error leaves the business pending and reports false", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const rows = [pendingFree()];
    expect(await publishFreeRegistration("r1", { admin: client(rows, "boom") })).toBe(false);
    expect(rows[0].status).toBe("pending");
    spy.mockRestore();
  });
});
