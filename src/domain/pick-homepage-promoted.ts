import type { BusinessListingAccess } from "@/types/business-listing-access";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Days since the epoch on the Israel calendar (Asia/Jerusalem), so the order changes once a day at local midnight. */
export function israelDayNumber(now: Date): number {
  const [year, month, day] = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem", year: "numeric", month: "2-digit", day: "2-digit" })
    .format(now)
    .split("-")
    .map(Number);
  return Math.floor(Date.UTC(year, month - 1, day) / DAY_MS);
}

/**
 * Pure: which businesses the homepage shows in its business section. Since 2026-12-02 there is no
 * manual "featured" pick — every PAYING Premium business (access.isPromoted) qualifies automatically,
 * and a Premium in its free trial never does. When there are more than `limit`, the list rotates by
 * one place every day (Israel date), so every paying Premium gets its turn on the homepage.
 *
 * `items` must arrive in a stable order (the caller sorts by id), otherwise the daily rotation is not
 * predictable.
 */
export function pickHomepagePromoted<T extends { businessId: string }>(
  items: T[],
  accessByBusinessId: Record<string, BusinessListingAccess>,
  now: Date,
  limit: number,
): T[] {
  const promoted = items.filter((item) => accessByBusinessId[item.businessId]?.isPromoted === true);
  if (promoted.length <= limit) return promoted;
  const offset = israelDayNumber(now) % promoted.length;
  const rotated = [...promoted.slice(offset), ...promoted.slice(0, offset)];
  return rotated.slice(0, limit);
}
