import { eq, inArray } from "drizzle-orm";
import { notes, shadowMarks } from "@/db/schema";
import {
  mediaUrl,
  REVISIT_LADDER_DAYS,
  SHADOW_KNOWN_DAYS,
  SHADOW_MARK_DAYS,
  type RevisitItem,
  type RevisitView,
  type ShadowHistory,
  type ShadowItem,
  type ShadowMark,
  type ShadowMarkKind,
  type ShadowPool,
  type ShadowQueue,
} from "@/lib/contract";
import { dayNumber, dayStartMs } from "@/lib/time";
import { clampTo, HttpError, type IntRange } from "./errors";
import type { Db } from "./env";
import { noteView } from "./notes";
import { FLAGGED_NOTES, plainText } from "./recordings";
import { raw } from "./sql";
import type { AppSettings } from "./study";

// Shadow mode. Sentences come from two pools, across every deck (or one):
// - Fresh: cards the learner already knows (review cards with an interval of SHADOW_KNOWN_DAYS or more) that they have never kept
//   a take of, in random order.
// - Revisit: sentences they have kept a take of, back REVISIT_LADDER_DAYS after the latest keep (by how many times kept),
//   or the next day when Claude's latest review of a take flagged it (drill). Derived from `recordings` on every read:
//   there is no ladder state to keep in sync.
// A shadow_marks row (a skip with a reason, or "Got it") leaves a sentence out of both until its until_at (null: forever).
// Nothing here touches scheduling: the queue and the Revisit page only read, and marks live in their own table.

export const SHADOW_N: IntRange = { min: 1, max: 50, default: 10 };

/** Notes there is something to shadow in: sentence audio, not deleted, not held for the AI, card not suspended. */
export const SHADOWABLE = "n.deleted_at IS NULL AND n.sentence_audio_key IS NOT NULL AND n.ai_instructions = '' AND c.queue <> 'suspended'";
const ACTIVE_MARK = (now: string) => `EXISTS (SELECT 1 FROM shadow_marks m WHERE m.note_id = n.id AND (m.until_at IS NULL OR m.until_at > ${now}))`;
const KNOWN = `c.type = 'review' AND c.interval_days >= ${SHADOW_KNOWN_DAYS}`;

/** The rollover a sentence kept `times` times, the latest at `lastAt`, is back on Revisit. */
export function revisitDueAt(times: number, lastAt: number, flagged: boolean, crtMs: number): number {
  const days = flagged ? 1 : REVISIT_LADDER_DAYS[Math.min(Math.max(times, 1), REVISIT_LADDER_DAYS.length) - 1];
  return dayStartMs(dayNumber(lastAt, crtMs) + days, crtMs);
}

/** Mix: a revisit in every third slot (the 2nd, 5th, 8th…) while there are any, fresh otherwise; whichever pool runs
 *  out, the other fills the rest. */
export function interleave<T>(fresh: T[], revisit: T[], n: number): T[] {
  const f = [...fresh];
  const r = [...revisit];
  const out: T[] = [];
  while (out.length < n && (f.length || r.length)) out.push(((out.length % 3 === 1 && r.length) || !f.length ? r : f).shift()!);
  return out;
}

/** When a mark of `kind` set at `now` lets the sentence back: that many days on, at the rollover; null is never. */
export function markUntil(kind: ShadowMarkKind, now: number, crtMs: number): number | null {
  const days = SHADOW_MARK_DAYS[kind];
  return days === null ? null : dayStartMs(dayNumber(now, crtMs) + days, crtMs);
}

const markActive = (m: Pick<ShadowMark, "untilAt"> | null, now: number) => !!m && (m.untilAt === null || m.untilAt > now);

type HistoryRow = {
  noteId: string;
  cardId: string;
  deckId: string;
  deckName: string;
  shadowable: boolean;
  wordForm: string;
  reading: string;
  sentence: string;
  history: ShadowHistory;
  mark: ShadowMark | null;
};

/** Every note with a kept take: its history (times kept, latest keep, flagged, the latest take's feedback and audio),
 *  card, deck and any mark. A note with several cards gets its first card. */
async function loadHistory(d: Db, s: AppSettings): Promise<HistoryRow[]> {
  const { results } = await raw(d)
    .prepare(
      `SELECT h.note_id, h.times, h.last_at, f.note_id IS NOT NULL AS flagged,
         (SELECT x.key FROM recordings x WHERE x.note_id = h.note_id ORDER BY x.created_at DESC, x.id DESC LIMIT 1) AS last_key,
         (SELECT x.feedback_text FROM recordings x WHERE x.note_id = h.note_id ORDER BY x.created_at DESC, x.id DESC LIMIT 1) AS feedback,
         c.id AS card_id, c.deck_id, COALESCE(dk.name, '') AS deck_name, (${SHADOWABLE}) AS shadowable,
         n.word_form, n.reading, n.sentence, m.kind AS mark_kind, m.until_at AS mark_until, m.created_at AS mark_at
       FROM (SELECT note_id, COUNT(*) AS times, MAX(created_at) AS last_at FROM recordings GROUP BY note_id) h
       JOIN notes n ON n.id = h.note_id
       JOIN cards c ON c.id = (SELECT MIN(c2.id) FROM cards c2 WHERE c2.note_id = h.note_id)
       LEFT JOIN decks dk ON dk.id = c.deck_id
       LEFT JOIN (${FLAGGED_NOTES}) f ON f.note_id = h.note_id
       LEFT JOIN shadow_marks m ON m.note_id = h.note_id
       WHERE n.deleted_at IS NULL`,
    )
    .all<Record<string, unknown>>();
  return results.map((r) => {
    const times = Number(r.times);
    const lastAt = Number(r.last_at);
    const flagged = !!r.flagged;
    return {
      noteId: r.note_id as string,
      cardId: r.card_id as string,
      deckId: r.deck_id as string,
      deckName: r.deck_name as string,
      shadowable: !!r.shadowable,
      wordForm: r.word_form as string,
      reading: r.reading as string,
      sentence: r.sentence as string,
      history: { times, lastAt, dueAt: revisitDueAt(times, lastAt, flagged, s.crtMs), flagged, feedbackText: (r.feedback as string) ?? "", lastTakeUrl: mediaUrl(r.last_key as string)! },
      mark: r.mark_kind ? markOf(r) : null,
    };
  });
}

const markOf = (r: Record<string, unknown>): ShadowMark => ({
  noteId: r.note_id as string,
  kind: r.mark_kind as ShadowMarkKind,
  untilAt: r.mark_until === null ? null : Number(r.mark_until),
  createdAt: Number(r.mark_at),
});

/** Revisits due now, unmarked and shadowable, in the deck if one is given: the most overdue first. */
const dueRevisits = (rows: HistoryRow[], now: number, deckId: string | null) =>
  rows.filter((r) => r.shadowable && !markActive(r.mark, now) && r.history.dueAt <= now && (!deckId || r.deckId === deckId)).sort((a, b) => a.history.dueAt - b.history.dueAt || a.history.lastAt - b.history.lastAt);

/** GET /api/shadow/queue: up to `n` sentences from a pool, optionally one deck's; with `noteId`, just that note (from
 *  any deck, marked or not: "Shadow again" on the Recordings page). Never writes anything. */
export async function shadowQueue(d: Db, s: AppSettings, o: { pool: ShadowPool; deckId?: string | null; n?: number; noteId?: string }, now = Date.now()): Promise<ShadowQueue> {
  const D = raw(d);
  const n = clampTo(SHADOW_N, o.n);
  const deckId = o.deckId || null;
  const freshWhere = `FROM cards c JOIN notes n ON n.id = c.note_id
    WHERE ${SHADOWABLE} AND ${KNOWN} AND (?1 IS NULL OR c.deck_id = ?1)
      AND NOT EXISTS (SELECT 1 FROM recordings r WHERE r.note_id = n.id) AND NOT ${ACTIVE_MARK("?2")}`;
  const [history, freshPicked, freshCount, deckRows] = await Promise.all([
    loadHistory(d, s),
    o.noteId
      ? D.prepare(`SELECT c.id, c.note_id, c.deck_id FROM cards c JOIN notes n ON n.id = c.note_id WHERE ${SHADOWABLE} AND c.note_id = ?1 ORDER BY c.id LIMIT 1`).bind(o.noteId).all<Record<string, string>>()
      : o.pool === "revisit"
        ? Promise.resolve({ results: [] as Record<string, string>[] })
        : D.prepare(`SELECT c.id, c.note_id, c.deck_id ${freshWhere} ORDER BY random() LIMIT ?3`).bind(deckId, now, n).all<Record<string, string>>(),
    D.prepare(`SELECT COUNT(DISTINCT n.id) AS n ${freshWhere}`).bind(deckId, now).first<{ n: number }>(),
    D.prepare("SELECT id, name FROM decks").all<{ id: string; name: string }>(),
  ]);
  const deckName = new Map(deckRows.results.map((x) => [x.id, x.name]));
  const byNote = new Map(history.map((h) => [h.noteId, h]));
  const due = dueRevisits(history, now, deckId);

  type Pick = { cardId: string; noteId: string; deckId: string };
  const fresh: Pick[] = [];
  const seen = new Set<string>();
  for (const r of freshPicked.results) {
    if (seen.has(r.note_id)) continue;
    seen.add(r.note_id);
    fresh.push({ cardId: r.id, noteId: r.note_id, deckId: r.deck_id });
  }
  const revisit: Pick[] = due.map((h) => ({ cardId: h.cardId, noteId: h.noteId, deckId: h.deckId }));
  const picked = o.noteId ? fresh : o.pool === "fresh" ? fresh.slice(0, n) : o.pool === "revisit" ? revisit.slice(0, n) : interleave(fresh, revisit, n);

  const noteRows = picked.length ? await d.select().from(notes).where(inArray(notes.id, picked.map((p) => p.noteId))) : [];
  const notesById = new Map(noteRows.map((x) => [x.id, x]));
  return {
    cards: picked.flatMap((p): ShadowItem[] => {
      const note = notesById.get(p.noteId);
      if (!note) return [];
      const h = byNote.get(p.noteId)?.history ?? null;
      return [{ card: { id: p.cardId, deckId: p.deckId }, deckName: deckName.get(p.deckId) ?? "", kind: h ? "revisit" : "fresh", history: h, note: noteView(note) }];
    }),
    counts: { fresh: freshCount?.n ?? 0, revisit: due.length },
  };
}

/** GET /api/shadow/revisit: the Revisit page's lists. */
export async function revisitView(d: Db, s: AppSettings, now = Date.now()): Promise<RevisitView> {
  const history = await loadHistory(d, s);
  const item = (h: HistoryRow): RevisitItem => ({
    noteId: h.noteId,
    card: { id: h.cardId, deckId: h.deckId },
    deckName: h.deckName,
    wordForm: h.wordForm,
    reading: h.reading,
    sentenceText: plainText(h.sentence),
    history: h.history,
    mark: h.mark,
  });
  const live = history.filter((h) => h.shadowable && !markActive(h.mark, now));
  // Marked notes, kept or not (a Fresh sentence can be skipped too).
  const { results: marked } = await raw(d)
    .prepare(
      `SELECT m.note_id, m.kind AS mark_kind, m.until_at AS mark_until, m.created_at AS mark_at, c.id AS card_id, c.deck_id,
         COALESCE(dk.name, '') AS deck_name, n.word_form, n.reading, n.sentence
       FROM shadow_marks m JOIN notes n ON n.id = m.note_id
       JOIN cards c ON c.id = (SELECT MIN(c2.id) FROM cards c2 WHERE c2.note_id = m.note_id)
       LEFT JOIN decks dk ON dk.id = c.deck_id
       WHERE n.deleted_at IS NULL AND (m.until_at IS NULL OR m.until_at > ?1)
       ORDER BY m.created_at DESC`,
    )
    .bind(now)
    .all<Record<string, unknown>>();
  const byNote = new Map(history.map((h) => [h.noteId, h]));
  const markedItems = marked.map(
    (r): RevisitItem => ({
      noteId: r.note_id as string,
      card: { id: r.card_id as string, deckId: r.deck_id as string },
      deckName: r.deck_name as string,
      wordForm: r.word_form as string,
      reading: r.reading as string,
      sentenceText: plainText(r.sentence as string),
      history: byNote.get(r.note_id as string)?.history ?? null,
      mark: markOf(r),
    }),
  );
  return {
    due: dueRevisits(history, now, null).map(item),
    soon: live
      .filter((h) => h.history.dueAt > now)
      .sort((a, b) => a.history.dueAt - b.history.dueAt)
      .map(item),
    skipped: markedItems.filter((x) => x.mark!.kind !== "graduated"),
    graduated: markedItems.filter((x) => x.mark!.kind === "graduated"),
  };
}

export type MarkListRow = {
  noteId: string;
  wordForm: string;
  reading: string;
  sentence: string;
  sentenceAudioKey: string | null;
  kind: ShadowMarkKind;
  createdAt: number;
  untilAt: number | null;
  active: boolean;
  card: { id: string; deckId: string; deckName: string; queue: string } | null;
};

/** list_shadow_marks: the learner's skips and "Got it"s, newest first, with the note and its card so Claude can act on them
 *  (above all "bad audio"). `kind` null: every kind. Expired marks (a "not now" past its day) only with `includeExpired`.
 *  Deleted notes are left out. Read-only. */
export async function listMarks(d: Db, o: { kind: ShadowMarkKind | null; includeExpired: boolean; limit: number }, now = Date.now()): Promise<MarkListRow[]> {
  const where = ["n.deleted_at IS NULL"];
  const binds: unknown[] = [];
  if (o.kind) {
    where.push("m.kind = ?");
    binds.push(o.kind);
  }
  if (!o.includeExpired) {
    where.push("(m.until_at IS NULL OR m.until_at > ?)");
    binds.push(now);
  }
  const { results } = await raw(d)
    .prepare(
      `SELECT m.note_id, m.kind, m.until_at, m.created_at, n.word_form, n.reading, n.sentence, n.sentence_audio_key,
         c.id AS card_id, c.deck_id, c.queue, COALESCE(dk.name, '') AS deck_name
       FROM shadow_marks m
       JOIN notes n ON n.id = m.note_id
       LEFT JOIN cards c ON c.id = (SELECT MIN(c2.id) FROM cards c2 WHERE c2.note_id = m.note_id)
       LEFT JOIN decks dk ON dk.id = c.deck_id
       WHERE ${where.join(" AND ")}
       ORDER BY m.created_at DESC, m.note_id
       LIMIT ?`,
    )
    .bind(...binds, o.limit)
    .all<Record<string, unknown>>();
  return results.map((r) => {
    const untilAt = r.until_at === null ? null : Number(r.until_at);
    return {
      noteId: r.note_id as string,
      wordForm: r.word_form as string,
      reading: r.reading as string,
      sentence: plainText(r.sentence as string),
      sentenceAudioKey: (r.sentence_audio_key as string | null) ?? null,
      kind: r.kind as ShadowMarkKind,
      createdAt: Number(r.created_at),
      untilAt,
      active: untilAt === null || untilAt > now,
      card: r.card_id ? { id: r.card_id as string, deckId: r.deck_id as string, deckName: r.deck_name as string, queue: r.queue as string } : null,
    };
  });
}

/** PUT /api/shadow/marks/:noteId: skip with a reason, or graduate ("Got it"). Replaces any mark the note had. */
export async function setMark(d: Db, s: AppSettings, noteId: string, kind: ShadowMarkKind, now = Date.now()): Promise<ShadowMark> {
  const note = await d.query.notes.findFirst({ where: eq(notes.id, noteId), columns: { id: true, deletedAt: true } });
  if (!note || note.deletedAt) throw new HttpError(404, `No note ${noteId}`);
  const row = { noteId, kind, untilAt: markUntil(kind, now, s.crtMs), createdAt: now };
  await d.insert(shadowMarks).values(row).onConflictDoUpdate({ target: shadowMarks.noteId, set: { kind: row.kind, untilAt: row.untilAt, createdAt: row.createdAt } });
  return row;
}

/** DELETE /api/shadow/marks/:noteId: undo a skip or a "Got it". `removed` is false when there was none. */
export async function deleteMark(d: Db, noteId: string): Promise<{ removed: boolean }> {
  const gone = await d.delete(shadowMarks).where(eq(shadowMarks.noteId, noteId)).returning({ noteId: shadowMarks.noteId });
  return { removed: gone.length > 0 };
}
