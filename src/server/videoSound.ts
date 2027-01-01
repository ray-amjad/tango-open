import { and, asc, gte, sql } from "drizzle-orm";
import { encodeTime } from "ulid";
import { videos } from "@/db/schema";
import { VIDEO_RETENTION_DAYS } from "@/lib/contract";
import { mp4Sound } from "@/lib/mp4Sound";
import { env, type Db } from "./env";

// Keeps the sound of the 見る videos the learner watched (their yes), for hearing them again on a walk: R2 deletes
// the mp4 after VIDEO_RETENTION_DAYS. The cron copies it out to sound/<video id>/<mp4's ULID>.aac, which no lifecycle
// rule touches and the B2 backup includes. The object being there IS the record: no table says so. A video published
// again has a new mp4, so it gets its own sound when watched.

/** Less than this is a look, not a watch. */
export const WATCHED_MIN_S = 30;
/** A run copies a few; the next hour takes the rest. */
const PER_RUN = 3;
const DAY_MS = 86_400_000;
const PREFIX = "sound/";

export const soundKey = (v: { id: string; videoKey: string }) => `${PREFIX}${v.id}/${/([^/]+)\.mp4$/.exec(v.videoKey)?.[1] ?? "video"}.aac`;

/** Every kept sound's key. */
export async function keptSounds(): Promise<Set<string>> {
  const keys = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await env().MEDIA.list({ prefix: PREFIX, cursor });
    for (const o of page.objects) keys.add(o.key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys;
}

async function keepOne(v: { id: string; videoKey: string }): Promise<number | null> {
  const { MEDIA } = env();
  const mp4 = await MEDIA.head(v.videoKey);
  if (!mp4) return null; // already deleted
  const pieces = mp4Sound(async (offset, length) => {
    const part = await MEDIA.get(v.videoKey, { range: { offset, length: Math.min(length, mp4.size - offset) } });
    if (!part) throw new Error("the mp4 went away");
    return new Uint8Array(await part.arrayBuffer());
  }, mp4.size);
  // The object appears only at complete(), so a run cut short leaves none and the next hour starts over.
  const upload = await MEDIA.createMultipartUpload(soundKey(v), { httpMetadata: { contentType: "audio/aac" } });
  try {
    const parts: R2UploadedPart[] = [];
    let bytes = 0;
    for await (const piece of pieces) {
      parts.push(await upload.uploadPart(parts.length + 1, piece));
      bytes += piece.length;
    }
    await upload.complete(parts);
    return bytes;
  } catch (e) {
    await upload.abort().catch(() => undefined);
    throw e;
  }
}

/** Copies the sound of watched videos that have none yet, the ones closest to deletion first. One that fails is logged
 *  and tried again next time; it never holds up the others. */
export async function keepWatchedSound(d: Db, now = Date.now()) {
  // The mp4 key ends in <ULID>.mp4 and a ULID starts with its time, sortable as text (as in listVideos). A day longer
  // than the retention: the lifecycle rule runs late, and a file that is gone is only skipped.
  const uploaded = sql`substr(${videos.videoKey}, -30, 10)`;
  const rows = await d
    .select({ id: videos.id, videoKey: videos.videoKey })
    .from(videos)
    .where(and(gte(videos.watchedS, WATCHED_MIN_S), sql`${uploaded} > ${encodeTime(Math.max(0, now - (VIDEO_RETENTION_DAYS + 1) * DAY_MS), 10)}`))
    .orderBy(asc(uploaded));
  if (!rows.length) return { kept: [], failed: [] };
  const have = await keptSounds();
  const kept: string[] = [];
  const failed: string[] = [];
  for (const v of rows) {
    if (kept.length >= PER_RUN) break;
    if (have.has(soundKey(v))) continue;
    try {
      const bytes = await keepOne(v);
      if (bytes === null) continue;
      kept.push(v.id);
      console.log("video sound kept", v.id, bytes);
    } catch (e) {
      failed.push(v.id);
      console.error("video sound failed", v.id, e);
    }
  }
  return { kept, failed };
}
