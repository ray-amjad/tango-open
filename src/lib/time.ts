// Day numbers count whole days since the collection's creation, with each day
// starting at the rollover hour (04:00 in the learner's time zone). `crtMs` is itself a
// rollover instant, so a day number is plain integer division — this matches
// Anki's `due` for review cards exactly.

export const DAY_MS = 86_400_000;
/** The learner's calendar. THE ONE PLACE TO CHANGE THE TIME ZONE (SETUP.md, Part 1): hours from UTC, and the name shown in
 *  the app and the MCP tools. A fixed offset with no daylight saving: in a zone that has it, the day starts an hour off for
 *  part of the year. Change it before the first review. The unit tests run in Japan time whatever is set here (vitest.config.ts). */
export const TZ_OFFSET_HOURS = 9;
export const TZ_NAME = "Japan time";
export const TZ_OFFSET_MS = TZ_OFFSET_HOURS * 3600_000;
export const ROLLOVER_HOUR = 4;

export const dayNumber = (ms: number, crtMs: number) => Math.floor((ms - crtMs) / DAY_MS);
export const dayStartMs = (day: number, crtMs: number) => crtMs + day * DAY_MS;
export const nextDayStartMs = (ms: number, crtMs: number) => dayStartMs(dayNumber(ms, crtMs) + 1, crtMs);

/** Anki's `next_day_at.elapsed_days_since(t)`: whole days from `t` (to the second) until the next rollover. */
export const daysSince = (ms: number, now: number, crtMs: number) =>
  Math.floor(Math.max(0, nextDayStartMs(now, crtMs) / 1000 - Math.floor(ms / 1000)) / 86_400);

/** Anki's `secs_until_rollover`. */
export const secsUntilRollover = (now: number, crtMs: number) =>
  Math.max(0, nextDayStartMs(now, crtMs) / 1000 - Math.floor(now / 1000));

/** Day number of a calendar date (YYYY-MM-DD) in the learner's time zone. */
export const dayOfDate = (date: string, crtMs: number) => {
  const [y, m, d] = date.split("-").map(Number);
  return dayNumber(Date.UTC(y, m - 1, d, ROLLOVER_HOUR) - TZ_OFFSET_MS, crtMs);
};
export const dateOfDay = (day: number, crtMs: number) => new Date(dayStartMs(day, crtMs) + TZ_OFFSET_MS).toISOString().slice(0, 10);
/** Midnight at the start of a calendar date (YYYY-MM-DD) in the learner's time zone. */
export const localMidnightMs = (date: string) => Date.parse(`${date}T00:00:00Z`) - TZ_OFFSET_MS;
