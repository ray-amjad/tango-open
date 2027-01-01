import { Mp3Encoder } from "@breezystack/lamejs";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { heardSpans, passiveParts, videos } from "@/db/schema";
import { cutAdts } from "@/lib/adts";
import { MEDIA_PATH, type Transcript } from "@/lib/contract";
import type { HeardKind } from "@/lib/heard";
import { cutParts, dueAfter, isFrontMatter, MAX_PART_MS, planQueue, type PassiveStop, type PassiveToday } from "@/lib/passive";
import { dayNumber, dayStartMs, nextDayStartMs } from "@/lib/time";
import { env, type Db } from "./env";
import { HttpError } from "./errors";
import { coverKeys, coverUrl } from "./listen/books";
import { abDb, abMedia } from "./listen/env";
import { clipMp3, mp3Format } from "./listen/mp3";
import { AAC_CHIMES } from "./passiveChimes";
import { raw } from "./sql";
import type { AppSettings } from "./study";
import { keptSounds, soundKey } from "./videoSound";

// Listen > Passive (ask #4956: "Road ahead"). Finished chapters and episodes, and watched videos whose
// sound is kept, are cut once into parts of 5 to 10 minutes (passive_parts); /next puts them in order, /audio serves one
// part as a file of its own (a locked iPhone only starts the next sound from its beginning), and what was heard comes
// back through /api/heard, which counts the repeats (passiveRepeats.ts). On unless the `passive` setting is off.

/** Chapters or videos cut in one call; the next call takes more. */
const CUT_AT_ONCE = 25;
/** This far through is finished. */
const FINISHED = 0.95;
/** A video's position is saved every few seconds and many end in an outro. */
const WATCHED = 0.9;

/** SQLite's CURRENT_TIMESTAMP or an ISO time, in ms. */
const timeOf = (t: string | null) => (t ? Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : `${t.replace(" ", "T")}Z`) : NaN);

type Fresh = { kind: HeardKind; item: string; part: string; heardAt: number; durationMs: number; sentences: { startMs: number; endMs: number }[] };

async function freshChapters(now: number): Promise<Fresh[]> {
  const a = abDb();
  const { results } = await a
    .prepare(
      `SELECT t.id, t.book_id, t.duration_ms, t.title, b.finished_at, b.updated_at AS book_at, p.updated_at AS heard_at, s.book_id IS NOT NULL AS podcast
       FROM tracks t JOIN books b ON b.id = t.book_id
       LEFT JOIN track_playback_progress p ON p.track_id = t.id
       LEFT JOIN podcasts s ON s.book_id = b.id
       WHERE t.is_available = 1 AND b.is_available = 1 AND t.duration_ms > 0 AND t.status = 'completed'
         AND (b.shelf = 'listened' OR b.finished_at IS NOT NULL OR p.position_ms >= t.duration_ms * ?)
         AND NOT EXISTS (SELECT 1 FROM passive_parts x WHERE x.kind IN ('book', 'podcast') AND x.part = CAST(t.id AS TEXT))
       ORDER BY COALESCE(p.updated_at, b.finished_at, b.updated_at) DESC, t.book_id, t.sort_index`,
    )
    .bind(FINISHED)
    .all<{ id: number; book_id: number; duration_ms: number; title: string; finished_at: string | null; book_at: string; heard_at: string | null; podcast: number }>();
  const chapters = results.filter((t) => t.podcast || !isFrontMatter(t.title)).slice(0, CUT_AT_ONCE);
  if (!chapters.length) return [];
  const lines = await a.batch<{ start_ms: number; end_ms: number }>(chapters.map((t) => a.prepare("SELECT start_ms, end_ms FROM sentences WHERE track_id = ? ORDER BY sentence_index").bind(t.id)));
  return chapters.map((t, i) => ({
    kind: t.podcast ? "podcast" : "book",
    item: String(t.book_id),
    part: String(t.id),
    heardAt: Math.min(now, timeOf(t.heard_at) || timeOf(t.finished_at) || timeOf(t.book_at) || now),
    durationMs: t.duration_ms,
    sentences: lines[i].results.map((s) => ({ startMs: s.start_ms, endMs: s.end_ms })),
  }));
}

async function freshVideos(d: Db, kept: Set<string>, now: number): Promise<Fresh[]> {
  const rows = await d
    .select({ id: videos.id, videoKey: videos.videoKey, durationS: videos.durationS, at: videos.lastWatchedAt, doneAt: videos.completedAt })
    .from(videos)
    .where(
      and(
        sql`(${videos.completedAt} IS NOT NULL OR ${videos.maxPositionS} >= ${videos.durationS} * ${WATCHED})`,
        sql`NOT EXISTS (SELECT 1 FROM passive_parts x WHERE x.kind = 'video' AND x.item = ${videos.id})`,
      ),
    );
  const have = rows.filter((v) => kept.has(soundKey(v))).slice(0, CUT_AT_ONCE);
  if (!have.length) return [];
  const texts = await d.select({ id: videos.id, json: videos.transcriptJson }).from(videos).where(inArray(videos.id, have.map((v) => v.id)));
  const cues = new Map(texts.map((t) => [t.id, (JSON.parse(t.json) as Transcript).cues]));
  return have.map((v) => ({
    kind: "video",
    item: v.id,
    part: "",
    heardAt: v.at ?? v.doneAt ?? now,
    durationMs: v.durationS * 1000,
    sentences: (cues.get(v.id) ?? []).map((c) => ({ startMs: c.start * 1000, endMs: c.end * 1000 })),
  }));
}

/** Cuts what was finished since the last time into parts. A chapter waits for its transcript: it is cut only once. */
async function cutFinished(d: Db, kept: Set<string>, now: number) {
  const fresh = (await Promise.all([freshChapters(now), freshVideos(d, kept, now)])).flat();
  const rows = fresh.flatMap((f) => cutParts(f.durationMs, f.sentences).map((p) => [f.kind, f.item, f.part, p.fromMs, p.toMs, f.heardAt, dueAfter(0, f.heardAt)!]));
  if (!rows.length) return;
  const col = (i: number) => `value ->> ${i}`;
  await raw(d)
    .prepare(`INSERT OR IGNORE INTO passive_parts (kind, item, part, from_ms, to_ms, last_heard_at, due_at) SELECT ${[0, 1, 2, 3, 4, 5, 6].map(col).join(", ")} FROM json_each(?)`)
    .bind(JSON.stringify(rows))
    .run();
}

type PartRow = typeof passiveParts.$inferSelect;

/** The next `n` stops. `exclude`: parts already on the phone's road; `before`: its last stops' sources, newest last. */
export async function nextStops(d: Db, o: { n: number; exclude: number[]; before: { source: string; old: boolean }[] }, now = Date.now()): Promise<PassiveStop[]> {
  const kept = await keptSounds();
  await cutFinished(d, kept, now);
  const all = await d.select().from(passiveParts).where(isNull(passiveParts.retiredAt));
  const [tracks, vids] = await Promise.all([
    abDb()
      .prepare("SELECT t.id, t.title, b.title AS book FROM tracks t JOIN books b ON b.id = t.book_id WHERE t.is_available = 1 AND b.is_available = 1 AND t.id IN (SELECT CAST(part AS INTEGER) FROM passive_parts WHERE kind <> 'video')")
      .all<{ id: number; title: string; book: string }>(),
    d.select({ id: videos.id, title: videos.title, channel: videos.channel, videoKey: videos.videoKey, thumbKey: videos.thumbKey }).from(videos).where(sql`${videos.id} IN (SELECT item FROM passive_parts WHERE kind = 'video')`),
  ]);
  const track = new Map(tracks.results.map((t) => [String(t.id), t]));
  const video = new Map(vids.filter((v) => kept.has(soundKey(v))).map((v) => [v.id, v]));
  const playable = all.filter((p) => {
    if (p.kind === "video") return video.has(p.item);
    const t = track.get(p.part);
    return Boolean(t && !(p.kind === "book" && isFrontMatter(t.title)));
  });
  const skip = new Set(o.exclude);
  // What they skipped today stays away until tomorrow, unless there is nothing else at all.
  const wanted = playable.filter((p) => (p.skippedUntil ?? 0) <= now);
  let plan = planQueue(wanted.filter((p) => !skip.has(p.id)), now, o.n, o.before);
  // Everything is on the road already: it goes round again, the end of the road last.
  if (!plan.length) plan = planQueue(wanted.filter((p) => p.id !== o.exclude[o.exclude.length - 1]), now, o.n, o.before);
  if (!plan.length) plan = planQueue(wanted.length ? wanted : playable, now, o.n, o.before);
  if (!plan.length) return [];

  const places = await siblings(d, plan);
  const covers = await coverKeys(d, [...new Set(plan.filter((p) => p.kind !== "video").map((p) => Number(p.item)))]);
  return plan.map((p): PassiveStop => {
    const t = p.kind === "video" ? null : track.get(p.part)!;
    const v = p.kind === "video" ? video.get(p.item)! : null;
    const mates = places.get(placeKey(p)) ?? [p.fromMs];
    const which = mates.length > 1 ? `${mates.indexOf(p.fromMs) + 1} of ${mates.length}` : "";
    const cover = v ? (v.thumbKey ? `${MEDIA_PATH}${v.thumbKey}` : null) : coverUrl(covers.get(Number(p.item)));
    return {
      id: p.id, kind: p.kind, item: p.item, part: p.part, fromMs: p.fromMs, toMs: p.toMs, title: v?.title ?? t!.book,
      partTitle: [which, v?.channel ?? t!.title].filter(Boolean).join(" · "),
      coverUrl: cover, lastHeardAt: p.lastHeardAt, dueAt: p.dueAt, repeats: p.repeats, old: p.old,
    };
  });
}

const placeKey = (p: Pick<PartRow, "kind" | "item" | "part">) => `${p.kind}:${p.item}:${p.part}`;
/** Where every part of the same chapters begins, retired ones too, for "2 of 4". */
async function siblings(d: Db, parts: PartRow[]) {
  const rows = await d
    .select({ kind: passiveParts.kind, item: passiveParts.item, part: passiveParts.part, fromMs: passiveParts.fromMs })
    .from(passiveParts)
    .where(inArray(passiveParts.item, [...new Set(parts.map((p) => p.item))]))
    .orderBy(passiveParts.fromMs);
  const m = new Map<string, number[]>();
  for (const r of rows) m.set(placeKey(r), [...(m.get(placeKey(r)) ?? []), r.fromMs]);
  return m;
}

/** Skipped, or taken off the road: not again today, and no repeat. Its wait is unchanged. */
export async function skipPart(d: Db, s: AppSettings, id: number, now = Date.now()) {
  const tomorrow = nextDayStartMs(now, s.crtMs);
  const r = await raw(d).prepare("UPDATE passive_parts SET skipped_until = ? WHERE id = ?").bind(tomorrow, id).run();
  if (!r.meta.changes) throw new HttpError(404, "Part not found");
}

/** Today's minutes (from 04:00, as everywhere in Tango) by the clock, and how today's parts stand. */
export async function passiveToday(d: Db, s: AppSettings, now = Date.now()): Promise<PassiveToday> {
  const day = dayNumber(now, s.crtMs);
  const dayStart = dayStartMs(day, s.crtMs);
  const [spans, study] = await Promise.all([
    d
      .select({ from: heardSpans.startedAt, to: heardSpans.endedAt, /* clock times */ part: heardSpans.passivePart, fromMs: heardSpans.fromMs, toMs: heardSpans.toMs })
      .from(heardSpans)
      .where(and(sql`${heardSpans.startedAt} >= ${dayStart}`, sql`${heardSpans.startedAt} < ${dayStart + 86_400_000}`))
      .orderBy(heardSpans.startedAt),
    raw(d).prepare("SELECT started_at, updated_at, ms FROM study_sessions WHERE day = ?").bind(day).all<{ started_at: number; updated_at: number; ms: number }>(),
  ]);
  const bits = [
    ...spans.map((x) => ({ from: x.from, to: x.to, ms: x.to - x.from, passive: x.part !== null })),
    // A session counts the time they studied, breaks left out; the strip shows it from its start to its last answer.
    ...study.results.map((x) => ({ from: x.started_at, to: Math.max(x.started_at + x.ms, x.updated_at), ms: x.ms, passive: false })),
  ].sort((a, b) => a.from - b.from);
  const total = (passive: boolean) => bits.filter((b) => b.passive === passive).reduce((n, b) => n + b.ms, 0);
  const strip: PassiveToday["strip"] = [];
  for (const b of bits) {
    const last = strip[strip.length - 1];
    if (last && last.passive === b.passive && b.from - last.to < 120_000) last.to = Math.max(last.to, b.to);
    else strip.push({ from: b.from, to: b.to, passive: b.passive });
  }
  const heard = new Map<number, number>();
  for (const x of spans) if (x.part !== null) heard.set(x.part, (heard.get(x.part) ?? 0) + x.to - x.from);
  // The ids come from the table, not as parameters: a day can hold more than D1's 100.
  const rows = heard.size ? await d.select().from(passiveParts).where(sql`${passiveParts.id} IN (SELECT passive_part FROM heard_spans WHERE started_at >= ${dayStart} AND passive_part IS NOT NULL)`) : [];
  return {
    passiveMs: total(true),
    activeMs: total(false),
    dayStart,
    strip,
    parts: rows.flatMap((p) => (heard.has(p.id) ? [{ id: p.id, heardMs: heard.get(p.id)!, repeats: p.repeats, lastHeardAt: p.lastHeardAt, dueAt: p.retiredAt === null ? p.dueAt : null }] : [])),
  };
}

/** The soft two-note sound: 0.35 s of quiet, two notes fading out. */
function chimeSamples(rate: number): Int16Array {
  const out = new Int16Array(Math.round(rate * 1.9));
  for (const [hz, from, fade] of [[659.26, 0.35, 5], [880, 0.65, 4]])
    for (let i = Math.ceil(from * rate); i < out.length; i++) {
      const t = i / rate - from;
      out[i] += Math.round(32767 * 0.22 * Math.sin(2 * Math.PI * hz * t) * Math.exp(-fade * t) * Math.min(1, t * 60));
    }
  return out;
}
function mp3Chime(part: Uint8Array): Uint8Array[] {
  const f = mp3Format(part);
  if (!f) return [];
  const enc = new Mp3Encoder(f.channels, f.rate, f.kbps);
  const pcm = chimeSamples(f.rate);
  const out: Uint8Array[] = [];
  for (let i = 0; i < pcm.length; i += 1152) {
    const x = pcm.subarray(i, i + 1152);
    out.push(f.channels === 2 ? enc.encodeBuffer(x, x) : enc.encodeBuffer(x));
  }
  out.push(enc.flush());
  return out;
}

/** One part as a file: its sound, then the soft sound. Undefined when the recording is gone. */
export async function partSound(d: Db, id: number): Promise<{ body: Blob; type: string }> {
  const p = await d.query.passiveParts.findFirst({ where: eq(passiveParts.id, id) });
  if (!p) throw new HttpError(404, "Part not found");
  const gone = () => new HttpError(404, "Audio not found");
  if (p.kind === "video") {
    const v = await d.query.videos.findFirst({ where: eq(videos.id, p.item), columns: { id: true, videoKey: true } });
    const sound = v && (await env().MEDIA.get(soundKey(v)));
    const cut = sound && (await cutAdts(sound.body, p.fromMs, p.toMs));
    if (!cut) throw gone();
    const chime = AAC_CHIMES[`${cut.rate}:${cut.channels}`]; // YouTube and our summaries are 44.1 or 48 kHz; any other goes without
    return { body: new Blob([cut.bytes, ...(chime ? [Buffer.from(chime, "base64")] : [])]), type: "audio/aac" };
  }
  const t = await abDb().prepare("SELECT audio_key, duration_ms FROM tracks WHERE id = ?").bind(Number(p.part)).first<{ audio_key: string; duration_ms: number }>();
  const mp3 = t && (await clipMp3(abMedia(), t.audio_key, p.fromMs, p.toMs, t.duration_ms, 0, MAX_PART_MS + 60_000));
  if (!mp3) throw gone();
  return { body: new Blob([mp3 as Uint8Array<ArrayBuffer>, ...(mp3Chime(mp3) as Uint8Array<ArrayBuffer>[])]), type: "audio/mpeg" };
}

