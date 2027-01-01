// The Daily session's browser side: the length and deck choices and the session in progress (localStorage), and today's
// minutes (the server's study_sessions, so a session on the phone and one later on the desktop add up).
import { DEFAULT_SESSION_MIN, SESSION_LENGTHS, type StudyToday } from "@/lib/contract";
import { useEffect, useState } from "preact/hooks";
import { ulid } from "ulid";
import { api } from "./api";
import { newClock, resumable, type Saved } from "./sessionClock";
import { parseExcluded } from "./sessionDecks";

const LENGTH_KEY = "tango.session.min";
const SESSION_KEY = "tango.session";
const EXCLUDED_KEY = "tango.session.excluded";

const read = <T,>(key: string): T | null => {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : null;
  } catch {
    return null;
  }
};
const write = (key: string, v: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* storage full or blocked: the session still runs in memory */
  }
};

/** The last length picked on this device (10 / 20 / 30), 20 at first. */
export function sessionLength(): number {
  const v = read<number>(LENGTH_KEY);
  return (SESSION_LENGTHS as readonly number[]).includes(v ?? -1) ? v! : DEFAULT_SESSION_MIN;
}
export const setSessionLength = (min: number) => write(LENGTH_KEY, min);

/** The decks left out of new sessions on this device (stored as left-out ids, so a new deck is in by default). */
export const excludedDecks = (): string[] => parseExcluded(read<unknown>(EXCLUDED_KEY));
export const setExcludedDecks = (ids: string[]) => write(EXCLUDED_KEY, ids);

/** The session in progress on this device, if it can still be resumed. */
export const activeSession = (now = Date.now()) => resumable(read<Saved>(SESSION_KEY), now);
export const saveSession = (s: Saved) => write(SESSION_KEY, s);

/** Starts a new session of `minutes` over the decks `deckIds` (replacing any saved one); the /session page picks it up. */
export function startSession(minutes: number, deckIds: string[], now = Date.now()): Saved {
  const s: Saved = { id: ulid(), clock: newClock(minutes), cards: 0, startedAt: now, ended: false, decks: deckIds };
  saveSession(s);
  return s;
}

let cached: StudyToday | null = null;

/** Sends a session's running total; resolves to today's total (null when offline). Totals, not deltas: resends are safe. */
export async function syncSession(id: string, ms: number, cards: number): Promise<StudyToday | null> {
  const res = await api<StudyToday>("/api/study/time", { json: { id, ms: Math.round(ms), cards }, keepalive: true }).catch(() => null);
  if (res?.ok) cached = res.body;
  return res?.ok ? res.body : null;
}

export async function loadToday(): Promise<StudyToday | null> {
  const res = await api<StudyToday>("/api/study/today").catch(() => null);
  if (res?.ok) cached = res.body;
  return cached;
}

/** Today's minutes for the Decks home: the last copy at once, then the server's. */
export function useStudyToday() {
  const [today, setToday] = useState(cached);
  useEffect(() => {
    let live = true;
    void loadToday().then((t) => live && setToday(t));
    return () => {
      live = false;
    };
  }, []);
  return today;
}
