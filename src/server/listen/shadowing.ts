import { recordingExtension, type ShadowingRecording } from "@/lib/listen";
import type { FeedbackTag } from "@/lib/contract";
import { statusOf } from "../recordings";
import { HttpError } from "../errors";
import { abDb, abMedia } from "./env";

// The learner's shadowing takes of a book sentence, ported from the earlier audiobook app's src/server/shadowing.ts: rows in the
// shadowing_recordings table, audio in the tango-audiobooks bucket under shadowing/<uuid>.<ext>, so the
// history is the same in both apps. (Tango's own Shadow mode records card sentences into its own tables; separate.)

export const MAX_RECORDING_BYTES = 25 * 1024 * 1024;
export const MAX_REQUEST_BYTES = MAX_RECORDING_BYTES + 1024 * 1024;
export const MAX_RECORDING_MS = 10 * 60 * 1000;

type RecordingRow = {
  id: string; book_id: number; book_title: string; track_id: number; track_title: string; sentence_start_ms: number;
  sentence_end_ms: number; sentence_text: string; speaker: string | null; take_number: number; r2_key: string;
  mime_type: string; size_bytes: number; duration_ms: number; created_at: string;
  reviewed_at: number | null; drill: number; feedback_text: string; feedback_tags_json: string;
};

const SELECT = `SELECT r.*, b.id AS book_id, b.title AS book_title, t.title AS track_title
  FROM shadowing_recordings r JOIN tracks t ON t.id = r.track_id JOIN books b ON b.id = t.book_id`;

const mapRecording = (r: RecordingRow): ShadowingRecording => ({
  id: r.id,
  bookId: r.book_id,
  bookTitle: r.book_title,
  trackId: r.track_id,
  trackTitle: r.track_title,
  sentenceStartMs: r.sentence_start_ms,
  sentenceEndMs: r.sentence_end_ms,
  sentenceText: r.sentence_text,
  speaker: r.speaker,
  takeNumber: r.take_number,
  mimeType: r.mime_type,
  durationMs: r.duration_ms,
  sizeBytes: r.size_bytes,
  createdAt: r.created_at,
  audioUrl: `/api/listen/shadowing/${r.id}/audio`,
  status: statusOf({ reviewedAt: r.reviewed_at, drill: !!r.drill }),
  feedbackText: r.feedback_text,
  feedbackTags: JSON.parse(r.feedback_tags_json) as FeedbackTag[],
});

/** Takes of one sentence, newest first; without a filter the latest 200. */
export async function listRecordings(filter?: { trackId: number; startMs: number; endMs: number }): Promise<ShadowingRecording[]> {
  const st = filter
    ? abDb()
        .prepare(`${SELECT} WHERE r.track_id = ? AND r.sentence_start_ms = ? AND r.sentence_end_ms = ? ORDER BY r.created_at DESC, r.take_number DESC`)
        .bind(filter.trackId, filter.startMs, filter.endMs)
    : abDb().prepare(`${SELECT} ORDER BY r.created_at DESC, r.take_number DESC LIMIT 200`);
  return (await st.all<RecordingRow>()).results.map(mapRecording);
}

export async function getRecording(recordingId: string): Promise<(ShadowingRecording & { r2Key: string }) | null> {
  const row = await abDb().prepare(`${SELECT} WHERE r.id = ?`).bind(recordingId).first<RecordingRow>();
  return row ? { ...mapRecording(row), r2Key: row.r2_key } : null;
}

/** Stores the take in R2, then the row (next take number for that sentence); the object is removed if the insert fails. */
export async function createRecording(input: { sentenceId: number; durationMs: number; mimeType: string; data: ArrayBuffer }): Promise<ShadowingRecording> {
  const a = abDb();
  const sentence = await a
    .prepare("SELECT s.track_id, s.start_ms, s.end_ms, s.text, s.speaker FROM sentences s JOIN tracks t ON t.id = s.track_id WHERE s.id = ? AND t.is_available = 1")
    .bind(input.sentenceId)
    .first<{ track_id: number; start_ms: number; end_ms: number; text: string; speaker: string | null }>();
  if (!sentence) throw new HttpError(400, "文が見つかりません");
  let ext: string;
  try {
    ext = recordingExtension(input.mimeType);
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
  const id = crypto.randomUUID();
  const key = `shadowing/${id}.${ext}`;
  await abMedia().put(key, input.data, { httpMetadata: { contentType: input.mimeType } });
  try {
    await a
      .prepare(
        `INSERT INTO shadowing_recordings (id, track_id, sentence_start_ms, sentence_end_ms, sentence_text, speaker, take_number,
          r2_key, mime_type, size_bytes, duration_ms)
        SELECT ?1, ?2, ?3, ?4, ?5, ?6, COALESCE(MAX(take_number), 0) + 1, ?7, ?8, ?9, ?10
        FROM shadowing_recordings WHERE track_id = ?2 AND sentence_start_ms = ?3 AND sentence_end_ms = ?4`,
      )
      .bind(id, sentence.track_id, sentence.start_ms, sentence.end_ms, sentence.text, sentence.speaker, key, input.mimeType, input.data.byteLength, input.durationMs)
      .run();
  } catch (e) {
    await abMedia().delete(key).catch(() => undefined);
    throw e;
  }
  return (await getRecording(id))!;
}

export async function deleteRecording(recordingId: string): Promise<boolean> {
  const rec = await getRecording(recordingId);
  if (!rec) return false;
  await abDb().prepare("DELETE FROM shadowing_recordings WHERE id = ?").bind(recordingId).run();
  await abMedia().delete(rec.r2Key);
  return true;
}
