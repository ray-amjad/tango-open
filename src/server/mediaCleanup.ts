import { and, asc, eq, gt, inArray, lt, sql } from "drizzle-orm";
import { listenBooks, media, notes, quizItems, recordings, settings, videoCards, videos } from "@/db/schema";
import { HttpError } from "./errors";
import { env, type Db } from "./env";
import { MEDIA_KEY } from "./media";
import { noteMediaKeys } from "./notes";
import { chunk } from "./sql";

// delete_unreferenced_media: when a note's media field is replaced, the old file's media row drops to ref_count 0
// (mediaRefStmts in notes.ts) but the row and the R2 object stay. This removes them, on request only (MCP, never an
// apply_batch op). ref_count is not trusted on its own: every candidate is checked against a live scan of everything
// that can point at a media/ key, and one that is still pointed at is kept and reported, never "repaired" here.

const DAY_MS = 86_400_000;
const PAGE = 1000;
/** R2's delete takes up to 1000 keys per call. */
const R2_DELETE_MAX = 1000;
export const CLEANUP_LIMIT = { min: 1, max: 1000, default: 500 } as const;
const SAMPLE = 20;
const MAX_LISTED = 100;
const MAX_REFERRERS = 5;

/** Any media/ key written anywhere in a text: a superset of what notes' htmlMediaKeys finds (it also catches a key in
 *  JSON, in prose, in a field noteMediaKeys doesn't read). A match that runs on into punctuation ("….mp3.") is also
 *  tried with that trimmed off. Over-matching only keeps a file; under-matching would delete one still in use. */
const LOOSE_KEY = /media\/[A-Za-z0-9._-]+/g;
function looseKeys(text: unknown): string[] {
  if (typeof text !== "string" || !text.includes("media/")) return [];
  const out: string[] = [];
  for (const [m] of text.matchAll(LOOSE_KEY)) {
    out.push(m);
    const trimmed = m.replace(/[._-]+$/, "");
    if (trimmed !== m) out.push(trimmed);
  }
  return out;
}

type Candidate = { key: string; bytes: number; createdAt: number };
type Referrers = Map<string, string[]>;

function addRef(refs: Referrers, key: string, by: string) {
  const list = refs.get(key);
  if (list && list.length < MAX_REFERRERS && !list.includes(by)) list.push(by);
}

/** Every row of `notes`, soft-deleted ones included (they can be restored): the note's own media (noteMediaKeys: the
 *  three key columns, /m/ URLs and [sound:] tags in sentence, explanation, definition, previous_versions) plus any
 *  media/ key written in any of its text columns (english, picture_text, pitch_html, ai_instructions…). */
async function scanNotes(d: Db, refs: Referrers) {
  let after = "";
  for (;;) {
    const page = await d.select().from(notes).where(gt(notes.id, after)).orderBy(asc(notes.id)).limit(PAGE);
    for (const n of page) {
      const by = n.deletedAt ? `note ${n.id} (deleted)` : `note ${n.id}`;
      const keys = noteMediaKeys(n);
      for (const v of Object.values(n)) for (const k of looseKeys(v)) keys.add(k);
      for (const k of keys) if (refs.has(k)) addRef(refs, k, by);
    }
    if (page.length < PAGE) break;
    after = page[page.length - 1].id;
  }
}

/** The other tables whose columns can hold a media/ key. 見る: a video's thumbnail and help track (segment images and
 *  narration) and its staged cards' payloads (create_note fields, HTML included) point at media/ keys WITHOUT counting
 *  them in ref_count, so a Save or a replay would break if one went. Recordings (rec/), Listen covers (covers/) and
 *  video files (video/) use other prefixes; they are scanned anyway, as are quiz texts and settings, because a
 *  scan costs little and a wrong assumption costs a file. Not scanned: mcp_log (a record of past arguments, not a
 *  reference), ai_cache, and tables that hold no free text (cards, reviews, decks…), nor the earlier audiobook app's own D1
 *  (its files live in a different bucket). */
const OTHER_SOURCES = [
  { name: "video", table: videos, id: videos.id, cols: [videos.thumbKey, videos.videoKey, videos.helpJson, videos.transcriptJson] },
  { name: "video_card", table: videoCards, id: videoCards.id, cols: [videoCards.payloadJson] },
  { name: "quiz_item", table: quizItems, id: quizItems.id, cols: [quizItems.question, quizItems.reference, quizItems.keyPointsJson, quizItems.questionEn, quizItems.referenceEn, quizItems.keyPointsEnJson] },
  { name: "recording", table: recordings, id: recordings.id, cols: [recordings.key] },
  { name: "listen_book", table: listenBooks, id: listenBooks.bookId, cols: [listenBooks.coverKey] },
  { name: "setting", table: settings, id: settings.key, cols: [settings.valueJson] },
] as const;

async function scanOthers(d: Db, refs: Referrers) {
  for (const s of OTHER_SOURCES) {
    // Keyed on SQLite's rowid, so one loop pages every table whatever its primary key.
    let after = 0;
    for (;;) {
      const page = await d.all<{ r: number; id: string | number; [c: string]: unknown }>(
        sql`SELECT rowid AS r, ${s.id} AS id, ${sql.join(s.cols.map((c, i) => sql`${c} AS ${sql.identifier(`c${i}`)}`), sql`, `)} FROM ${s.table} WHERE rowid > ${after} ORDER BY rowid LIMIT ${PAGE}`,
      );
      for (const row of page) for (let i = 0; i < s.cols.length; i++) for (const k of looseKeys(row[`c${i}`])) if (refs.has(k)) addRef(refs, k, `${s.name} ${row.id}`);
      if (page.length < PAGE) break;
      after = page[page.length - 1].r;
    }
  }
}

const iso = (ms: number) => new Date(ms).toISOString();
const view = (c: Candidate) => ({ key: c.key, bytes: c.bytes, created_at: iso(c.createdAt) });

export type CleanupOptions = { dryRun: boolean; minAgeDays: number; limit: number };

/** See the module comment and the delete_unreferenced_media tool description. */
export async function deleteUnreferencedMedia(d: Db, o: CleanupOptions, now = Date.now()) {
  const cutoff = now - o.minAgeDays * DAY_MS;
  // Candidates, oldest first: rows of media/ keys at ref_count 0, created before the cutoff. LIKE 'media/%' has no
  // wildcard but the trailing %, and MEDIA_KEY is checked again in JS, so no other prefix can slip through.
  const candidates: Candidate[] = (
    await d
      .select({ key: media.key, bytes: media.bytes, createdAt: media.createdAt })
      .from(media)
      .where(and(eq(media.refCount, 0), lt(media.createdAt, cutoff), sql`${media.key} LIKE 'media/%'`))
      .orderBy(asc(media.createdAt), asc(media.key))
  ).filter((c) => MEDIA_KEY.test(c.key));

  const refs: Referrers = new Map(candidates.map((c) => [c.key, []]));
  if (candidates.length) {
    await scanNotes(d, refs);
    await scanOthers(d, refs);
  }
  const referenced = candidates.filter((c) => refs.get(c.key)!.length);
  const free = candidates.filter((c) => !refs.get(c.key)!.length);
  const batch = free.slice(0, o.limit);
  const stillReferenced = {
    still_referenced: referenced.slice(0, MAX_LISTED).map((c) => ({ ...view(c), referenced_by: refs.get(c.key)! })),
    still_referenced_total: referenced.length,
  };
  const sum = (xs: { bytes: number }[]) => xs.reduce((n, x) => n + x.bytes, 0);

  if (o.dryRun) {
    return {
      dry_run: true,
      min_age_days: o.minAgeDays,
      files: batch.length,
      bytes: sum(batch),
      sample: batch.slice(0, SAMPLE).map(view),
      ...stillReferenced,
      remaining: free.length - batch.length,
      total: { files: free.length, bytes: sum(free) },
    };
  }

  // Order: rows first, then R2 objects. Each media row is deleted only while still at ref_count 0, so a note that
  // started using the key since the scan keeps its row (and its file: it is not in `gone`). Rows before objects
  // because of what a concurrent note write can do in each gap:
  // - Objects first would leave a gap where the row still exists: checkMedia accepts a known row without looking at
  //   R2, so a note saved then would bump ref_count, our guarded DELETE would skip it, and the note would point at a
  //   file that is gone. A crash between the two steps would leave many such rows, each one accepted by later writes.
  // - Rows first: a content-addressed key (media/<sha256>.<ext>, the import) can't be attached at all once its row is
  //   gone ("Unknown media"); an issued key (media/<ULID>.<ext>) can only be attached by a write that HEADs R2 in the
  //   moments before the object goes. That narrow case is detected afterwards (a row is back) and reported in
  //   `re_referenced`. A crash between the steps leaves only R2 objects without a row: storage, not a broken card.
  const gone: Candidate[] = [];
  for (const part of chunk(batch.map((c) => c.key))) {
    const rows = await d
      .delete(media)
      .where(and(inArray(media.key, part), eq(media.refCount, 0)))
      .returning({ key: media.key, bytes: media.bytes, createdAt: media.createdAt });
    gone.push(...rows);
  }
  const goneKeys = new Set(gone.map((c) => c.key));
  const changed = batch.filter((c) => !goneKeys.has(c.key)).map((c) => c.key);
  const keys = [...goneKeys];
  let r2Deleted = 0;
  try {
    for (let i = 0; i < keys.length; i += R2_DELETE_MAX) {
      const part = keys.slice(i, i + R2_DELETE_MAX);
      await env().MEDIA.delete(part);
      r2Deleted += part.length;
    }
  } catch (e) {
    throw new HttpError(
      502,
      `Deleted ${keys.length} media rows but R2 failed after ${r2Deleted} objects (${(e as Error).message}). ` +
        "The rest are R2 objects without a row now: harmless, but this tool only looks at rows, so they stay until removed by hand.",
    );
  }
  const reReferenced: string[] = [];
  for (const part of chunk(keys)) reReferenced.push(...(await d.select({ key: media.key }).from(media).where(inArray(media.key, part))).map((r) => r.key));

  return {
    dry_run: false,
    min_age_days: o.minAgeDays,
    deleted: keys.length,
    bytes: sum(gone),
    sample: gone.slice(0, SAMPLE).map(view),
    ...stillReferenced,
    // Picked but no longer at ref_count 0 when deleting (a note started using it): row and file kept.
    changed_concurrently: changed,
    // Deleted, but a note attached the key again in between (see the order note above): its file is gone; restore it
    // from the B2 backup (r2/<key>).
    re_referenced: reReferenced,
    remaining: free.length - batch.length,
  };
}
