import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/supabase/admin-client", () => ({ isSupabaseAdminConfigured: () => true, createAdminSupabaseClient: () => { throw new Error("the real database must not be used"); } }));

import { deletePurgedBusinessMedia, type PurgedMediaClient } from "./purged-media-cleanup";

const REG = "66666666-6666-6666-6666-666666666666";
const OTHER = "77777777-7777-7777-7777-777777777777";
const PURGED_AT = "2027-01-15T10:00:00.000Z";
const BEFORE = "2026-12-02T10:00:00.000Z";
const AFTER = "2027-01-20T10:00:00.000Z";
const NOW = new Date("2027-01-16T00:00:00.000Z");
const url = (path: string) => `https://x.supabase.co/storage/v1/object/public/business-media/${path}`;

const state = {
  lifecycle: [] as Array<Record<string, unknown>>,
  businesses: {} as Record<string, Record<string, unknown>>,
  files: new Map<string, string | null>(), // path -> created_at
  fail: { lifecycle: false, read: false, list: false, remove: false },
  removed: [] as string[],
};

const client: PurgedMediaClient = {
  from: (table: string) => {
    const filters: Array<[string, unknown]> = [];
    let patch: Record<string, unknown> | null = null;
    const q = {
      select: () => q,
      not: () => q,
      is: () => q,
      eq(column: string, value: unknown) {
        filters.push([column, value]);
        return q;
      },
      update(values: Record<string, unknown>) {
        patch = values;
        return q;
      },
      async limit() {
        if (state.fail.lifecycle) return { data: null, error: { message: "relation does not exist" } };
        return { data: state.lifecycle.filter((row) => row.content_purged_at && !row.purged_media_deleted_at), error: null };
      },
      async maybeSingle() {
        if (state.fail.read) return { data: null, error: { message: "boom" } };
        return { data: state.businesses[String(filters[0][1])] ?? null, error: null };
      },
      then(resolve: (v: unknown) => unknown) {
        if (table === "trial_lifecycle" && patch) for (const row of state.lifecycle) if (row.business_registration_id === filters[0][1]) Object.assign(row, patch);
        return Promise.resolve({ error: null }).then(resolve);
      },
    };
    return q;
  },
  storage: {
    from: () => ({
      async list(folder: string) {
        if (state.fail.list) return { data: null, error: { message: "boom" } };
        const seen = new Map<string, { name: string; id: string | null; created_at: string | null }>();
        for (const [path, createdAt] of state.files) {
          if (!path.startsWith(`${folder}/`)) continue;
          const [name, ...rest] = path.slice(folder.length + 1).split("/");
          seen.set(name, rest.length ? { name, id: null, created_at: null } : { name, id: path, created_at: createdAt });
        }
        return { data: [...seen.values()], error: null };
      },
      async remove(paths: string[]) {
        if (state.fail.remove) return { data: null, error: { message: "boom" } };
        state.removed.push(...paths);
        for (const path of paths) state.files.delete(path);
        return { data: null, error: null };
      },
    }),
  },
};

const run = () => deletePurgedBusinessMedia({ client, now: () => NOW });
const cover = `registrations/${REG}/cover/c.webp`;
const gallery = `registrations/${REG}/gallery/g1.webp`;
const testimonial = `registrations/${REG}/testimonial/t1.jpg`;
const orphan = `registrations/${REG}/gallery/removed-long-ago.png`;

beforeEach(() => {
  state.lifecycle = [{ business_registration_id: REG, content_purged_at: PURGED_AT, purged_media_deleted_at: null }];
  state.businesses = { [REG]: { cover_image: { url: url(cover), alt: "" }, gallery: null, testimonials: null, services: null, promotion: null, description: "קצר" } };
  state.files = new Map([
    [cover, BEFORE],
    [gallery, BEFORE],
    [testimonial, BEFORE],
    [orphan, BEFORE],
    [`registrations/${OTHER}/gallery/other.webp`, BEFORE],
  ]);
  state.fail = { lifecycle: false, read: false, list: false, remove: false };
  state.removed = [];
});

describe("deletePurgedBusinessMedia (fake storage only)", () => {
  it("deletes everything the business uploaded - also images it removed long ago - but keeps the card's cover image and never touches another business", async () => {
    expect(await run()).toEqual({ businesses: 1, filesDeleted: 3, kept: 1, failed: 0 });
    expect(state.removed.sort()).toEqual([gallery, orphan, testimonial].sort());
    expect([...state.files.keys()].sort()).toEqual([cover, `registrations/${OTHER}/gallery/other.webp`].sort());
    expect(state.lifecycle[0].purged_media_deleted_at).toBe(NOW.toISOString());
  });

  it("runs once per business: a second run does nothing", async () => {
    await run();
    expect(await run()).toEqual({ businesses: 0, filesDeleted: 0, kept: 0, failed: 0 });
  });

  it("keeps files uploaded after the purge, files the row mentions again, and files whose creation time is unknown", async () => {
    const fresh = `registrations/${REG}/gallery/new.webp`;
    const unknown = `registrations/${REG}/gallery/unknown.webp`;
    state.files.set(fresh, AFTER);
    state.files.set(unknown, null);
    state.businesses[REG].gallery = [{ url: url(gallery), alt: "", order: 0 }];
    await run();
    expect(state.files.has(fresh)).toBe(true);
    expect(state.files.has(unknown)).toBe(true);
    expect(state.files.has(gallery)).toBe(true);
    expect(state.files.has(testimonial)).toBe(false);
  });

  it("does nothing for a business that was not purged", async () => {
    state.lifecycle[0].content_purged_at = null;
    expect(await run()).toEqual({ businesses: 0, filesDeleted: 0, kept: 0, failed: 0 });
    expect(state.removed).toEqual([]);
  });

  it("when anything cannot be read, deletes nothing and leaves the business for the next run", async () => {
    for (const failure of ["read", "list", "remove"] as const) {
      state.fail = { lifecycle: false, read: false, list: false, remove: false, [failure]: true };
      expect(await run(), failure).toMatchObject({ businesses: 0, filesDeleted: 0, failed: 1 });
      expect(state.removed, failure).toEqual([]);
      expect(state.lifecycle[0].purged_media_deleted_at, failure).toBeNull();
    }
    state.fail = { lifecycle: true, read: false, list: false, remove: false };
    expect(await run()).toEqual({ businesses: 0, filesDeleted: 0, kept: 0, failed: 0 });
  });

  it("never builds a path from something that is not a uuid", async () => {
    for (const bad of ["", "..", "abc", `${REG}/..`]) {
      state.lifecycle = [{ business_registration_id: bad, content_purged_at: PURGED_AT, purged_media_deleted_at: null }];
      expect(await run(), JSON.stringify(bad)).toMatchObject({ failed: 1, filesDeleted: 0 });
    }
    expect(state.removed).toEqual([]);
  });
});
