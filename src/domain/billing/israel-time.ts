/**
 * Calendar arithmetic in Israel time (Asia/Jerusalem) for the billing schedule. Pure: no I/O.
 *
 * A billing date is "the same wall-clock time, n calendar months / years later, in Israel": not a multiple of 24 hours, so daylight
 * saving never moves a charge to another hour or day. Month ends are CLAMPED to the last day of the target month (31 Jan + 1 month =
 * 28/29 Feb). Callers always add to the ORIGINAL anchor (31 Jan + 2 months = 31 Mar), never to the previous result (which would drift
 * to 28 Mar): see billing-schedule.ts.
 */

const TIME_ZONE = "Asia/Jerusalem";

export type LocalParts = { year: number; month: number; day: number; hour: number; minute: number; second: number; millisecond: number };

const formatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export function toIsraelParts(instant: Date): LocalParts {
  if (Number.isNaN(instant.getTime())) throw new RangeError("invalid date");
  const parts = formatter.formatToParts(instant);
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour"),
    minute: get("minute"),
    second: get("second"),
    millisecond: ((instant.getTime() % 1000) + 1000) % 1000,
  };
}

function wallClockAsUtc(parts: LocalParts): number {
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second, parts.millisecond);
}

function offsetMs(instant: Date): number {
  return wallClockAsUtc(toIsraelParts(instant)) - instant.getTime();
}

function sameParts(a: LocalParts, b: LocalParts): boolean {
  return wallClockAsUtc(a) === wallClockAsUtc(b);
}

/**
 * The instant at which Israel's wall clock shows `parts`.
 *   - a wall-clock time that happens TWICE (the autumn change back): the EARLIER instant;
 *   - a wall-clock time that does NOT exist (the spring change forward): the first valid moment after the gap, i.e. the same wall time
 *     pushed forward by the length of the gap (02:30 becomes 03:30).
 */
export function fromIsraelParts(parts: LocalParts): Date {
  const wall = wallClockAsUtc(parts);
  const DAY = 24 * 60 * 60 * 1000;
  const candidates = [wall - offsetMs(new Date(wall - DAY)), wall - offsetMs(new Date(wall + DAY))];
  const valid = candidates.filter((candidate) => sameParts(toIsraelParts(new Date(candidate)), parts));
  const chosen = valid.length > 0 ? Math.min(...valid) : Math.max(...candidates);
  return new Date(chosen);
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** `anchor` plus a number of calendar months, same Israel wall-clock time, the day clamped to the target month's last day. */
export function addCalendarMonths(anchor: Date, months: number): Date {
  if (!Number.isInteger(months)) throw new RangeError("months must be an integer");
  const parts = toIsraelParts(anchor);
  const total = parts.year * 12 + (parts.month - 1) + months;
  const year = Math.floor(total / 12);
  const month = total - year * 12 + 1;
  return fromIsraelParts({ ...parts, year, month, day: Math.min(parts.day, daysInMonth(year, month)) });
}

/** `anchor` plus a number of calendar years (29 Feb clamps to 28 Feb in a common year, and returns to 29 Feb in a leap year when counted from the anchor). */
export function addCalendarYears(anchor: Date, years: number): Date {
  if (!Number.isInteger(years)) throw new RangeError("years must be an integer");
  return addCalendarMonths(anchor, years * 12);
}
