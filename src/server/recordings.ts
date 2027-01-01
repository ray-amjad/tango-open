import { and, desc, eq, gte, isNotNull, isNull } from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";
import { cards, notes, recordings } from "@/db/schema";
import {
  baseType,
  mediaUrl,
  RECORDING_EXT,
  RECORDING_MODES,
  RECORDING_SOURCES,
  SHADOW_SPEEDS,
  type FeedbackTag,
  type RecordingFilter,
  type RecordingStatus,
  type RecordingView,
} from "@/lib/contract";
import { clampTo, HttpError, invalid, type IntRange } from "./errors";
import { env, type Db } from "./env";

// Shadowing takes: the browser records one with MediaRecorder and uploads it here (POST /api/recordings), it is kept
// at rec/<ULID>.<ext> in MEDIA and served back through /m/ like every other media key. Claude reviews takes over MCP
// (list_recordings, get_recording, save_recording_feedback). A take's audio and metadata never change; only its
// feedback columns are written, by save_recording_feedback. A bad take can be deleted whole (its row and its audio):
// from the Shadow take page (DELETE /api/recordings/:id) or over MCP (delete_recording), both through deleteRecording.

export type RecordingRow = typeof recordings.$inferSelect;

/** A take is a sentence long (seconds); 5 MB is minutes of opus or AAC. */
export const MAX_RECORDING_BYTES = 5 * 1024 * 1024;

/** The container's magic bytes, so a mislabeled or non-audio body is refused: EBML (webm), `ftyp` (mp4), `OggS`. */
export function sniffAudio(bytes: Uint8Array, type: string): boolean {
  const at = (off: number, sig: number[]) => sig.every((b, i) => bytes[off + i] === b);
  if (type === "audio/webm") return at(0, [0x1a, 0x45, 0xdf, 0xa3]);
  if (type === "audio/mp4") return at(4, [0x66, 0x74, 0x79, 0x70]);
  if (type === "audio/ogg") return at(0, [0x4f, 0x67, 0x67, 0x53]);
  return false;
}

export const statusOf = (r: Pick<RecordingRow, "reviewedAt" | "drill">): RecordingStatus => (r.drill ? "flagged" : r.reviewedAt ? "feedback" : "not_reviewed");

export const UploadMeta = z.object({
  note_id: z.string().min(1).max(64),
  duration_ms: z.coerce.number().int().min(0).max(10 * 60_000),
  take: z.coerce.number().int().min(1).max(99),
  speed: z.coerce.number().refine((v) => (SHADOW_SPEEDS as readonly number[]).includes(v), `speed must be one of ${SHADOW_SPEEDS.join(", ")}`),
  mode: z.enum(RECORDING_MODES),
  source: z.enum(RECORDING_SOURCES),
});
export type UploadMeta = z.infer<typeof UploadMeta>;

/** Reads at most `max` bytes of a body; null when it is longer. */
async function readCapped(body: ReadableStream<Uint8Array> | null, max: number): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

/** POST /api/recordings: the raw audio as the body, its MIME type as Content-Type, the take's metadata in the query. */
export async function saveRecording(d: Db, req: Request, now = Date.now()) {
  const q = Object.fromEntries(new URL(req.url).searchParams);
  const meta = UploadMeta.safeParse(q);
  if (!meta.success) throw invalid(meta.error);
  const type = baseType(req.headers.get("content-type"));
  const ext = RECORDING_EXT[type];
  if (!ext) throw new HttpError(415, `Unsupported recording type "${type}"; send ${Object.keys(RECORDING_EXT).join(", ")}`);
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > MAX_RECORDING_BYTES) throw new HttpError(413, `Recording is ${declared} bytes; the limit is ${MAX_RECORDING_BYTES}`);
  const bytes = await readCapped(req.body, MAX_RECORDING_BYTES);
  if (!bytes) throw new HttpError(413, `Recording is over the ${MAX_RECORDING_BYTES}-byte limit`);
  if (bytes.byteLength < 16 || !sniffAudio(bytes, type)) throw new HttpError(415, `Body is not ${type} audio`);
  const note = await d.query.notes.findFirst({ where: eq(notes.id, meta.data.note_id), columns: { id: true, deletedAt: true } });
  if (!note || note.deletedAt) throw new HttpError(404, `No note ${meta.data.note_id}`);

  const id = ulid(now);
  const key = `rec/${id}.${ext}`;
  await env().MEDIA.put(key, bytes, { httpMetadata: { contentType: type } });
  const row: RecordingRow = {
    id,
    noteId: note.id,
    key,
    contentType: type,
    bytes: bytes.byteLength,
    durationMs: meta.data.duration_ms,
    take: meta.data.take,
    speed: meta.data.speed,
    mode: meta.data.mode,
    source: meta.data.source,
    createdAt: now,
    feedbackText: "",
    feedbackTagsJson: "[]",
    drill: false,
    reviewedAt: null,
  };
  try {
    await d.insert(recordings).values(row);
  } catch (e) {
    await env().MEDIA.delete(key);
    throw e;
  }
  return row;
}

/** Deletes one take: its audio in MEDIA first, then its row. Nothing else is touched: the card's reviews and scheduling,
 *  shadow_marks (per note) and the note's other takes stay as they are; Revisit is derived from the takes that are left.
 *  The other takes keep their stored `take` numbers, so a card's numbers can have gaps (1, 2, 4).
 *  Audio first: if the blob delete fails, the take is left whole (row and audio) and a 503 HttpError is raised, so the
 *  caller can simply retry by id; an R2 delete of a missing key is a no-op, so a retry after a half-done delete (audio
 *  gone, row delete failed) also completes. Never leaves an orphaned `rec/` object, which no cleanup would find.
 *  Returns the deleted row, or null when there is no such take. */
export async function deleteRecording(d: Db, id: string): Promise<RecordingRow | null> {
  const row = await d.query.recordings.findFirst({ where: eq(recordings.id, id) });
  if (!row) return null;
  try {
    await env().MEDIA.delete(row.key);
  } catch (e) {
    console.error("recording audio not deleted, take kept", row.key, e);
    throw new HttpError(503, "Couldn't delete this take's audio; the take is kept, try again");
  }
  await d.delete(recordings).where(eq(recordings.id, id));
  return row;
}

/** A take as the web app shows it. */
export function recordingView(r: RecordingRow): RecordingView {
  return {
    id: r.id,
    noteId: r.noteId,
    url: mediaUrl(r.key)!,
    contentType: r.contentType,
    bytes: r.bytes,
    durationMs: r.durationMs,
    take: r.take,
    speed: r.speed,
    mode: r.mode,
    source: r.source,
    createdAt: r.createdAt,
    status: statusOf(r),
    feedbackText: r.feedbackText,
    feedbackTags: JSON.parse(r.feedbackTagsJson) as FeedbackTag[],
    drill: r.drill,
    reviewedAt: r.reviewedAt,
  };
}

const statusCond = (s: RecordingFilter | undefined) =>
  s === "not_reviewed" ? isNull(recordings.reviewedAt) : s === "reviewed" ? isNotNull(recordings.reviewedAt) : s === "flagged" ? eq(recordings.drill, true) : undefined;

export const plainText = (html: string) => html.replace(/<[^>]*>/g, "").replace(/\[sound:[^\]]*\]/g, "").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();

export const RECORDINGS_LIMIT: IntRange = { min: 1, max: 500, default: 50 };

/** Takes newest first, each with its note's word, reading and plain sentence. */
export async function listRecordings(d: Db, o: { since?: number; noteId?: string; status?: RecordingFilter; limit?: number }) {
  const rows = await d
    .select({ r: recordings, wordForm: notes.wordForm, reading: notes.reading, sentence: notes.sentence })
    .from(recordings)
    .leftJoin(notes, eq(notes.id, recordings.noteId))
    .where(
      and(
        o.since !== undefined ? gte(recordings.createdAt, o.since) : undefined,
        o.noteId ? eq(recordings.noteId, o.noteId) : undefined,
        statusCond(o.status),
      ),
    )
    .orderBy(desc(recordings.createdAt), desc(recordings.id))
    .limit(clampTo(RECORDINGS_LIMIT, o.limit));
  return rows.map(({ r, wordForm, reading, sentence }) => ({ ...r, wordForm: wordForm ?? "", reading: reading ?? "", sentenceText: plainText(sentence ?? "") }));
}

/** One take with its note (null if the note is gone), the note's card and every take of the same note, newest first. */
export async function recordingDetail(d: Db, id: string) {
  const r = await d.query.recordings.findFirst({ where: eq(recordings.id, id) });
  if (!r) throw new HttpError(404, `No recording ${id}`);
  const [note, card, takes] = await Promise.all([
    d.query.notes.findFirst({ where: eq(notes.id, r.noteId) }),
    d.query.cards.findFirst({ where: eq(cards.noteId, r.noteId) }),
    d.select().from(recordings).where(eq(recordings.noteId, r.noteId)).orderBy(desc(recordings.createdAt), desc(recordings.id)),
  ]);
  return { recording: r, note: note && !note.deletedAt ? note : null, card: card ?? null, takes };
}

export async function saveFeedback(d: Db, id: string, f: { text: string; tags: FeedbackTag[]; drill: boolean }, now = Date.now()) {
  const tags = [...new Set(f.tags)];
  const [row] = await d
    .update(recordings)
    .set({ feedbackText: f.text, feedbackTagsJson: JSON.stringify(tags), drill: f.drill, reviewedAt: now })
    .where(eq(recordings.id, id))
    .returning();
  if (!row) throw new HttpError(404, `No recording ${id}`);
  return row;
}


/** Notes whose latest reviewed take is flagged for drilling (a later take that was reviewed unflagged clears it). Shadow
 *  mode's Revisit brings these back the next day (src/server/shadow.ts). */
export const FLAGGED_NOTES = `SELECT r.note_id, MAX(r.created_at) AS at FROM recordings r WHERE r.drill = 1 AND NOT EXISTS (
  SELECT 1 FROM recordings r2 WHERE r2.note_id = r.note_id AND r2.reviewed_at IS NOT NULL AND r2.drill = 0 AND r2.created_at > r.created_at
) GROUP BY r.note_id`;
