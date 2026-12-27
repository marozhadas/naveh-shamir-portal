import { addCalendarMonths, addCalendarYears, toIsraelParts } from "./israel-time";

/**
 * The billing calendar of ONE subscription. Pure.
 *
 * Policy (owner-approved):
 *  - the schedule is anchored to the ORIGINAL billing calendar: cycle 0 is the first charge (the end of the trial = `trial_ends_at`),
 *    cycle n is due n intervals after that anchor, ALWAYS computed from the anchor - a late payment never shifts later dates;
 *  - an interval is a calendar month / year in Israel time (see israel-time.ts), not a fixed number of days;
 *  - the launch-price year starts at `trial_started_at` (so it includes the trial) and lasts one calendar year.
 */

export type BillingInterval = "monthly" | "yearly";

const STEP_MONTHS: Record<BillingInterval, number> = { monthly: 1, yearly: 12 };

function addInterval(anchor: Date, interval: BillingInterval, count: number): Date {
  return interval === "monthly" ? addCalendarMonths(anchor, count) : addCalendarYears(anchor, count);
}

/** When cycle `cycleIndex` is due. Cycle 0 is the anchor itself (the first charge). */
export function dueDateOfCycle(anchor: Date, interval: BillingInterval, cycleIndex: number): Date {
  if (!Number.isInteger(cycleIndex) || cycleIndex < 0) throw new RangeError("cycleIndex must be a non-negative integer");
  return addInterval(anchor, interval, cycleIndex);
}

/** The period a payment of cycle `cycleIndex` covers: from its due date to the next cycle's due date (end exclusive). */
export function periodOfCycle(anchor: Date, interval: BillingInterval, cycleIndex: number): { start: Date; end: Date } {
  return { start: dueDateOfCycle(anchor, interval, cycleIndex), end: dueDateOfCycle(anchor, interval, cycleIndex + 1) };
}

/** The latest cycle already due at `at` (its due date <= at), or -1 when `at` is before the first charge. */
export function cycleIndexAt(anchor: Date, interval: BillingInterval, at: Date): number {
  if (at.getTime() < anchor.getTime()) return -1;
  const a = toIsraelParts(anchor);
  const b = toIsraelParts(at);
  const months = (b.year - a.year) * 12 + (b.month - a.month);
  let index = Math.max(0, Math.floor(months / STEP_MONTHS[interval]));
  while (dueDateOfCycle(anchor, interval, index + 1).getTime() <= at.getTime()) index += 1;
  while (index > 0 && dueDateOfCycle(anchor, interval, index).getTime() > at.getTime()) index -= 1;
  return index;
}

/**
 * The end of the launch-price year: one CALENDAR year after `trialStartedAt`, same Israel wall-clock time (29 Feb clamps to 28 Feb).
 * Written once, when the subscription is created; it never moves.
 */
export function launchPriceEndsAt(trialStartedAt: Date): Date {
  return addCalendarYears(trialStartedAt, 1);
}
