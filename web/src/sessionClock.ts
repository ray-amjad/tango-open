// The Daily session's clock, as plain data and pure functions (unit-tested in tests/unit/web-session-clock.test.ts).
// Time counts only while the session is on screen: the page pauses it when the tab is hidden (visibilitychange) and
// resumes it on return, so `since` is the moment it last started running, or null while paused.

export type Clock = {
  /** How long the session is meant to run; "+5 min more" lengthens it. */
  lengthMs: number;
  /** Time counted before the current run. */
  elapsedMs: number;
  /** When the current run started; null while paused. */
  since: number | null;
};

export const MINUTE = 60_000;
export const MORE_MS = 5 * MINUTE;

export const newClock = (minutes: number): Clock => ({ lengthMs: minutes * MINUTE, elapsedMs: 0, since: null });

export const elapsed = (c: Clock, now: number) => c.elapsedMs + (c.since == null ? 0 : Math.max(0, now - c.since));
export const running = (c: Clock) => c.since != null;
export const pause = (c: Clock, now: number): Clock => (c.since == null ? c : { ...c, elapsedMs: elapsed(c, now), since: null });
export const resume = (c: Clock, now: number): Clock => (c.since != null ? c : { ...c, since: now });
export const remaining = (c: Clock, now: number) => Math.max(0, c.lengthMs - elapsed(c, now));
/** Time left on a paused clock (a saved or finished session), which needs no "now". */
export const pausedLeft = (c: Clock) => Math.max(0, c.lengthMs - c.elapsedMs);
export const timeUp = (c: Clock, now: number) => remaining(c, now) === 0;
/** Share of the session gone, 0–1, for the bar under the top bar. */
export const progress = (c: Clock, now: number) => (c.lengthMs ? Math.min(1, elapsed(c, now) / c.lengthMs) : 1);
/** "+5 min more": five more minutes from where the session stands now (time up, or ended early). */
export const extend = (c: Clock, now: number, ms = MORE_MS): Clock => ({ ...c, lengthMs: elapsed(c, now) + ms });

/** A countdown as m:ss, rounded up so it reads 0:00 only once time is really up. */
export function fmtClock(ms: number) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Whole minutes for "12 / 20 min today" and the done screen (rounded down: a goal is met only once really met). */
export const wholeMinutes = (ms: number) => Math.floor(Math.max(0, ms) / MINUTE);

/** The home card's line: today's minutes against the goal, and whether it is met. */
export function goalLine(todayMs: number, goalMs: number) {
  const met = todayMs >= goalMs;
  return { met, text: `${wholeMinutes(todayMs)} / ${wholeMinutes(goalMs)} min today`, share: goalMs ? Math.min(1, todayMs / goalMs) : 1 };
}

/** A session in progress, kept in localStorage so a trip to the editor, a reload or an evicted tab resumes it. */
export type Saved = {
  id: string;
  clock: Clock;
  cards: number;
  startedAt: number;
  ended: boolean;
  /** The decks picked on the home card when it started; resume and "+5 min more" keep them. Absent (saved before
   *  sessions kept their decks) means every deck. */
  decks?: string[];
};

/** A saved session older than this is abandoned (a new day, or long forgotten): the home offers a fresh start. */
export const STALE_MS = 6 * 3600_000;

/** The saved session to resume, if any: not ended and not stale. It comes back paused, with only the time saved:
 *  snapshots are saved paused (see `snapshot`), so time never runs while away. A session whose time is up still
 *  resumes, to finish the card it was on. */
export function resumable(s: Saved | null, now: number): Saved | null {
  if (!s || s.ended || now - s.startedAt > STALE_MS) return null;
  return { ...s, clock: { ...s.clock, since: null } };
}

/** What to save while running: the time so far folded in, paused, so a killed tab loses at most one tick. */
export const snapshot = (s: Saved, now: number): Saved => ({ ...s, clock: pause(s.clock, now) });
