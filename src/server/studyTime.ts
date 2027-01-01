import { dayNumber } from "@/lib/time";
import { DAILY_GOAL_MIN, type StudyToday } from "@/lib/contract";
import type { Db } from "./env";
import { raw } from "./sql";
import type { AppSettings } from "./study";

/** One session never counts for more than this, whatever a client sends (a tab left open overnight, a bad clock). */
export const MAX_SESSION_MS = 4 * 3600_000;

/** Records a timed session's running total. Idempotent and monotonic: a retry or a late, older total never lowers
 *  `ms`. The session keeps the day it started on, so one that crosses the 04:00 rollover counts for that day. */
export async function recordStudyTime(d: Db, s: AppSettings, input: { id: string; ms: number; cards: number }, now = Date.now()) {
  const ms = Math.max(0, Math.min(Math.round(input.ms), MAX_SESSION_MS));
  const cards = Math.max(0, Math.round(input.cards));
  await raw(d)
    .prepare(
      `INSERT INTO study_sessions (id, day, ms, cards, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET ms = MAX(ms, excluded.ms), cards = MAX(cards, excluded.cards), updated_at = excluded.updated_at`,
    )
    .bind(input.id, dayNumber(now, s.crtMs), ms, cards, now, now)
    .run();
  return studyToday(d, s, now);
}

/** Today's session time (and cards reviewed in sessions) across every device. */
export async function studyToday(d: Db, s: AppSettings, now = Date.now()): Promise<StudyToday> {
  const row = await raw(d)
    .prepare("SELECT COALESCE(SUM(ms), 0) AS ms, COALESCE(SUM(cards), 0) AS cards FROM study_sessions WHERE day = ?")
    .bind(dayNumber(now, s.crtMs))
    .first<{ ms: number; cards: number }>();
  return { ms: row?.ms ?? 0, cards: row?.cards ?? 0, goalMs: DAILY_GOAL_MIN * 60_000 };
}
