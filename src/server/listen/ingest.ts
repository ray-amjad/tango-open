import { TZ_OFFSET_MS } from "@/lib/time";
import { inArray } from "drizzle-orm";
import { z } from "zod";
import { listenBooks, listenCards, listenFurigana, listenTranslations, podcastEpisodes, podcasts } from "@/db/schema";
import { BOOK_SHELVES, TRACK_STATUSES, type BookShelf, type TrackStatus } from "@/lib/listen";
import { env, type Db } from "../env";
import { retireHeardBook } from "../heard";
import { HttpError } from "../errors";
import { ADMIN_SELECT, getAdminTrack, getManagedBook, mapAdminTrack, type AdminTrack, type AdminTrackRow, type ManagedBook } from "./books";
import { abDb, abMedia } from "./env";
import { interpolatedWords } from "./segmentation";
import { createUploadUrl, MAX_UPLOAD_BYTES, NO_UPLOAD } from "./uploads";

// Book ingest, ported from the earlier audiobook app's src/server/library.ts and admin.ts: create,
// update and delete books, add chapters (tracks + upload URLs), confirm uploads, track status and transcripts. Same SQL
// against the same tables and the same audio/<slug>/<filename> keys in AUDIOBOOKS_MEDIA. Shared by the
// /api/admin routes (src/worker/ingest.ts) and the MCP tools (./mcp.ts). Shapes are snake_case so the same zod shapes
// serve both; the MCP tools add book_id / track_id where the HTTP routes take it from the path.

/** The transcript segmentation transcripts are written with. */
export const SEGMENTATION_VERSION = 4;

// --- The reading board's rules (the earlier audiobook app's src/shared/board.ts) ---

/** Today (or `at`) as YYYY-MM-DD in the learner's time zone: the finish date a book gets when it lands in listened. */
export const tokyoDate = (at: Date = new Date()) =>
  new Date(Number(at) + TZ_OFFSET_MS).toISOString().slice(0, 10);

/** A real calendar date in YYYY-MM-DD (rejects 2026-02-30). */
export function isIsoDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** The finish date after a shelf change when the caller didn't send one: moving into listened stamps today (Tokyo),
 *  staying in listened keeps the date, moving anywhere else clears it. */
export function finishedAfterMove(from: BookShelf, to: BookShelf, current: string | null, today = tokyoDate()): string | null {
  if (to !== "listened") return null;
  return from === "listened" ? current : today;
}

// --- Bulk SQL (the earlier audiobook app's src/server/sql.ts) ---

const CHUNK = 400;
const chunks = <T>(rows: T[], size = CHUNK): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
};
/** json_extract of one field of the current json_each row. */
const j = (field: string) => `json_extract(value, '$.${field}')`;

// --- Shapes ---

export interface BookCreateInput { slug: string; title: string; author?: string | null; shelf: BookShelf; finished_at?: string | null; audio_path?: string }
export type BookUpdateInput = Partial<Omit<BookCreateInput, "slug">>;
export interface ChapterInput { filename: string; title: string; duration_ms: number; size_bytes: number; sort_index?: number; file_rel_path?: string }
export interface TrackStatusInput { status: TrackStatus; error?: string | null; assembly_transcript_id?: string | null }

const date = z.string().refine(isIsoDate, "use a real date as YYYY-MM-DD");
const folderName = (what: string) =>
  z.string().trim().min(1).max(255).refine((s) => !/[/\\]/.test(s) && s !== "." && s !== "..", `${what} must be a single folder/file name (no slashes)`);
// Scripts on the learner's computer may open these paths, so they must stay inside audiobooks/.
export const isLibraryPath = (p: string) => {
  const parts = p.split("/");
  return parts.length > 1 && parts[0] === "audiobooks" && !/[\\\0]/.test(p) && parts.every((s) => s && s !== "." && s !== "..");
};
const libraryPath = (what: string) =>
  z.string().trim().min(1).max(1000).refine(isLibraryPath, `${what} must be a relative path under audiobooks/ (no leading /, backslashes, "." or ".." segments)`);

export const createBookShape = {
  slug: folderName("slug").describe("Book folder name; also the R2 prefix audio/<slug>/"),
  title: z.string().trim().min(1).max(500),
  author: z.string().trim().max(500).nullable().optional(),
  shelf: z.enum(BOOK_SHELVES),
  finished_at: date.nullable().optional().describe("YYYY-MM-DD, for listened books"),
  audio_path: libraryPath("audio_path").optional().describe("Local folder under audiobooks/, relative to the repo root; default audiobooks/<shelf>/<slug>"),
};
export const createBookSchema = z.object(createBookShape) satisfies z.ZodType<BookCreateInput>;

export const updateBookShape = {
  title: createBookShape.title.optional(),
  author: createBookShape.author,
  shelf: createBookShape.shelf.optional(),
  finished_at: createBookShape.finished_at,
  audio_path: createBookShape.audio_path,
};
export const updateBookSchema = z.object(updateBookShape) satisfies z.ZodType<BookUpdateInput>;

export const deleteBookShape = { confirm: z.literal(true).describe("Must be true: deletes every row and R2 object of the book") };
export const deleteBookSchema = z.object(deleteBookShape);

export const chapterSchema = z.object({
  filename: folderName("filename"),
  title: z.string().trim().min(1).max(500),
  duration_ms: z.number().int().min(0),
  size_bytes: z.number().int().positive().max(MAX_UPLOAD_BYTES),
  sort_index: z.number().int().min(0).optional(),
  file_rel_path: libraryPath("file_rel_path").optional(),
}) satisfies z.ZodType<ChapterInput>;
export const addChaptersShape = { chapters: z.array(chapterSchema).min(1).max(500) };
export const addChaptersSchema = z.object(addChaptersShape);

export const confirmChaptersShape = { track_ids: z.array(z.number().int().positive()).max(500).optional().describe("Default: every track of the book not yet confirmed") };
export const confirmChaptersSchema = z.object(confirmChaptersShape);

const ms = z.number().int().min(0);

export const trackStatusShape = {
  status: z.enum(TRACK_STATUSES),
  error: z.string().max(4000).nullable().optional(),
  assembly_transcript_id: z.string().max(200).nullable().optional(),
};
export const trackStatusSchema = z.object(trackStatusShape) satisfies z.ZodType<TrackStatusInput>;

const ordered = (s: { start_ms: number; end_ms: number }) => s.end_ms >= s.start_ms;
const orderedMessage = { message: "end_ms must be >= start_ms", path: ["end_ms"] };

const transcriptWordSchema = z
  .object({ text: z.string().min(1), start_ms: ms, end_ms: ms, confidence: z.number().optional(), speaker: z.string().nullable().optional() })
  .refine(ordered, orderedMessage);

const transcriptSentenceSchema = z
  .object({ text: z.string().trim().min(1), start_ms: ms, end_ms: ms, speaker: z.string().nullable().optional(), words: z.array(transcriptWordSchema).default([]) })
  .refine(ordered, orderedMessage)
  .superRefine((s, ctx) => {
    const i = s.words.findIndex((w) => w.start_ms < s.start_ms || w.end_ms > s.end_ms);
    if (i >= 0) ctx.addIssue({ code: "custom", message: `word ${i} lies outside the sentence's [start_ms, end_ms]`, path: ["words", i] });
  });

export const transcriptShape = {
  sentences: z.array(transcriptSentenceSchema).max(50_000),
  segmentation_version: z.number().int().min(0).optional(),
};
export const transcriptSchema = z.object(transcriptShape);
export type TranscriptInput = z.output<typeof transcriptSchema>;

export const defaultAudioPath = (shelf: BookShelf, slug: string) => (shelf === "library" ? `audiobooks/${slug}` : `audiobooks/${shelf}/${slug}`);
export const audioKey = (slug: string, filename: string) => `audio/${slug}/${filename}`;

// --- Books ---

async function requireBook(bookId: number) {
  const book = await abDb().prepare("SELECT id, slug, audio_path FROM books WHERE id = ?").bind(bookId).first<{ id: number; slug: string; audio_path: string }>();
  if (!book) throw new HttpError(404, `No book with id ${bookId}`);
  return book;
}

/** 409 if the slug exists: use updateBook for that. D1 can hand out a deleted book's id again, so any
 *  Tango rows still keyed by it (cover, card links) are cleared before the book is returned. */
export async function createBook(d: Db, input: BookCreateInput): Promise<ManagedBook> {
  const a = abDb();
  const existing = await a.prepare("SELECT id FROM books WHERE slug = ?").bind(input.slug).first<{ id: number }>();
  if (existing) throw new HttpError(409, `A book with slug "${input.slug}" already exists (id ${existing.id}); use update_book`);
  const row = await a
    .prepare("INSERT INTO books (slug, title, author, audio_path, shelf, finished_at, is_available) VALUES (?, ?, ?, ?, ?, ?, 1) RETURNING id")
    .bind(input.slug, input.title, input.author ?? null, input.audio_path ?? defaultAudioPath(input.shelf, input.slug), input.shelf, input.finished_at ?? null)
    .first<{ id: number }>();
  await forgetBookInTango(d, row!.id, []);
  return (await getManagedBook(row!.id))!;
}

/** Changes only the fields present; null clears author/finished_at. Only listened books carry a finish date: a shelf
 *  change without finished_at stamps today (the learner's date) when the book moves into listened, keeps the date while it
 *  stays there, and clears it when it moves out; a finish date for a book that ends up elsewhere is a 400. */
export async function updateBook(bookId: number, input: BookUpdateInput): Promise<ManagedBook> {
  const fields = { ...input };
  if (!Object.values(fields).some((v) => v !== undefined)) throw new HttpError(400, "Nothing to update: pass title, author, shelf, finished_at or audio_path");
  const a = abDb();
  const current = await a.prepare("SELECT shelf, finished_at FROM books WHERE id = ?").bind(bookId).first<{ shelf: BookShelf; finished_at: string | null }>();
  if (!current) throw new HttpError(404, `No book with id ${bookId}`);
  const shelf = fields.shelf ?? current.shelf;
  if (fields.shelf !== undefined && fields.finished_at === undefined) {
    const next = finishedAfterMove(current.shelf, fields.shelf, current.finished_at, tokyoDate());
    if (next !== current.finished_at) fields.finished_at = next;
  }
  if (shelf !== "listened" && (fields.finished_at ?? null) !== null) {
    throw new HttpError(400, `finished_at is only for listened books (this one would be ${shelf})`);
  }
  const sets: string[] = [];
  const binds: (string | null)[] = [];
  for (const col of ["title", "author", "shelf", "finished_at", "audio_path"] as const) {
    if (fields[col] === undefined) continue;
    sets.push(`${col} = ?`);
    binds.push(fields[col] ?? null);
  }
  const r = await a.prepare(`UPDATE books SET ${sets.join(", ")}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).bind(...binds, bookId).run();
  if (!r.meta.changes) throw new HttpError(404, `No book with id ${bookId}`);
  return (await getManagedBook(bookId))!;
}

export interface DeleteBookResult {
  book_id: number;
  slug: string;
  deleted: { tracks: number; highlights: number; recordings: number; objects: number };
}

/** Deletes the book's R2 objects (audio/<slug>/… and its shadowing takes) first, then Tango's rows for it, so a failed
 *  run can be repeated, then every row: highlights, recordings, progress, tracks (sentences and words cascade), the book. Exactly what the
 *  audiobook app deletes. D1 reuses a deleted book's ids (INTEGER PRIMARY KEY), so Tango's rows keyed
 *  by them go too: the book's cover (listen_books and its object), its tracks' translations and its highlights' card
 *  links (listen_cards). The Tango notes and cards made from its highlights stay: they are the learner's cards now. */
export async function deleteBook(d: Db, bookId: number): Promise<DeleteBookResult> {
  const a = abDb();
  const book = await requireBook(bookId);
  const [recordings, trackRows] = await a.batch([
    a.prepare("SELECT r.r2_key FROM shadowing_recordings r JOIN tracks t ON t.id = r.track_id WHERE t.book_id = ?").bind(bookId),
    a.prepare("SELECT id FROM tracks WHERE book_id = ?").bind(bookId),
  ]);
  const trackIds = (trackRows.results as { id: number }[]).map((t) => t.id);
  const keys = new Set((recordings.results as { r2_key: string }[]).map((r) => r.r2_key));
  let cursor: string | undefined;
  do {
    const page = await abMedia().list({ prefix: `audio/${book.slug}/`, cursor });
    for (const o of page.objects) keys.add(o.key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  for (const batch of chunks([...keys], 1000)) await abMedia().delete(batch);
  // Tango's rows are swept twice. Before the audiobooks rows go, so a failed sweep leaves the book in place and the call
  // can be repeated; and again after, for a cover or translation written by a concurrent set_book_cover /
  // put_translations in between (once the book and tracks are gone those writes refuse them). createBook also clears
  // a reissued id's Tango rows, in case the second sweep itself fails.
  await forgetBookInTango(d, bookId, trackIds);

  const inBook = "SELECT id FROM tracks WHERE book_id = ?1";
  const [highlights, recs] = await a.batch([
    a.prepare("DELETE FROM highlights WHERE book_id = ?1").bind(bookId),
    a.prepare(`DELETE FROM shadowing_recordings WHERE track_id IN (${inBook})`).bind(bookId),
    a.prepare("DELETE FROM track_playback_progress WHERE book_id = ?1").bind(bookId),
    a.prepare("DELETE FROM tracks WHERE book_id = ?1").bind(bookId),
    a.prepare("DELETE FROM books WHERE id = ?1").bind(bookId),
  ]);
  await forgetBookInTango(d, bookId, trackIds);
  return {
    book_id: bookId,
    slug: book.slug,
    deleted: { tracks: trackIds.length, highlights: highlights.meta.changes, recordings: recs.meta.changes, objects: keys.size },
  };
}

/** Tango's own rows for a deleted book: cover (row and objects under covers/<id>/), translations, card links. */
async function forgetBookInTango(d: Db, bookId: number, trackIds: number[]) {
  const { MEDIA } = env();
  const covers: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await MEDIA.list({ prefix: `covers/${bookId}/`, cursor });
    covers.push(...page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  for (const batch of chunks(covers, 1000)) await MEDIA.delete(batch);
  await d.delete(listenBooks).where(inArray(listenBooks.bookId, [bookId]));
  await d.delete(listenCards).where(inArray(listenCards.bookId, [bookId]));
  await retireHeardBook(d, bookId);
  // A podcast show goes whole, with its list of episodes (what it cost this month stays counted).
  await d.delete(podcastEpisodes).where(inArray(podcastEpisodes.bookId, [bookId]));
  await d.delete(podcasts).where(inArray(podcasts.bookId, [bookId]));
  for (const ids of chunks(trackIds, 90)) {
    await d.delete(listenTranslations).where(inArray(listenTranslations.trackId, ids));
    await d.delete(listenFurigana).where(inArray(listenFurigana.trackId, ids));
  }
}

// --- Chapters ---

export interface ChapterUpload {
  track_id: number; filename: string; key: string; uploaded: boolean;
  upload_url: string | null; method: "PUT"; headers: Record<string, string>; expires_at: string | null;
}
export interface AddChaptersResult { book_id: number; chapters: ChapterUpload[] }
export interface ConfirmChaptersResult {
  book_id: number;
  confirmed: { track_id: number; key: string; size_bytes: number }[];
  missing: { track_id: number; key: string | null; reason: string }[];
}

type ExistingTrack = { id: number; filename: string; sort_index: number; size_bytes: number; uploaded: number; is_available: number };

/** Upserts tracks by filename and returns an upload URL per chapter. New or changed (size differs, never confirmed)
 *  tracks stay unavailable until confirmChapters finds the object; an already confirmed track of the same size keeps
 *  playing and comes back with uploaded: true and no URL. Status and transcripts are never touched. `base` is the
 *  origin upload URLs point at (uploads.ts uploadBase). */
export async function addChapters(bookId: number, chapters: ChapterInput[], base: string): Promise<AddChaptersResult> {
  const a = abDb();
  const book = await requireBook(bookId);
  const dupes = chapters.map((c) => c.filename).filter((f, i, all) => all.indexOf(f) !== i);
  if (dupes.length) throw new HttpError(400, `Duplicate filenames: ${[...new Set(dupes)].join(", ")}`);
  const existing = (await a.prepare("SELECT id, filename, sort_index, size_bytes, uploaded, is_available FROM tracks WHERE book_id = ?").bind(bookId).all<ExistingTrack>()).results;
  const byName = new Map(existing.map((t) => [t.filename, t]));
  let next = Math.max(-1, ...existing.map((t) => t.sort_index)) + 1;
  const rows = chapters.map((c) => {
    const old = byName.get(c.filename);
    const keep = Boolean(old?.uploaded && old.size_bytes === c.size_bytes);
    return {
      filename: c.filename,
      title: c.title,
      durationMs: c.duration_ms,
      sizeBytes: c.size_bytes,
      sortIndex: c.sort_index ?? old?.sort_index ?? next++,
      key: audioKey(book.slug, c.filename),
      fileRelPath: c.file_rel_path ?? `${book.audio_path}/${c.filename}`,
      uploaded: keep ? 1 : 0,
      available: keep ? old!.is_available : 0,
    };
  });
  await a.batch(
    chunks(rows).map((rs) =>
      a
        .prepare(
          `INSERT INTO tracks (book_id, sort_index, filename, title, duration_ms, audio_key, file_rel_path, size_bytes, uploaded, is_available)
          SELECT ?1, ${j("sortIndex")}, ${j("filename")}, ${j("title")}, ${j("durationMs")}, ${j("key")}, ${j("fileRelPath")}, ${j("sizeBytes")},
            ${j("uploaded")}, ${j("available")}
          FROM json_each(?2) WHERE true
          ON CONFLICT (book_id, filename) DO UPDATE SET sort_index = excluded.sort_index, title = excluded.title,
            duration_ms = excluded.duration_ms, audio_key = excluded.audio_key, file_rel_path = excluded.file_rel_path,
            size_bytes = excluded.size_bytes, uploaded = excluded.uploaded, is_available = excluded.is_available, updated_at = CURRENT_TIMESTAMP`,
        )
        .bind(bookId, JSON.stringify(rs)),
    ),
  );
  const ids = new Map(
    (await a.prepare("SELECT id, filename FROM tracks WHERE book_id = ?").bind(bookId).all<{ id: number; filename: string }>()).results.map((t) => [t.filename, t.id]),
  );
  return {
    book_id: bookId,
    chapters: await Promise.all(
      rows.map(async (r) => ({
        track_id: ids.get(r.filename)!, filename: r.filename, key: r.key, uploaded: Boolean(r.uploaded),
        ...(r.uploaded ? NO_UPLOAD : await createUploadUrl(r.key, r.sizeBytes, base)),
      })),
    ),
  };
}

type ConfirmTrack = { id: number; audio_key: string; size_bytes: number };

/** HEADs each track's object in R2; a present object of the expected size marks the track uploaded and available. */
export async function confirmChapters(bookId: number, trackIds?: number[]): Promise<ConfirmChaptersResult> {
  const a = abDb();
  await requireBook(bookId);
  const tracks = (
    await a.prepare(`SELECT id, audio_key, size_bytes FROM tracks WHERE book_id = ?${trackIds?.length ? "" : " AND uploaded = 0"} ORDER BY sort_index`).bind(bookId).all<ConfirmTrack>()
  ).results;
  const wanted = trackIds?.length ? tracks.filter((t) => trackIds.includes(t.id)) : tracks;
  const missing: ConfirmChaptersResult["missing"] = (trackIds ?? [])
    .filter((id) => !tracks.some((t) => t.id === id))
    .map((id) => ({ track_id: id, key: null, reason: "not a track of this book" }));
  const confirmed: ConfirmChaptersResult["confirmed"] = [];
  await Promise.all(
    wanted.map(async (t) => {
      const head = await abMedia().head(t.audio_key);
      if (!head) missing.push({ track_id: t.id, key: t.audio_key, reason: "not in R2" });
      else if (head.size !== t.size_bytes) missing.push({ track_id: t.id, key: t.audio_key, reason: `R2 has ${head.size} bytes, expected ${t.size_bytes}` });
      else confirmed.push({ track_id: t.id, key: t.audio_key, size_bytes: head.size });
    }),
  );
  if (confirmed.length) {
    await a.batch([
      a
        .prepare("UPDATE tracks SET uploaded = 1, is_available = 1, updated_at = CURRENT_TIMESTAMP WHERE book_id = ? AND id IN (SELECT value FROM json_each(?))")
        .bind(bookId, JSON.stringify(confirmed.map((c) => c.track_id))),
      a.prepare("UPDATE books SET is_available = 1 WHERE id = ? AND is_available = 0").bind(bookId),
    ]);
  }
  const order = (id: number) => tracks.findIndex((t) => t.id === id);
  confirmed.sort((x, y) => order(x.track_id) - order(y.track_id));
  return { book_id: bookId, confirmed, missing };
}

// --- Tracks: status and transcripts ---

/** "pending,error" → statuses (default: everything but completed); unknown names are a 400 that lists the valid ones. */
export function parseStatuses(value: string | undefined): TrackStatus[] {
  if (!value) return TRACK_STATUSES.filter((s) => s !== "completed");
  const list = value.split(",").map((s) => s.trim()).filter(Boolean);
  const bad = list.filter((s) => !(TRACK_STATUSES as readonly string[]).includes(s));
  if (bad.length || !list.length) throw new HttpError(400, `status must be a comma list of ${TRACK_STATUSES.join(", ")}`);
  return list as TrackStatus[];
}

/** Available tracks in the given statuses, by book then position. */
export async function listAdminTracks(filter: { statuses: TrackStatus[]; bookId?: number; limit?: number; notBooks?: number[] }): Promise<AdminTrack[]> {
  const binds: (string | number)[] = [...filter.statuses];
  let q = `${ADMIN_SELECT} WHERE t.is_available = 1 AND b.is_available = 1 AND t.status IN (${filter.statuses.map(() => "?").join(", ")})`;
  if (filter.bookId !== undefined) {
    q += " AND t.book_id = ?";
    binds.push(filter.bookId);
  }
  if (filter.notBooks?.length) {
    q += " AND t.book_id NOT IN (SELECT value FROM json_each(?))";
    binds.push(JSON.stringify(filter.notBooks));
  }
  q += " ORDER BY t.book_id, t.sort_index";
  if (filter.limit !== undefined) {
    q += " LIMIT ?";
    binds.push(filter.limit);
  }
  return (await abDb().prepare(q).bind(...binds).all<AdminTrackRow>()).results.map(mapAdminTrack);
}

/** Sets status; error and assembly_transcript_id change only when present in the input. */
export async function setTrackStatus(trackId: number, input: TrackStatusInput): Promise<AdminTrack | null> {
  const sets = ["status = ?"];
  const binds: (string | number | null)[] = [input.status];
  for (const col of ["assembly_transcript_id", "error"] as const) {
    if (input[col] === undefined) continue;
    sets.push(`${col} = ?`);
    binds.push(input[col]);
  }
  const r = await abDb()
    .prepare(`UPDATE tracks SET ${sets.join(", ")}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
    .bind(...binds, trackId)
    .run();
  return r.meta.changes ? getAdminTrack(trackId) : null;
}

export interface TranscriptResult { track_id: number; sentence_count: number; word_count: number }

/** Replaces the track's sentences and words and marks it completed, atomically. Words come study-tokenized from the
 *  Mac (MeCab); a sentence sent without words is segmented here (Intl.Segmenter) with timing interpolated per character.
 *  SQLite hands the new rows the old ids again, so highlights are re-pointed by (start, text): a word that no longer
 *  exists gets word_id NULL instead of silently naming a different word. Translations (Tango's listen_translations,
 *  keyed by sentence index) stay; list_untranslated reports those whose Japanese changed as stale. */
export async function putTranscript(trackId: number, input: TranscriptInput): Promise<TranscriptResult | null> {
  const a = abDb();
  if (!(await a.prepare("SELECT id FROM tracks WHERE id = ?").bind(trackId).first())) return null;
  const sentences = input.sentences.map((s, i) => ({ i, text: s.text, start: s.start_ms, end: s.end_ms, speaker: s.speaker ?? null }));
  let wordIndex = 0;
  const words = input.sentences.flatMap((s, si) => {
    const given = s.words.length
      ? s.words.map((w) => ({ text: w.text, start: w.start_ms, end: w.end_ms, confidence: w.confidence ?? null, speaker: w.speaker ?? s.speaker ?? null }))
      : interpolatedWords(s.text, s.start_ms, s.end_ms).map((w) => ({ text: w.text, start: w.start, end: w.end, confidence: null, speaker: s.speaker ?? null }));
    return given.map((w) => ({ i: wordIndex++, s: si, ...w }));
  });
  await a.batch([
    a.prepare("DELETE FROM words WHERE track_id = ?").bind(trackId),
    a.prepare("DELETE FROM sentences WHERE track_id = ?").bind(trackId),
    ...chunks(sentences).map((rows) =>
      a
        .prepare(
          `INSERT INTO sentences (track_id, sentence_index, text, start_ms, end_ms, speaker)
          SELECT ?1, ${j("i")}, ${j("text")}, ${j("start")}, ${j("end")}, ${j("speaker")} FROM json_each(?2)`,
        )
        .bind(trackId, JSON.stringify(rows)),
    ),
    ...chunks(words).map((rows) =>
      a
        .prepare(
          `INSERT INTO words (track_id, sentence_id, word_index, text, start_ms, end_ms, confidence, speaker)
          SELECT ?1, s.id, ${j("i")}, ${j("text")}, ${j("start")}, ${j("end")}, ${j("confidence")}, ${j("speaker")}
          FROM json_each(?2) LEFT JOIN sentences s ON s.track_id = ?1 AND s.sentence_index = ${j("s")}`,
        )
        .bind(trackId, JSON.stringify(rows)),
    ),
    a
      .prepare(
        `UPDATE highlights SET
          word_id = (SELECT w.id FROM words w WHERE w.track_id = highlights.track_id AND w.start_ms = highlights.word_start_ms AND w.text = highlights.word ORDER BY w.word_index LIMIT 1),
          sentence_id = (SELECT s.id FROM sentences s WHERE s.track_id = highlights.track_id AND s.start_ms = highlights.sentence_start_ms ORDER BY s.sentence_index LIMIT 1)
        WHERE track_id = ?`,
      )
      .bind(trackId),
    a
      .prepare("UPDATE tracks SET status = 'completed', error = NULL, word_count = ?, segmentation_version = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .bind(words.length, input.segmentation_version ?? SEGMENTATION_VERSION, trackId),
  ]);
  return { track_id: trackId, sentence_count: sentences.length, word_count: words.length };
}
