// Which decks the Daily session runs through, as pure functions (unit-tested in tests/unit/web-session-decks.test.ts).
// The home card remembers the decks left OUT on this device (dailySession.ts), so a deck made later is in by default;
// a started session keeps the ids it took (Saved.decks in sessionClock.ts), so resume and "+5 min more" stay on them.
import type { Deck } from "./types";

/** The stored list of left-out deck ids, read defensively: anything but an array of strings is "none left out". */
export function parseExcluded(v: unknown): string[] {
  return Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string"))] : [];
}

/** The decks a new session would take: every deck not left out. Ids of decks that no longer exist change nothing. */
export const pickedDecks = (decks: Deck[], excluded: readonly string[]) => decks.filter((d) => !excluded.includes(d.id));

/** Flips one deck in or out, and drops ids of decks that no longer exist, so the stored list never grows stale. */
export function toggleExcluded(excluded: readonly string[], id: string, decks: Deck[]): string[] {
  const ids = new Set(decks.map((d) => d.id));
  const next = excluded.includes(id) ? excluded.filter((x) => x !== id) : [...excluded, id];
  return next.filter((x) => ids.has(x));
}

/** The decks a running session walks: the ids it started with, in Decks order; every deck for a session saved before
 *  sessions kept their decks (no `ids`). */
export const sessionDecks = (decks: Deck[], ids: readonly string[] | undefined) => (ids ? decks.filter((d) => ids.includes(d.id)) : decks);

/** The home card's "N due · M new waiting" over some decks (due = review + learning). */
export function waiting(decks: Deck[]) {
  let due = 0;
  let fresh = 0;
  for (const d of decks) {
    due += d.counts.review + d.counts.learning;
    fresh += d.counts.new;
  }
  return { due, fresh };
}
