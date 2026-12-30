import "server-only";
import { createAdminSupabaseClient, isSupabaseAdminConfigured } from "@/lib/supabase/admin-client";

/**
 * Deletes the image files of a business whose hidden content was purged (day 44 of the no-card trial, business model of 2026-12-02).
 * run_trial_lifecycle() removes the content from the business row; files live in storage, which SQL cannot delete, so this does that part.
 *
 * THIS IS IRREVERSIBLE, so a file is deleted only when ALL of these hold:
 *   1) the business has a trial_lifecycle row with content_purged_at set and purged_media_deleted_at still empty;
 *   2) the file is inside THAT business's own folder, registrations/<its uuid>/ (an id that is not a uuid is never turned into a path);
 *   3) the file was created BEFORE the content was purged (anything uploaded afterwards belongs to a new page);
 *   4) the business row, read now, no longer mentions it anywhere (the card listing keeps its cover image).
 * If the row cannot be read, or a listing fails, nothing is deleted for that business and it is tried again on the next run.
 * A business is marked done only when every deletion it needed succeeded. Counts only are returned: never ids, paths or URLs.
 */

const BUCKET = "business-media";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE = 1000;
/** Every column of the row that can point at an image: whatever one of them still mentions is kept. */
const REFERENCE_COLUMNS = "cover_image, gallery, testimonials, services, promotion, description, owner_photo";

type Row = Record<string, unknown>;
type Failure = { message: string } | null;
type StorageEntry = { name: string; id: string | null; created_at: string | null };

export type PurgedMediaClient = {
  from: (table: string) => any; // eslint-disable-line @typescript-eslint/no-explicit-any
  storage: {
    from: (bucket: string) => {
      list: (path: string, options: { limit: number; offset: number }) => PromiseLike<{ data: StorageEntry[] | null; error: Failure }>;
      remove: (paths: string[]) => PromiseLike<{ data: unknown; error: Failure }>;
    };
  };
};

export type PurgedMediaReport = { businesses: number; filesDeleted: number; kept: number; failed: number };

async function listFolder(client: PurgedMediaClient, folder: string): Promise<StorageEntry[] | null> {
  const entries: StorageEntry[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await client.storage.from(BUCKET).list(folder, { limit: PAGE, offset });
    if (error || !data) return null;
    entries.push(...data);
    if (data.length < PAGE) return entries;
  }
}

/** Every file of one business: the files directly in its folder and one level down (cover/, gallery/, testimonial/). Null when a listing failed. */
async function listBusinessFiles(client: PurgedMediaClient, registrationId: string): Promise<Array<{ path: string; createdAt: string | null }> | null> {
  const root = `registrations/${registrationId}`;
  const top = await listFolder(client, root);
  if (!top) return null;
  const files: Array<{ path: string; createdAt: string | null }> = [];
  for (const entry of top) {
    if (entry.id !== null) {
      files.push({ path: `${root}/${entry.name}`, createdAt: entry.created_at });
      continue;
    }
    const inside = await listFolder(client, `${root}/${entry.name}`);
    if (!inside) return null;
    for (const file of inside) if (file.id !== null) files.push({ path: `${root}/${entry.name}/${file.name}`, createdAt: file.created_at });
  }
  return files;
}

export async function deletePurgedBusinessMedia(deps: { client?: PurgedMediaClient; now?: () => Date; limit?: number } = {}): Promise<PurgedMediaReport> {
  const report: PurgedMediaReport = { businesses: 0, filesDeleted: 0, kept: 0, failed: 0 };
  if (!deps.client && !isSupabaseAdminConfigured()) return report;
  const client = deps.client ?? (createAdminSupabaseClient() as unknown as PurgedMediaClient);

  const { data: pending, error } = await client
    .from("trial_lifecycle")
    .select("business_registration_id, content_purged_at")
    .not("content_purged_at", "is", null)
    .is("purged_media_deleted_at", null)
    .limit(deps.limit ?? 20);
  if (error || !Array.isArray(pending)) return report; // for example: the pending migration is not applied

  for (const lifecycle of pending as Row[]) {
    const registrationId = String(lifecycle.business_registration_id);
    const purgedAt = Date.parse(String(lifecycle.content_purged_at));
    if (!UUID_PATTERN.test(registrationId) || Number.isNaN(purgedAt)) {
      report.failed += 1;
      continue;
    }
    try {
      const { data: business, error: readError } = await client.from("business_registrations").select(REFERENCE_COLUMNS).eq("id", registrationId).maybeSingle();
      if (readError || !business) {
        report.failed += 1;
        continue;
      }
      const stillMentioned = JSON.stringify(business);
      const files = await listBusinessFiles(client, registrationId);
      if (!files) {
        report.failed += 1;
        continue;
      }
      const doomed: string[] = [];
      for (const file of files) {
        const created = file.createdAt ? Date.parse(file.createdAt) : NaN;
        const fileName = file.path.slice(file.path.lastIndexOf("/") + 1);
        // an unknown creation time is treated as "keep": never delete on a guess
        if (Number.isNaN(created) || created >= purgedAt || stillMentioned.includes(fileName)) report.kept += 1;
        else doomed.push(file.path);
      }
      if (doomed.length > 0) {
        const { error: removeError } = await client.storage.from(BUCKET).remove(doomed);
        if (removeError) {
          report.failed += 1;
          continue;
        }
      }
      const { error: markError } = await client
        .from("trial_lifecycle")
        .update({ purged_media_deleted_at: (deps.now?.() ?? new Date()).toISOString() })
        .eq("business_registration_id", registrationId);
      report.filesDeleted += doomed.length;
      if (markError) report.failed += 1;
      else report.businesses += 1;
    } catch {
      report.failed += 1;
    }
  }
  return report;
}
