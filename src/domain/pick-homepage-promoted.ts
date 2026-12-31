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

function rotateDaily<T>(items: T[], now: Date): T[] {
  if (items.length === 0) return items;
  const offset = israelDayNumber(now) % items.length;
  return [...items.slice(offset), ...items.slice(0, offset)];
}

/**
 * Pure: which businesses the homepage shows in its business section. Every PAYING Premium business (access.isPromoted)
 * qualifies automatically and comes first; a Premium in its free trial does not. Businesses the admin ticked
 * ("featured") fill the places that are left. When a group does not fit, it rotates by one place every day (Israel date).
 *
 * `items` must arrive in a stable order (the caller sorts by id), otherwise the daily rotation is not predictable.
 */
export function pickHomepagePromoted<T extends { businessId: string; featured?: boolean }>(
  items: T[],
  accessByBusinessId: Record<string, BusinessListingAccess>,
  now: Date,
  limit: number,
): T[] {
  const paying = items.filter((item) => accessByBusinessId[item.businessId]?.isPromoted === true);
  const manual = items.filter((item) => item.featured === true && !paying.includes(item));
  const ordered = [
    ...(paying.length <= limit ? paying : rotateDaily(paying, now)),
    ...(paying.length + manual.length <= limit ? manual : rotateDaily(manual, now)),
  ];
  return ordered.slice(0, limit);
}
