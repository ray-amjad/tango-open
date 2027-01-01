import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { listenCards, notes } from "@/db/schema";
import { playerUrl, type Explanation, type Highlight, type HighlightInput, type HighlightMark, type HighlightsResponse } from "@/lib/listen";
import type { Db } from "../env";
import { HttpError } from "../errors";
import { abDb, likeEscape } from "./env";
import { explanationSchema } from "./explain";

// Saved words, ported from the earlier audiobook app's src/server/highlights.ts. The rows stay in the highlights table (the app's
// normal writes, so both apps see the same highlights); which Tango note a highlight became is Tango's listen_cards.

type HighlightRow = {
  id: number; book_id: number; book_slug: string; book_title: string; track_id: number; track_index: number;
  track_title: string; file_rel_path: string; word_id: number | null; sentence_id: number | null; word: string;
  sentence: string; word_start_ms: number; word_end_ms: number; sentence_start_ms: number; sentence_end_ms: number;
  explanation_json: string; note: string | null; exported_at: string | null; created_at: string; updated_at: string;
};

const ms = z.number().int().min(0);
const id = z.number().int().positive();
const note = z.string().trim().max(2000).nullable().transform((v) => v || null);

export const highlightInputSchema = z.object({
  trackId: id,
  wordId: id.nullable(),
  sentenceId: id.nullable(),
  word: z.string().min(1).max(100),
  sentence: z.string().min(1).max(4000),
  wordStartMs: ms,
  wordEndMs: ms,
  sentenceStartMs: ms,
  sentenceEndMs: ms,
  explanation: explanationSchema,
  note: note.optional(),
}) satisfies z.ZodType<HighlightInput>;

export const highlightNoteSchema = z.object({ note });

const SELECT = `SELECT h.*, b.slug AS book_slug, b.title AS book_title, t.sort_index AS track_index, t.title AS track_title, t.file_rel_path
  FROM highlights h JOIN tracks t ON t.id = h.track_id JOIN books b ON b.id = h.book_id`;

function mapHighlight(r: HighlightRow, noteId: string | null): Highlight {
  return {
    id: r.id,
    bookId: r.book_id,
    bookSlug: r.book_slug,
    bookTitle: r.book_title,
    trackId: r.track_id,
    trackIndex: r.track_index,
    trackTitle: r.track_title,
    wordId: r.word_id,
    sentenceId: r.sentence_id,
    word: r.word,
    sentence: r.sentence,
    wordStartMs: r.word_start_ms,
    wordEndMs: r.word_end_ms,
    sentenceStartMs: r.sentence_start_ms,
    sentenceEndMs: r.sentence_end_ms,
    explanation: JSON.parse(r.explanation_json) as Explanation,
    note: r.note,
    audioPath: r.file_rel_path,
    url: playerUrl(r.book_id, r.track_id, r.sentence_start_ms),
    exportedAt: r.exported_at,
    noteId,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** Links whose note is live: a card the learner deleted since no longer counts (Make card makes a new one). */
const liveLinks = (d: Db) => d.select({ h: listenCards.highlightId, n: listenCards.noteId }).from(listenCards).innerJoin(notes, eq(notes.id, listenCards.noteId));

/** highlight id → live Tango note id, for the ids given. */
export async function cardLinks(d: Db, ids: number[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  for (let i = 0; i < ids.length; i += 90) {
    const rows = await liveLinks(d).where(and(inArray(listenCards.highlightId, ids.slice(i, i + 90)), isNull(notes.deletedAt)));
    for (const r of rows) out.set(r.h, r.n);
  }
  return out;
}

const withLinks = async (d: Db, rows: HighlightRow[]) => {
  const links = await cardLinks(d, rows.map((r) => r.id));
  return rows.map((r) => mapHighlight(r, links.get(r.id) ?? null));
};

export interface HighlightFilter {
  bookId?: number;
  trackId?: number;
  /** Case-insensitive substring over word, sentence, note, reading, dictionary form and English definition. */
  q?: string;
  /** created_at >= since (`YYYY-MM-DD[ HH:MM:SS]`, UTC). */
  since?: string;
  /** true: already a card (Tango's link, or the earlier audiobook app's exported_at); false: neither. */
  exported?: boolean;
  limit?: number;
  offset?: number;
}

const SEARCH_COLS = ["h.word", "h.sentence", "h.note", ...["reading", "dictionaryForm", "definitionEn"].map((k) => `json_extract(h.explanation_json, '$.${k}')`)];

/** Newest first, with the total matching count and a per-book facet that ignores the filters. */
export async function listHighlights(d: Db, f: HighlightFilter = {}): Promise<HighlightsResponse> {
  const where: string[] = [];
  const binds: (string | number)[] = [];
  const add = (q: string, ...values: (string | number)[]) => {
    where.push(q);
    binds.push(...values);
  };
  if (f.bookId !== undefined) add("h.book_id = ?", f.bookId);
  if (f.trackId !== undefined) add("h.track_id = ?", f.trackId);
  if (f.since) add("h.created_at >= ?", f.since);
  if (f.exported !== undefined) {
    // Cards made in Tango are marked on Tango's side (another database), so their ids come in as one JSON parameter.
    const linked = JSON.stringify((await liveLinks(d).where(isNull(notes.deletedAt))).map((r) => r.h));
    add(f.exported ? "(h.exported_at IS NOT NULL OR h.id IN (SELECT value FROM json_each(?)))" : "(h.exported_at IS NULL AND h.id NOT IN (SELECT value FROM json_each(?)))", linked);
  }
  const q = f.q?.trim();
  if (q) add(`(${SEARCH_COLS.map((c) => `${c} LIKE ? ESCAPE '\\'`).join(" OR ")})`, ...SEARCH_COLS.map(() => `%${likeEscape(q)}%`));
  const clause = where.length ? ` WHERE ${where.join(" AND ")}` : "";
  const limit = Math.min(Math.max(f.limit ?? 100, 1), 500);
  const offset = Math.max(f.offset ?? 0, 0);
  const a = abDb();
  const [rows, total, books] = await a.batch([
    a.prepare(`${SELECT}${clause} ORDER BY h.created_at DESC, h.id DESC LIMIT ? OFFSET ?`).bind(...binds, limit, offset),
    a.prepare(`SELECT COUNT(*) AS n FROM highlights h${clause}`).bind(...binds),
    a.prepare("SELECT b.id, b.title, COUNT(*) AS count FROM highlights h JOIN books b ON b.id = h.book_id GROUP BY b.id ORDER BY MAX(h.created_at) DESC, b.id"),
  ]);
  return {
    highlights: await withLinks(d, rows.results as HighlightRow[]),
    total: (total.results as { n: number }[])[0].n,
    books: books.results as { id: number; title: string; count: number }[],
  };
}

export async function getHighlight(d: Db, highlightId: number): Promise<Highlight | null> {
  const row = await abDb().prepare(`${SELECT} WHERE h.id = ?`).bind(highlightId).first<HighlightRow>();
  return row ? (await withLinks(d, [row]))[0] : null;
}

export async function highlightMarks(d: Db, trackId: number): Promise<HighlightMark[]> {
  const { results } = await abDb()
    .prepare("SELECT id, word_id, word_start_ms, word FROM highlights WHERE track_id = ? ORDER BY word_start_ms")
    .bind(trackId)
    .all<{ id: number; word_id: number | null; word_start_ms: number; word: string }>();
  const links = await cardLinks(d, results.map((r) => r.id));
  return results.map((r) => ({ id: r.id, wordId: r.word_id, startMs: r.word_start_ms, word: r.word, noteId: links.get(r.id) ?? null }));
}

/** Creates the highlight, or refreshes the explanation (and note, if sent) of the one saved at the same spot. */
export async function saveHighlight(d: Db, input: HighlightInput): Promise<{ highlight: Highlight; created: boolean }> {
  const a = abDb();
  const track = await a.prepare("SELECT book_id FROM tracks WHERE id = ?").bind(input.trackId).first<{ book_id: number }>();
  if (!track) throw new HttpError(404, "Track not found");
  const explanation = JSON.stringify(input.explanation);
  const existing = await a
    .prepare("SELECT id FROM highlights WHERE track_id = ? AND word_start_ms = ? AND word = ?")
    .bind(input.trackId, input.wordStartMs, input.word)
    .first<{ id: number }>();
  if (existing) {
    const withNote = input.note !== undefined;
    await a
      .prepare(`UPDATE highlights SET explanation_json = ?${withNote ? ", note = ?" : ""}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .bind(...(withNote ? [explanation, input.note ?? null, existing.id] : [explanation, existing.id]))
      .run();
    return { highlight: (await getHighlight(d, existing.id))!, created: false };
  }
  const row = await a
    .prepare(
      `INSERT INTO highlights (book_id, track_id, word_id, sentence_id, word, sentence, word_start_ms, word_end_ms,
        sentence_start_ms, sentence_end_ms, explanation_json, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    )
    .bind(
      track.book_id, input.trackId, input.wordId, input.sentenceId, input.word, input.sentence, input.wordStartMs,
      input.wordEndMs, input.sentenceStartMs, input.sentenceEndMs, explanation, input.note ?? null,
    )
    .first<{ id: number }>();
  return { highlight: (await getHighlight(d, row!.id))!, created: true };
}

export async function updateHighlightNote(d: Db, highlightId: number, value: string | null): Promise<Highlight | null> {
  const r = await abDb().prepare("UPDATE highlights SET note = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").bind(value, highlightId).run();
  return r.meta.changes ? getHighlight(d, highlightId) : null;
}

/** Deletes the highlight. A Tango card made from it stays (it is the learner's card now); only the link goes. */
export async function deleteHighlight(d: Db, highlightId: number): Promise<boolean> {
  const r = await abDb().prepare("DELETE FROM highlights WHERE id = ?").bind(highlightId).run();
  if (r.meta.changes > 0) await d.delete(listenCards).where(inArray(listenCards.highlightId, [highlightId]));
  return r.meta.changes > 0;
}
