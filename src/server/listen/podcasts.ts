import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { podcastEpisodes, podcasts, podcastUsage } from "@/db/schema";
import { ENGLISH_USD_PER_HOUR, TRANSCRIBE_USD_PER_HOUR, type PodcastEpisode, type PodcastShow, type PodcastsResponse, type PodcastUsage, type ShowResponse } from "@/lib/listen";
import { sha256Hex } from "../ai";
import { env, type Db } from "../env";
import { HttpError } from "../errors";
import { PACKAGE_KEY } from "../media";
import { raw } from "../sql";
import { setSetting } from "../study";
import { coverKeys, coverUrl, getTrack, resolveBook } from "./books";
import { setBookCover } from "./covers";
import { abDb, abMedia, likeEscape } from "./env";
import { fetchFeed, resolveLink, type AppleAnswer, type Feed, type FeedEpisode } from "./feed";
import { putFurigana } from "./furigana";
import { addChapters, confirmChapters, createBook, putTranscript, setTrackStatus, transcriptSchema } from "./ingest";

// Podcasts in 聴く. A followed show is a row in `books` (slug podcast-…) and a processed episode one of its
// tracks, so everything the player does with a chapter works on an episode. Tango's own D1 holds the feed, every
// episode in it with its state, and the audio paid for this month.
//
//   none ──Add──▶ queued ──daily run: start──▶ processing ──finish──▶ ready
//                   ▲  ▲ (new episodes of followed shows)     └──fail──▶ queued again, or failed after MAX_ATTEMPTS
//
// Nothing else is ever queued by itself. The run (pipeline/podcast/run.mjs) must `start` an episode before it pays for a
// transcription; start is where the monthly limit is held.

const PODCAST_SLUG = "podcast-";
export const DEFAULT_CAP_HOURS = 30;
const CAP_KEY = "podcast_cap_hours";
export const MAX_ATTEMPTS = 3;
/** A run that died: its episode goes back to the queue. */
const STALE_MS = 3 * 3_600_000;
/** An episode that first shows up in the feed counts as new even when dated up to this long before the learner followed. */
const LATE_MS = 2 * 86_400_000;
const REFRESH_MS = 3_600_000;
const HOUR_MS = 3_600_000;
const ESTIMATE_DAYS = 90;
export const PAGE = 50;

export const monthOf = (at: number) => new Date(at + 9 * HOUR_MS).toISOString().slice(0, 7);

type EpisodeRow = typeof podcastEpisodes.$inferSelect;
type ShowRow = typeof podcasts.$inferSelect;

// ---------- reading ----------

export async function usageOf(d: Db, now = Date.now()): Promise<PodcastUsage> {
  const month = monthOf(now);
  const [cap, used, waiting] = await raw(d).batch([
    raw(d).prepare("SELECT value_json FROM settings WHERE key = ?").bind(CAP_KEY),
    raw(d).prepare("SELECT COALESCE(SUM(duration_ms), 0) AS ms FROM podcast_usage WHERE month = ?").bind(month),
    raw(d).prepare("SELECT COUNT(*) AS n, COALESCE(SUM(duration_ms), 0) AS ms FROM podcast_episodes WHERE state = 'queued'"),
  ]);
  const hours = (cap.results as { value_json: string }[])[0];
  const q = (waiting.results as { n: number; ms: number }[])[0];
  return {
    month,
    capHours: hours ? (JSON.parse(hours.value_json) as number) : DEFAULT_CAP_HOURS,
    usedMs: (used.results as { ms: number }[])[0].ms,
    queued: q.n,
    queuedMs: q.ms,
    usdPerHour: TRANSCRIBE_USD_PER_HOUR,
    englishUsdPerHour: ENGLISH_USD_PER_HOUR,
  };
}

/** Per show: counts and the new audio it brings in a month, from the last 90 days of its feed. */
async function shows(d: Db, now: number, only?: number): Promise<PodcastShow[]> {
  const rows = await d.select().from(podcasts).where(only === undefined ? undefined : eq(podcasts.bookId, only));
  if (!rows.length) return [];
  const since = now - ESTIMATE_DAYS * 86_400_000;
  const [stats, books, covers] = await Promise.all([
    raw(d)
      .prepare(
        `SELECT book_id, COUNT(*) AS episodes, SUM(state = 'ready') AS ready, SUM(state IN ('queued', 'processing')) AS waiting, MAX(published_at) AS latest,
          SUM(published_at >= ?1) AS recent, AVG(CASE WHEN duration_ms > 0 THEN duration_ms END) AS average,
          AVG(CASE WHEN duration_ms > 0 AND published_at >= ?1 THEN duration_ms END) AS recent_average
        FROM podcast_episodes GROUP BY book_id`,
      )
      .bind(since)
      .all<{ book_id: number; episodes: number; ready: number; waiting: number; latest: number; recent: number; average: number | null; recent_average: number | null }>(),
    abDb().prepare("SELECT id, title, author FROM books WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(rows.map((r) => r.bookId))).all<{ id: number; title: string; author: string | null }>(),
    coverKeys(d, rows.map((r) => r.bookId)),
  ]);
  const st = new Map(stats.results.map((s) => [s.book_id, s]));
  const bk = new Map(books.results.map((b) => [b.id, b]));
  return rows
    .filter((r) => bk.has(r.bookId))
    .map((r): PodcastShow => {
      const s = st.get(r.bookId);
      const each = s?.recent_average ?? s?.average ?? null;
      return {
        id: r.bookId,
        title: bk.get(r.bookId)!.title,
        author: bk.get(r.bookId)!.author,
        coverUrl: coverUrl(covers.get(r.bookId)),
        feedUrl: r.feedUrl,
        followed: r.followed,
        checkedAt: r.checkedAt,
        checkError: r.checkError,
        episodes: s?.episodes ?? 0,
        ready: s?.ready ?? 0,
        waiting: s?.waiting ?? 0,
        latestAt: s?.latest ?? 0,
        monthlyMs: s && s.recent && each === null ? null : Math.round(((s?.recent ?? 0) * (each ?? 0) * 30) / ESTIMATE_DAYS),
      };
    })
    .sort((a, b) => Number(b.followed) - Number(a.followed) || b.latestAt - a.latestAt);
}

export async function listPodcasts(d: Db, now = Date.now()): Promise<PodcastsResponse> {
  const [list, usage] = await Promise.all([shows(d, now), usageOf(d, now)]);
  return { shows: list, usage };
}

const mapEpisode = (e: EpisodeRow, place: Map<number, { position_ms: number; duration_ms: number }>): PodcastEpisode => {
  const p = e.trackId === null ? undefined : place.get(e.trackId);
  return {
    id: e.id, title: e.title, description: e.description, publishedAt: e.publishedAt, durationMs: e.durationMs, state: e.state, auto: e.auto,
    error: e.error, trackId: e.state === "ready" ? e.trackId : null, positionMs: p?.position_ms ?? null,
  };
};

export interface EpisodeFilter { q?: string; state?: PodcastEpisode["state"]; limit?: number; offset?: number }

/** One show with its episodes, newest first. */
export async function showView(d: Db, bookId: number, f: EpisodeFilter = {}, now = Date.now()): Promise<ShowResponse> {
  const [show] = await shows(d, now, bookId);
  if (!show) throw new HttpError(404, "No such podcast");
  const where = [eq(podcastEpisodes.bookId, bookId)];
  if (f.state) where.push(eq(podcastEpisodes.state, f.state));
  if (f.q?.trim()) where.push(sql`(${podcastEpisodes.title} LIKE ${`%${likeEscape(f.q.trim())}%`} ESCAPE '\\' OR ${podcastEpisodes.description} LIKE ${`%${likeEscape(f.q.trim())}%`} ESCAPE '\\')`);
  const limit = Math.min(Math.max(f.limit ?? PAGE, 1), 200);
  const offset = Math.max(f.offset ?? 0, 0);
  const [rows, [{ n }], usage] = await Promise.all([
    d.select().from(podcastEpisodes).where(and(...where)).orderBy(sql`${podcastEpisodes.publishedAt} DESC, ${podcastEpisodes.id} DESC`).limit(limit).offset(offset),
    d.select({ n: sql<number>`count(*)` }).from(podcastEpisodes).where(and(...where)),
    usageOf(d, now),
  ]);
  const { results } = await abDb()
    .prepare("SELECT p.track_id, p.position_ms, t.duration_ms FROM track_playback_progress p JOIN tracks t ON t.id = p.track_id WHERE p.book_id = ?")
    .bind(bookId)
    .all<{ track_id: number; position_ms: number; duration_ms: number }>();
  const place = new Map(results.map((r) => [r.track_id, r]));
  return { show, usage, total: n, offset, episodes: rows.map((r) => mapEpisode(r, place)) };
}

// ---------- the feed ----------

/** Writes the feed's episodes. `auto`: an episode never seen before that came out since the learner followed goes to the queue;
 *  false on the first read, so following a show never queues what was already there. One the feed gives no date came out
 *  when it was first seen. An episode whose id changed (a show that moved host) is not a new one: it has the title
 *  and date of a stored one or, without dates, the title of one whose id left the feed. */
async function storeEpisodes(d: Db, show: Pick<ShowRow, "bookId" | "followed" | "followedAt">, episodes: FeedEpisode[], auto: boolean, now: number): Promise<number> {
  const db = raw(d);
  const { results: stored } = await db.prepare("SELECT guid, title, published_at FROM podcast_episodes WHERE book_id = ?").bind(show.bookId).all<{ guid: string; title: string; published_at: number }>();
  const known = new Set(stored.map((r) => r.guid));
  const listed = new Set(episodes.map((e) => e.guid));
  const same = new Set(stored.flatMap((r) => [`${r.title}\n${r.published_at}`, ...(listed.has(r.guid) ? [] : [r.title])]));
  const rows = episodes.map((e) => {
    const isNew = auto && !known.has(e.guid) && !same.has(e.publishedAt ? `${e.title}\n${e.publishedAt}` : e.title);
    const publishedAt = e.publishedAt || (isNew ? now : 0);
    return { ...e, publishedAt, queue: isNew && show.followed && publishedAt > show.followedAt - LATE_MS ? 1 : 0 };
  });
  const j = (k: string) => `json_extract(value, '$.${k}')`;
  // Bytes, not rows, bound a statement's JSON (show notes vary), so chunks stay small.
  const stmts = [];
  for (let i = 0; i < rows.length; i += 200) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO podcast_episodes (book_id, guid, title, description, audio_url, published_at, duration_ms, state, auto, queued_at)
          SELECT ?1, ${j("guid")}, ${j("title")}, ${j("description")}, ${j("audioUrl")}, ${j("publishedAt")}, ${j("durationMs")},
            CASE ${j("queue")} WHEN 1 THEN 'queued' ELSE 'none' END, ${j("queue")}, CASE ${j("queue")} WHEN 1 THEN ?3 END
          FROM json_each(?2) WHERE true
          ON CONFLICT (book_id, guid) DO UPDATE SET title = excluded.title, description = excluded.description, audio_url = excluded.audio_url,
            published_at = CASE WHEN excluded.published_at = 0 THEN published_at ELSE excluded.published_at END, duration_ms = CASE WHEN state IN ('ready', 'processing') OR excluded.duration_ms = 0 THEN duration_ms ELSE excluded.duration_ms END
          WHERE title <> excluded.title OR description <> excluded.description OR audio_url <> excluded.audio_url OR (excluded.published_at > 0 AND published_at <> excluded.published_at)
            OR (excluded.duration_ms > 0 AND duration_ms <> excluded.duration_ms AND state NOT IN ('ready', 'processing'))`,
        )
        .bind(show.bookId, JSON.stringify(rows.slice(i, i + 200)), now),
    );
  }
  stmts.push(db.prepare("UPDATE podcasts SET checked_at = ?, check_error = NULL WHERE book_id = ?").bind(now, show.bookId));
  await db.batch(stmts);
  return rows.filter((r) => r.queue).length;
}

/** Reads one show's feed again. A feed that fails keeps what is stored and says why. */
async function refresh(d: Db, show: ShowRow, now: number): Promise<{ queued: number; error: string | null }> {
  try {
    return { queued: await storeEpisodes(d, show, (await fetchFeed(show.feedUrl)).episodes, true, now), error: null };
  } catch (e) {
    const error = e instanceof HttpError ? e.message : "The feed could not be read";
    if (!(e instanceof HttpError)) console.error("podcast feed", show.bookId, e);
    await d.update(podcasts).set({ checkedAt: now, checkError: error }).where(eq(podcasts.bookId, show.bookId));
    return { queued: 0, error };
  }
}

const showRow = async (d: Db, bookId: number) => {
  const row = await d.query.podcasts.findFirst({ where: eq(podcasts.bookId, bookId) });
  if (!row) throw new HttpError(404, "No such podcast");
  return row;
};

/** Opening a show looks for new episodes when the last look is over an hour old. */
export async function refreshIfOld(d: Db, bookId: number, now = Date.now()) {
  const show = await showRow(d, bookId);
  if (now - show.checkedAt > REFRESH_MS) await refresh(d, show, now);
}

/** Follows the show behind a pasted link (again, when they had stopped). Its older episodes are listed, not processed. */
export async function followLink(d: Db, link: string, now = Date.now(), answer?: AppleAnswer): Promise<ShowResponse> {
  const { feedUrl, feed, imageUrl } = await resolveLink(link, answer);
  return follow(d, feedUrl, feed, imageUrl, now);
}

export async function follow(d: Db, feedUrl: string, feed: Feed, imageUrl: string | null, now = Date.now()): Promise<ShowResponse> {
  let show = await d.query.podcasts.findFirst({ where: eq(podcasts.feedUrl, feedUrl) });
  if (show?.followed) {
    await storeEpisodes(d, show, feed.episodes, true, now);
    return showView(d, show.bookId, {}, now);
  }
  if (!show) {
    const slug = `${PODCAST_SLUG}${(await sha256Hex(feedUrl)).slice(0, 16)}`;
    const book = (await resolveBook(slug)) ?? (await createBook(d, { slug, title: feed.title, author: feed.author, shelf: "library", audio_path: `audiobooks/podcasts/${slug}` }));
    show = { bookId: book.id, feedUrl, followed: true, followedAt: now, checkedAt: 0, checkError: null };
    // First the episodes, then the show: a failure in between leaves nothing that looks followed.
    await storeEpisodes(d, show, feed.episodes, false, now);
    await d.insert(podcasts).values({ ...show, checkedAt: now }).onConflictDoNothing();
    if (imageUrl) await setBookCover(d, book.id, { imageUrl }).catch(() => undefined); // no picture: the drawn cover
  } else {
    await storeEpisodes(d, show, feed.episodes, false, now);
    await d.update(podcasts).set({ followed: true, followedAt: now }).where(eq(podcasts.bookId, show.bookId));
  }
  return showView(d, show.bookId, {}, now);
}

/** Stops (or resumes) processing new episodes. What is ready stays; episodes queued by themselves leave the queue. */
export async function setFollowed(d: Db, bookId: number, followed: boolean, now = Date.now()): Promise<ShowResponse> {
  const show = await showRow(d, bookId);
  if (followed && !show.followed) {
    await follow(d, show.feedUrl, await fetchFeed(show.feedUrl), null, now);
  } else if (!followed) {
    await d.batch([
      d.update(podcasts).set({ followed: false }).where(eq(podcasts.bookId, bookId)),
      d.update(podcastEpisodes).set({ state: "none", auto: false, queuedAt: null }).where(and(eq(podcastEpisodes.bookId, bookId), eq(podcastEpisodes.state, "queued"), eq(podcastEpisodes.auto, true))),
    ]);
  }
  return showView(d, bookId, {}, now);
}

// ---------- the queue ----------

const episodeRow = async (d: Db, id: number) => {
  const e = await d.query.podcastEpisodes.findFirst({ where: eq(podcastEpisodes.id, id) });
  if (!e) throw new HttpError(404, `No episode ${id}`);
  return e;
};
const oneEpisode = async (d: Db, id: number) => mapEpisode(await episodeRow(d, id), new Map());

/** Add: the next daily run processes it. Again on a failed one starts its tries over. */
export async function queueEpisode(d: Db, id: number, now = Date.now()): Promise<PodcastEpisode> {
  await d
    .update(podcastEpisodes)
    .set({ state: "queued", auto: false, queuedAt: now, attempts: 0, error: null })
    .where(and(eq(podcastEpisodes.id, id), inArray(podcastEpisodes.state, ["none", "failed"])));
  return oneEpisode(d, id);
}

/** Takes an episode out of the queue (nothing is paid for until the run starts it). */
export async function unqueueEpisode(d: Db, id: number): Promise<PodcastEpisode> {
  const r = await d.update(podcastEpisodes).set({ state: "none", auto: false, queuedAt: null }).where(and(eq(podcastEpisodes.id, id), eq(podcastEpisodes.state, "queued"))).returning({ id: podcastEpisodes.id });
  if (!r.length && (await episodeRow(d, id)).state !== "none") throw new HttpError(409, "It is already being processed");
  return oneEpisode(d, id);
}

export const CapBody = z.object({ hours: z.number().min(0).max(500) });
export async function setCap(d: Db, hours: number, now = Date.now()): Promise<PodcastUsage> {
  await setSetting(d, CAP_KEY, hours);
  return usageOf(d, now);
}

// ---------- the daily run ----------

/** Step 1: read every followed feed, queue what is new, take back what a dead run left, and hand over the queue. */
export async function checkPodcasts(d: Db, now = Date.now()) {
  const db = raw(d);
  await db.batch([
    db.prepare("UPDATE podcast_episodes SET state = 'failed', error = 'Processing stopped part-way' WHERE state = 'processing' AND started_at < ? AND attempts >= ?").bind(now - STALE_MS, MAX_ATTEMPTS),
    db.prepare("UPDATE podcast_episodes SET state = 'queued' WHERE state = 'processing' AND started_at < ?").bind(now - STALE_MS),
  ]);
  const followed = await d.select().from(podcasts).where(eq(podcasts.followed, true));
  const checked: { show_id: number; new_episodes: number; error: string | null }[] = [];
  for (let i = 0; i < followed.length; i += 4) {
    checked.push(...(await Promise.all(followed.slice(i, i + 4).map(async (s) => refresh(d, s, now).then((r) => ({ show_id: s.bookId, new_episodes: r.queued, error: r.error }))))));
  }
  const [queue, usage, names] = await Promise.all([
    d.select().from(podcastEpisodes).where(eq(podcastEpisodes.state, "queued")).orderBy(podcastEpisodes.queuedAt, podcastEpisodes.publishedAt),
    usageOf(d, now),
    shows(d, now),
  ]);
  const title = new Map(names.map((s) => [s.id, s.title]));
  return {
    checked: checked.map((c) => ({ ...c, show: title.get(c.show_id) ?? null })),
    queue: queue.map((e) => ({ episode_id: e.id, show: title.get(e.bookId) ?? null, title: e.title, audio_url: e.audioUrl, duration_ms: e.durationMs, attempts: e.attempts })),
    usage,
  };
}

/** Step 2, before any money is spent: claims a queued episode and counts its audio against the month, in one
 *  transaction, so two runs can't both take it or both fit under the limit. Over the limit it stays queued. */
export async function startEpisode(d: Db, a: { episode_id: number; duration_ms: number; size_bytes: number }, base: string, now = Date.now()) {
  const e = await episodeRow(d, a.episode_id);
  const { capHours } = await usageOf(d, now);
  const month = monthOf(now);
  const db = raw(d);
  const [claimed] = await db.batch([
    db
      .prepare(
        `UPDATE podcast_episodes SET state = 'processing', started_at = ?1, attempts = attempts + 1, error = NULL, duration_ms = ?2
        WHERE id = ?3 AND state = 'queued' AND (SELECT COALESCE(SUM(duration_ms), 0) FROM podcast_usage WHERE month = ?4) + ?2 <= ?5 RETURNING id`,
      )
      .bind(now, a.duration_ms, a.episode_id, month, Math.round(capHours * HOUR_MS)),
    // `changes()` is the claim's own row count: no claim, no charge.
    db.prepare("INSERT INTO podcast_usage (episode_id, month, duration_ms, started_at) SELECT ?1, ?2, ?3, ?4 WHERE changes() = 1").bind(a.episode_id, month, a.duration_ms, now),
  ]);
  if (!claimed.results.length) {
    const state = (await episodeRow(d, a.episode_id)).state;
    return state === "queued"
      ? { started: false as const, reason: "monthly_limit" as const, message: `The ${capHours} h limit for ${month} has no room for this ${(a.duration_ms / HOUR_MS).toFixed(1)} h episode; it stays queued` }
      : { started: false as const, reason: "not_queued" as const, message: `The episode is ${state}, not queued` };
  }
  try {
    const filename = `${e.id}.mp3`;
    // A second try downloads the episode again, maybe with other ads in it: the first try's sound must not stay, even if
    // it happens to be as long.
    const old = await abDb().prepare("SELECT audio_key FROM tracks WHERE book_id = ? AND filename = ?").bind(e.bookId, filename).first<{ audio_key: string | null }>();
    if (old?.audio_key) {
      await abDb().prepare("UPDATE tracks SET uploaded = 0, is_available = 0 WHERE book_id = ? AND filename = ?").bind(e.bookId, filename).run();
      await abMedia().delete(old.audio_key);
    }
    const { chapters: [chapter] } = await addChapters(
      e.bookId,
      [{ filename, title: e.title, duration_ms: a.duration_ms, size_bytes: a.size_bytes, sort_index: Math.floor(e.publishedAt / 1000), file_rel_path: `audiobooks/podcasts/${e.id}.mp3` }],
      base,
    );
    await setTrackStatus(chapter.track_id, { status: "processing" });
    await d.update(podcastEpisodes).set({ trackId: chapter.track_id }).where(eq(podcastEpisodes.id, e.id));
    return { started: true as const, episode_id: e.id, track_id: chapter.track_id, upload_url: chapter.upload_url, method: chapter.method, headers: chapter.headers, package_id: packageId(e.id) };
  } catch (err) {
    await failEpisode(d, { episode_id: e.id, error: "Tango could not prepare the upload", spent: false }, now);
    throw err;
  }
}
/** What the transcript's upload is asked for with (create_upload_urls' youtube_id), so its key names the episode. */
const packageId = (episodeId: number) => `podcast-${episodeId}`;

const readingWord = z.object({ text: z.string().min(1), start_ms: z.number(), end_ms: z.number(), speaker: z.string().nullable().optional(), reading: z.string().max(200).optional() });
const PackageSchema = z.object({ sentences: z.array(z.looseObject({ text: z.string(), words: z.array(readingWord) })).min(1) });
const MAX_TRANSCRIPT_BYTES = 20 * 1024 * 1024;

/** Step 3: the transcript (uploaded as JSON) is stored with its furigana and only then does the episode appear. */
export async function finishEpisode(d: Db, a: { episode_id: number; transcript_key: string }) {
  const e = await episodeRow(d, a.episode_id);
  if (e.state === "ready") return { episode_id: e.id, track_id: e.trackId, state: e.state, already: true };
  if (e.state !== "processing" || e.trackId === null) throw new HttpError(409, `Episode ${e.id} is ${e.state}; call start_podcast_episode first`);
  if (PACKAGE_KEY.exec(a.transcript_key)?.[1] !== packageId(e.id)) throw new HttpError(400, `transcript_key must come from create_upload_urls with content_type application/json and youtube_id ${packageId(e.id)}`);
  const track = await abDb().prepare("SELECT audio_key, size_bytes FROM tracks WHERE id = ?").bind(e.trackId).first<{ audio_key: string; size_bytes: number }>();
  const [sound, obj] = await Promise.all([track ? abMedia().head(track.audio_key) : null, env().MEDIA.get(a.transcript_key)]);
  if (!track || sound?.size !== track.size_bytes) throw new HttpError(400, "The episode's audio has not been uploaded yet");
  if (!obj) throw new HttpError(404, "The transcript has not been uploaded yet");
  if (obj.size > MAX_TRANSCRIPT_BYTES) throw new HttpError(400, `The transcript is over ${MAX_TRANSCRIPT_BYTES} bytes`);
  let body: unknown;
  try {
    body = JSON.parse(await obj.text());
  } catch {
    throw new HttpError(400, "The transcript is not valid JSON");
  }
  const [transcript, readings] = [transcriptSchema.safeParse(body), PackageSchema.safeParse(body)];
  if (!transcript.success || !readings.success) {
    const issues = (transcript.error ?? readings.error)!.issues;
    throw new HttpError(400, `Bad transcript: ${issues.slice(0, 5).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  await putTranscript(e.trackId, transcript.data);
  await putFurigana(d, e.trackId, readings.data.sentences.map((s, index) => ({ index, words: s.words })));
  await confirmChapters(e.bookId, [e.trackId]);
  if (!(await getTrack(e.trackId))) throw new HttpError(500, "The episode's track did not become available");
  await d.update(podcastEpisodes).set({ state: "ready", error: null }).where(eq(podcastEpisodes.id, e.id));
  await env().MEDIA.delete(a.transcript_key);
  return { episode_id: e.id, track_id: e.trackId, state: "ready" as const, sentences: transcript.data.sentences.length };
}

/** A step went wrong. `spent` false gives its hours back to the month (no transcription was paid for). It is tried
 *  again by the next run, MAX_ATTEMPTS times in all, then waits for the learner's Retry. */
export async function failEpisode(d: Db, a: { episode_id: number; error: string; spent: boolean }, now = Date.now()) {
  const e = await episodeRow(d, a.episode_id);
  if (e.state === "ready") throw new HttpError(409, "The episode is already ready");
  // Before start (the sound could not be downloaded) nothing was claimed, so the try is counted here.
  const attempts = e.state === "queued" ? e.attempts + 1 : e.attempts;
  const state = attempts >= MAX_ATTEMPTS ? ("failed" as const) : ("queued" as const);
  if (!a.spent && e.state === "processing") await d.delete(podcastUsage).where(and(eq(podcastUsage.episodeId, e.id), eq(podcastUsage.startedAt, e.startedAt ?? now)));
  await d.update(podcastEpisodes).set({ state, attempts, error: a.error.slice(0, 500) }).where(eq(podcastEpisodes.id, e.id));
  return { episode_id: e.id, state, attempts, tries_left: MAX_ATTEMPTS - attempts };
}
