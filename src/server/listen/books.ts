import { inArray, isNull, and, sql } from "drizzle-orm";
import { listenBooks, listenTranslations, notes, podcasts } from "@/db/schema";
import { MEDIA_PATH } from "@/lib/contract";
import {
  hasKanji, listeningProgress, playerUrl, SHELF_ORDER, type Book, type BookShelf, type BookSummary, type PlaybackProgress, type Sentence,
  type Track, type TrackStatus, type TranscriptResponse, type Word,
} from "@/lib/listen";
import type { Db } from "../env";
import { HttpError } from "../errors";
import { abDb, likeEscape } from "./env";
import { furiganaOf } from "./furigana";
import { highlightMarks } from "./highlights";

// Catalog reads, transcripts and playback progress, ported from the earlier audiobook app's src/server/books.ts (same SQL,
// same semantics). Covers, translations and known words come from Tango's own tables.

type BookRow = { id: number; slug: string; title: string; author: string | null; audio_path: string; shelf: BookShelf; finished_at: string | null };
type TrackRow = { id: number; sort_index: number; filename: string; title: string; duration_ms: number; status: TrackStatus; word_count: number; size_bytes: number };
type SentenceRow = { id: number; sentence_index: number; text: string; start_ms: number; end_ms: number; speaker: string | null };
type WordRow = { id: number; sentence_id: number | null; word_index: number; text: string; start_ms: number; end_ms: number; confidence: number | null; speaker: string | null };
type ProgressRow = { book_id: number; track_id: number; position_ms: number; playback_rate: number; updated_at: string };
type ListeningRow = { book_id: number; track_id: number; track_title: string; duration_ms: number; track_number: number; before_ms: number; position_ms: number; updated_at: string };

const shelfRank = (s: BookShelf) => SHELF_ORDER.indexOf(s);
export const coverUrl = (key: string | null | undefined) => (key ? `${MEDIA_PATH}${key}` : null);

/** The book ids that are podcast shows (podcasts.ts): stored as books, listed apart. */
export const podcastIds = async (d: Db) => new Set((await d.select({ id: podcasts.bookId }).from(podcasts)).map((r) => r.id));

/** book id → cover key, for the books given (Tango's listen_books). */
export async function coverKeys(d: Db, bookIds: number[]): Promise<Map<number, string>> {
  if (!bookIds.length) return new Map();
  const rows = await d.select({ bookId: listenBooks.bookId, coverKey: listenBooks.coverKey }).from(listenBooks).where(inArray(listenBooks.bookId, bookIds.slice(0, 90)));
  const extra = bookIds.length > 90 ? await coverKeys(d, bookIds.slice(90)) : new Map<number, string>();
  return new Map([...rows.filter((r) => r.coverKey).map((r) => [r.bookId, r.coverKey!] as const), ...extra]);
}

/** Available books with at least one available track: shelf order, listened newest finished first, each with its total
 *  duration and the latest saved position. */
export async function listBooks(d: Db): Promise<BookSummary[]> {
  const a = abDb();
  const [books, listening] = await a.batch([
    a.prepare(
      `SELECT b.id, b.slug, b.title, b.author, b.shelf, b.finished_at, COUNT(t.id) AS track_count,
        SUM(t.status = 'completed') AS completed_count, COALESCE(SUM(t.duration_ms), 0) AS total_duration_ms
      FROM books b JOIN tracks t ON t.book_id = b.id AND t.is_available = 1
      WHERE b.is_available = 1
      GROUP BY b.id`,
    ),
    a.prepare(
      `SELECT p.book_id, p.track_id, t.title AS track_title, t.duration_ms, p.position_ms, p.updated_at,
        (SELECT COUNT(*) FROM tracks x WHERE x.book_id = p.book_id AND x.is_available = 1 AND x.sort_index < t.sort_index) + 1 AS track_number,
        (SELECT COALESCE(SUM(x.duration_ms), 0) FROM tracks x WHERE x.book_id = p.book_id AND x.is_available = 1 AND x.sort_index < t.sort_index) AS before_ms
      FROM track_playback_progress p JOIN tracks t ON t.id = p.track_id
      WHERE p.rowid = (SELECT q.rowid FROM track_playback_progress q WHERE q.book_id = p.book_id ORDER BY q.updated_at DESC, q.rowid DESC LIMIT 1)`,
    ),
  ]);
  const latest = new Map((listening.results as ListeningRow[]).map((r) => [r.book_id, r]));
  const rows = books.results as (BookRow & { track_count: number; completed_count: number | null; total_duration_ms: number })[];
  const [covers, shows] = await Promise.all([coverKeys(d, rows.map((r) => r.id)), podcastIds(d)]);
  return rows
    .map((r): BookSummary => {
      const p = latest.get(r.id);
      return {
        id: r.id,
        kind: shows.has(r.id) ? "podcast" : "book",
        slug: r.slug,
        title: r.title,
        author: r.author,
        trackCount: r.track_count,
        completedCount: r.completed_count ?? 0,
        shelf: r.shelf,
        finishedAt: r.finished_at,
        totalDurationMs: r.total_duration_ms,
        coverUrl: coverUrl(covers.get(r.id)),
        listening: p
          ? {
            trackId: p.track_id,
            trackTitle: p.track_title,
            trackNumber: p.track_number,
            trackDurationMs: p.duration_ms,
            positionMs: p.position_ms,
            updatedAt: p.updated_at,
            ...listeningProgress({ kind: shows.has(r.id) ? "podcast" : "book", beforeMs: p.before_ms, positionMs: p.position_ms, trackDurationMs: p.duration_ms, totalDurationMs: r.total_duration_ms }),
          }
          : null,
      };
    })
    .sort((x, y) => {
      if (x.shelf !== y.shelf) return shelfRank(x.shelf) - shelfRank(y.shelf);
      if (x.shelf === "listened" && x.finishedAt !== y.finishedAt) {
        if (!x.finishedAt) return 1;
        if (!y.finishedAt) return -1;
        return x.finishedAt < y.finishedAt ? 1 : -1;
      }
      return x.id - y.id;
    });
}

const mapTrack = (r: TrackRow): Track => ({ id: r.id, index: r.sort_index, filename: r.filename, title: r.title, durationMs: r.duration_ms, status: r.status, wordCount: r.word_count, sizeBytes: r.size_bytes });

export async function getBook(d: Db, bookId: number): Promise<Book | null> {
  const a = abDb();
  const [book, tracks] = await a.batch([
    a.prepare("SELECT id, slug, title, author, audio_path, shelf, finished_at FROM books WHERE id = ? AND is_available = 1").bind(bookId),
    a.prepare("SELECT id, sort_index, filename, title, duration_ms, status, word_count, size_bytes FROM tracks WHERE book_id = ? AND is_available = 1 ORDER BY sort_index, id").bind(bookId),
  ]);
  const b = (book.results as BookRow[])[0];
  if (!b) return null;
  const [covers, shows] = await Promise.all([coverKeys(d, [b.id]), podcastIds(d)]);
  return {
    id: b.id,
    kind: shows.has(b.id) ? "podcast" : "book",
    slug: b.slug,
    title: b.title,
    author: b.author,
    shelf: b.shelf,
    finishedAt: b.finished_at,
    tracks: (tracks.results as TrackRow[]).map(mapTrack),
    coverUrl: coverUrl(covers.get(b.id)),
  };
}

export type TrackRef = { id: number; book_id: number; audio_key: string; title: string; duration_ms: number; book_title: string; book_slug: string };

/** An available track of an available book, or null. */
export const getTrack = (trackId: number) =>
  abDb()
    .prepare(
      `SELECT t.id, t.book_id, t.audio_key, t.title, t.duration_ms, b.title AS book_title, b.slug AS book_slug FROM tracks t JOIN books b ON b.id = t.book_id
      WHERE t.id = ? AND t.is_available = 1 AND b.is_available = 1`,
    )
    .bind(trackId)
    .first<TrackRef>();

/** Sentences with their words, in order; words without a sentence are dropped. Null for an unknown track. */
export async function getTranscript(trackId: number): Promise<{ sentences: Sentence[] } | null> {
  const a = abDb();
  const [track, sentences, words] = await a.batch([
    a.prepare("SELECT id FROM tracks WHERE id = ?").bind(trackId),
    a.prepare("SELECT id, sentence_index, text, start_ms, end_ms, speaker FROM sentences WHERE track_id = ? ORDER BY sentence_index").bind(trackId),
    a.prepare("SELECT id, sentence_id, word_index, text, start_ms, end_ms, confidence, speaker FROM words WHERE track_id = ? ORDER BY word_index").bind(trackId),
  ]);
  if (!track.results.length) return null;
  const bySentence = new Map<number, Word[]>();
  for (const w of words.results as WordRow[]) {
    if (w.sentence_id == null) continue;
    const list = bySentence.get(w.sentence_id) ?? [];
    list.push({ id: w.id, sentenceId: w.sentence_id, index: w.word_index, text: w.text, startMs: w.start_ms, endMs: w.end_ms, confidence: w.confidence, speaker: w.speaker });
    bySentence.set(w.sentence_id, list);
  }
  return {
    sentences: (sentences.results as SentenceRow[]).map((s) => ({
      id: s.id,
      index: s.sentence_index,
      text: s.text,
      startMs: s.start_ms,
      endMs: s.end_ms,
      speaker: s.speaker,
      words: bySentence.get(s.id) ?? [],
    })),
  };
}

/** English per sentence index for one track (Tango's listen_translations). */
export async function translationsOf(d: Db, trackId: number): Promise<Record<number, string>> {
  const rows = await d.select({ i: listenTranslations.sentenceIndex, en: listenTranslations.en }).from(listenTranslations).where(sql`${listenTranslations.trackId} = ${trackId}`);
  return Object.fromEntries(rows.map((r) => [r.i, r.en]));
}

/** Of these word texts, the ones that are already a live Tango note's word_form. One query (json_each), so it is cheap
 *  for a chapter's few hundred distinct words. Exact surface match only: a conjugated form (流れ込んで) does not match its
 *  dictionary-form note (流れ込む). */
export async function knownWords(d: Db, words: string[]): Promise<string[]> {
  const distinct = [...new Set(words.filter(hasKanji))];
  if (!distinct.length) return [];
  const rows = await d
    .select({ w: notes.wordForm })
    .from(notes)
    .where(and(isNull(notes.deletedAt), sql`${notes.wordForm} IN (SELECT value FROM json_each(${JSON.stringify(distinct)}))`));
  return [...new Set(rows.map((r) => r.w))];
}

/** Everything the player needs for one chapter, or null for an unknown track. */
export async function transcriptView(d: Db, trackId: number): Promise<TranscriptResponse | null> {
  const [transcript, highlights, translations] = await Promise.all([getTranscript(trackId), highlightMarks(d, trackId), translationsOf(d, trackId)]);
  if (!transcript) return null;
  const [known, furigana] = await Promise.all([
    knownWords(d, transcript.sentences.flatMap((s) => s.words.map((w) => w.text))),
    furiganaOf(d, trackId, transcript.sentences),
  ]);
  return { trackId, sentences: transcript.sentences, highlights, translations, known, furigana };
}

const mapProgress = (r: ProgressRow): PlaybackProgress => ({ bookId: r.book_id, trackId: r.track_id, positionMs: r.position_ms, playbackRate: r.playback_rate, updatedAt: r.updated_at });
const PROGRESS_COLS = "SELECT book_id, track_id, position_ms, playback_rate, updated_at FROM track_playback_progress";

/** That track (both ids), the latest in a book (bookId only), or the latest overall (neither). */
export async function loadProgress(filter: { bookId?: number; trackId?: number } = {}): Promise<PlaybackProgress | null> {
  const where: string[] = [];
  const binds: number[] = [];
  for (const [col, v] of [["book_id", filter.bookId], ["track_id", filter.trackId]] as const) {
    if (v === undefined) continue;
    where.push(`${col} = ?`);
    binds.push(v);
  }
  const row = await abDb()
    .prepare(`${PROGRESS_COLS}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at DESC, rowid DESC LIMIT 1`)
    .bind(...binds)
    .first<ProgressRow>();
  return row ? mapProgress(row) : null;
}

/** The same upsert the earlier audiobook app does, so both apps resume from the same place. `at`: when the learner was there (ms), for
 *  a place saved without signal and sent later; it never replaces a newer one. */
export async function saveProgress(input: { bookId: number; trackId: number; positionMs: number; playbackRate: number; at?: number }): Promise<PlaybackProgress> {
  const now = Date.now();
  const track = await getTrack(input.trackId);
  if (!track || track.book_id !== input.bookId) throw new HttpError(400, "Track does not belong to this book");
  const row = await abDb()
    .prepare(
      `INSERT INTO track_playback_progress (track_id, book_id, position_ms, playback_rate, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (track_id) DO UPDATE SET book_id = excluded.book_id, position_ms = excluded.position_ms,
        playback_rate = excluded.playback_rate, updated_at = excluded.updated_at WHERE excluded.updated_at >= updated_at
      RETURNING book_id, track_id, position_ms, playback_rate, updated_at`,
    )
    .bind(input.trackId, input.bookId, input.positionMs, input.playbackRate, new Date(Math.min(input.at ?? now, now)).toISOString().slice(0, 19).replace("T", " "))
    .first<ProgressRow>();
  return row ? mapProgress(row) : (await loadProgress({ trackId: input.trackId }))!;
}

export interface RecentListening {
  bookId: number; bookSlug: string; bookTitle: string; shelf: BookShelf; trackId: number; trackIndex: number; trackTitle: string;
  trackDurationMs: number; trackCount: number; positionMs: number; playbackRate: number; updatedAt: string;
}
type RecentRow = {
  book_id: number; book_slug: string; book_title: string; shelf: BookShelf; track_id: number; track_index: number;
  track_title: string; duration_ms: number; track_count: number; position_ms: number; playback_rate: number; updated_at: string;
};

/** The latest saved position of each book, most recently listened first. */
export async function recentListening(limit = 100): Promise<RecentListening[]> {
  const { results } = await abDb()
    .prepare(
      `SELECT p.book_id, b.slug AS book_slug, b.title AS book_title, b.shelf, p.track_id, t.sort_index AS track_index, t.title AS track_title,
        t.duration_ms, (SELECT COUNT(*) FROM tracks x WHERE x.book_id = b.id AND x.is_available = 1) AS track_count,
        p.position_ms, p.playback_rate, p.updated_at
      FROM track_playback_progress p JOIN books b ON b.id = p.book_id JOIN tracks t ON t.id = p.track_id
      WHERE p.rowid = (SELECT q.rowid FROM track_playback_progress q WHERE q.book_id = p.book_id ORDER BY q.updated_at DESC, q.rowid DESC LIMIT 1)
      ORDER BY p.updated_at DESC, p.rowid DESC LIMIT ?`,
    )
    .bind(limit)
    .all<RecentRow>();
  return results.map((r) => ({
    bookId: r.book_id, bookSlug: r.book_slug, bookTitle: r.book_title, shelf: r.shelf, trackId: r.track_id, trackIndex: r.track_index,
    trackTitle: r.track_title, trackDurationMs: r.duration_ms, trackCount: r.track_count, positionMs: r.position_ms, playbackRate: r.playback_rate,
    updatedAt: r.updated_at,
  }));
}

export interface TranscriptMatch {
  bookId: number; bookTitle: string; trackId: number; trackIndex: number; trackTitle: string; sentenceId: number; sentenceIndex: number;
  text: string; startMs: number; endMs: number; speaker: string | null; url: string;
}
type MatchRow = {
  book_id: number; book_title: string; track_id: number; track_index: number; track_title: string; sentence_id: number;
  sentence_index: number; text: string; start_ms: number; end_ms: number; speaker: string | null;
};

/** Sentences containing `q` (substring) across available tracks, in reading order, with the total match count. */
export async function searchTranscripts(f: { q: string; bookId?: number; limit?: number; offset?: number }): Promise<{ total: number; matches: TranscriptMatch[] }> {
  const where = ["s.text LIKE ? ESCAPE '\\'", "t.is_available = 1"];
  const binds: (string | number)[] = [`%${likeEscape(f.q)}%`];
  if (f.bookId !== undefined) {
    where.push("t.book_id = ?");
    binds.push(f.bookId);
  }
  const from = `FROM sentences s JOIN tracks t ON t.id = s.track_id JOIN books b ON b.id = t.book_id WHERE ${where.join(" AND ")}`;
  const a = abDb();
  const [rows, total] = await a.batch([
    a
      .prepare(
        `SELECT b.id AS book_id, b.title AS book_title, t.id AS track_id, t.sort_index AS track_index, t.title AS track_title, s.id AS sentence_id,
          s.sentence_index, s.text, s.start_ms, s.end_ms, s.speaker ${from} ORDER BY b.id, t.sort_index, s.sentence_index LIMIT ? OFFSET ?`,
      )
      .bind(...binds, Math.min(Math.max(f.limit ?? 50, 1), 500), Math.max(f.offset ?? 0, 0)),
    a.prepare(`SELECT COUNT(*) AS n ${from}`).bind(...binds),
  ]);
  return {
    total: (total.results as { n: number }[])[0].n,
    matches: (rows.results as MatchRow[]).map((r) => ({
      bookId: r.book_id, bookTitle: r.book_title, trackId: r.track_id, trackIndex: r.track_index, trackTitle: r.track_title, sentenceId: r.sentence_id,
      sentenceIndex: r.sentence_index, text: r.text, startMs: r.start_ms, endMs: r.end_ms, speaker: r.speaker, url: playerUrl(r.book_id, r.track_id, r.start_ms),
    })),
  };
}

// Book management reads for the MCP and the admin routes (the earlier audiobook app's library.ts / admin.ts reads; the writes
// are in ./ingest.ts).

export interface ManagedBook {
  id: number; slug: string; title: string; author: string | null; shelf: BookShelf; finished_at: string | null; audio_path: string;
  is_available: boolean; created_at: string; updated_at: string; track_count: number; uploaded_count: number; completed_count: number;
}
type ManagedBookRow = Omit<ManagedBook, "is_available"> & { is_available: number };
const MANAGED_SELECT = `SELECT b.id, b.slug, b.title, b.author, b.shelf, b.finished_at, b.audio_path, b.is_available, b.created_at, b.updated_at,
    COUNT(t.id) AS track_count, COALESCE(SUM(t.uploaded), 0) AS uploaded_count, COALESCE(SUM(t.status = 'completed'), 0) AS completed_count
  FROM books b LEFT JOIN tracks t ON t.book_id = b.id`;
const mapManaged = (r: ManagedBookRow): ManagedBook => ({ ...r, is_available: Boolean(r.is_available) });

/** Every book, available or not, by id. */
export async function listManagedBooks(): Promise<ManagedBook[]> {
  return (await abDb().prepare(`${MANAGED_SELECT} GROUP BY b.id ORDER BY b.id`).all<ManagedBookRow>()).results.map(mapManaged);
}

export async function getManagedBook(bookId: number): Promise<ManagedBook | null> {
  const row = await abDb().prepare(`${MANAGED_SELECT} WHERE b.id = ? GROUP BY b.id`).bind(bookId).first<ManagedBookRow>();
  return row ? mapManaged(row) : null;
}

/** A book by id (number) or slug (string; an all-digit string falls back to the id). */
export async function resolveBook(ref: number | string): Promise<ManagedBook | null> {
  if (typeof ref === "number") return getManagedBook(ref);
  const row = await abDb().prepare("SELECT id FROM books WHERE slug = ?").bind(ref).first<{ id: number }>();
  if (row) return getManagedBook(row.id);
  return /^\d+$/.test(ref) ? getManagedBook(Number(ref)) : null;
}

export interface AdminTrack {
  id: number; bookId: number; bookSlug: string; bookTitle: string; index: number; filename: string; title: string; fileRelPath: string;
  audioKey: string; durationMs: number; sizeBytes: number; uploaded: boolean; isAvailable: boolean; status: TrackStatus;
  assemblyTranscriptId: string | null; error: string | null; wordCount: number; segmentationVersion: number;
}
export type AdminTrackRow = {
  id: number; book_id: number; book_slug: string; book_title: string; sort_index: number; filename: string; title: string; file_rel_path: string;
  audio_key: string; duration_ms: number; size_bytes: number; uploaded: number; is_available: number; status: TrackStatus;
  assembly_transcript_id: string | null; error: string | null; word_count: number; segmentation_version: number;
};
export const ADMIN_SELECT = `SELECT t.id, t.book_id, b.slug AS book_slug, b.title AS book_title, t.sort_index, t.filename, t.title,
  t.file_rel_path, t.audio_key, t.duration_ms, t.size_bytes, t.uploaded, t.is_available, t.status, t.assembly_transcript_id, t.error, t.word_count, t.segmentation_version
  FROM tracks t JOIN books b ON b.id = t.book_id`;
export const mapAdminTrack = (r: AdminTrackRow): AdminTrack => ({
  id: r.id, bookId: r.book_id, bookSlug: r.book_slug, bookTitle: r.book_title, index: r.sort_index, filename: r.filename, title: r.title,
  fileRelPath: r.file_rel_path, audioKey: r.audio_key, durationMs: r.duration_ms, sizeBytes: r.size_bytes, uploaded: Boolean(r.uploaded),
  isAvailable: Boolean(r.is_available), status: r.status, assemblyTranscriptId: r.assembly_transcript_id, error: r.error, wordCount: r.word_count,
  segmentationVersion: r.segmentation_version,
});

/** Every track of a book, available or not, by position. */
export async function listBookTracks(bookId: number): Promise<AdminTrack[]> {
  return (await abDb().prepare(`${ADMIN_SELECT} WHERE t.book_id = ? ORDER BY t.sort_index`).bind(bookId).all<AdminTrackRow>()).results.map(mapAdminTrack);
}

export async function getAdminTrack(trackId: number): Promise<AdminTrack | null> {
  const row = await abDb().prepare(`${ADMIN_SELECT} WHERE t.id = ?`).bind(trackId).first<AdminTrackRow>();
  return row ? mapAdminTrack(row) : null;
}
