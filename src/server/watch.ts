// 見る (watch): hybrid comprehensible-input videos. The video pipeline publishes a video over MCP (publish_video) with
// its help track, transcript, staged cards and quiz; the learner watches it in the web app, Saves the staged cards (real notes
// at the front of the new queue), mines extra lines, answers the quiz and rates it; the routine reads all of that
// back with list_watch_activity. No LLM call happens here: AI feedback on quiz answers is written later by the
// routine (set_quiz_feedback).
import sanitizeHtml from "sanitize-html";
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, notInArray, or, sql } from "drizzle-orm";
import { decodeTime, encodeTime, ulid } from "ulid";
import { z } from "zod";
import { cards, mineRequests, notes, quizAnswers, quizItems, videoCards, videos } from "@/db/schema";
import {
  isSavedCard,
  lengthWithHelp,
  mediaUrl,
  QUIZ_SELF_RATINGS,
  SEGMENT_KINDS,
  VIDEO_DIFFICULTIES,
  VIDEO_KINDS,
  VIDEO_RATINGS,
  type FeedFilter,
  type FeedResponse,
  type HelpTrack,
  type MineRequestView,
  type QuizItemView,
  type QuizSelfRating,
  type SaveResponse,
  type SavedCardsGroup,
  type Transcript,
  type VideoCardState,
  type VideoCardView,
  type VideoDetail,
  type VideoKind,
  type VideoRating,
  VIDEO_STARS_MAX,
  type VideoSummary,
  PROGRESS_MAX_DELTA_S,
  VIDEO_SHOWN_MS,
  CUE_TEXT_MAX,
} from "@/lib/contract";
import { normalizeReading, normalizeWord } from "@/lib/pitch";
import { dayNumber, dayStartMs, TZ_OFFSET_MS } from "@/lib/time";
import { clampTo, errorMessage, HttpError, type IntRange } from "./errors";
import { env, type Db } from "./env";
import { checkMedia, checkVideo, MAX_PACKAGE_BYTES, MEDIA_KEY, PACKAGE_KEY, YOUTUBE_ID } from "./media";
import { CONTENT_TAGS, htmlMediaKeys, mediaRefStmts, noteMediaKeys, prepareNote, resolveDeck, sanitize, type NewNoteFields } from "./notes";
import { fieldShape, pitch } from "./shapes";
import { chunk, newQueueEdge, QUEUE_FOR_TYPE_SQL, selectRow, type NoteRow } from "./sql";
import { cuesWithLines } from "./watchLines";

export type VideoRow = typeof videos.$inferSelect;
export type VideoCardRow = typeof videoCards.$inferSelect;

/** The longest video a package may hold. */
export const MAX_VIDEO_S = 45 * 60;
/** Slack for float rounding between ffprobe's duration and the times in the help track, quiz and transcript. */
const EPS = 0.5;
/** A progress POST's watched seconds are capped, so a stuck or replayed request can't inflate the total much. */

// ---------- validation ----------

/** body_html: bold, line breaks, furigana and the "new word" highlight. No links, images, scripts or styles. */
const HELP_HTML: sanitizeHtml.IOptions = {
  allowedTags: ["b", "br", "ruby", "rt", "rp", "span"],
  allowedAttributes: { span: ["class"] },
  allowedClasses: { span: ["nw"] },
  nonTextTags: CONTENT_TAGS,
  disallowedTagsMode: "discard",
};
export const sanitizeHelpHtml = (html: string) => sanitizeHtml(html, HELP_HTML);

const key = z.string().regex(MEDIA_KEY, "a media key from create_upload_urls (media/<id>.<ext>)");
const seconds = z.number().finite().min(0);

export const HelpSegmentSchema = z
  .object({
    id: z.string().min(1).max(40),
    kind: z.enum(SEGMENT_KINDS),
    at: seconds.describe("Seconds in the source video where playback pauses and this segment shows (primer 0, recap = duration)."),
    level: z.union([z.literal(1), z.literal(2), z.literal(3)]).describe("The app shows segments of level 1 and 2 (one fixed amount of help); level 3 is never shown."),
    title: z.string().max(200).default(""),
    body_html: z.string().max(10_000).default("").describe("Limited HTML: b, br, ruby/rt/rp, span class=nw. Anything else is removed."),
    keywords: z.array(z.string().min(1).max(60)).max(12).default([]),
    image_key: key.nullable().default(null),
    narration_key: key.nullable().default(null).describe("A TTS mp3 (media key) that plays while the segment shows; the segment ends when it ends."),
    duration_s: z.number().finite().positive().max(600).describe("How long the segment shows without narration; also the feed's estimate of its length."),
    replay: z
      .object({ start: seconds, end: seconds, rate: z.number().min(0.25).max(2) })
      .nullable()
      .default(null),
  })
  .superRefine((s, ctx) => {
    if (s.kind === "replay" && !s.replay) ctx.addIssue({ code: "custom", path: ["replay"], message: "kind replay needs replay {start, end, rate}" });
    if (s.kind !== "replay" && s.replay) ctx.addIssue({ code: "custom", path: ["replay"], message: "only kind replay has a replay range" });
    if (s.replay && !(s.replay.end > s.replay.start)) ctx.addIssue({ code: "custom", path: ["replay"], message: "replay.end must be after replay.start" });
    if (s.replay && s.replay.end - s.replay.start > 120) ctx.addIssue({ code: "custom", path: ["replay"], message: "a replay is at most 120 s" });
  });

export const HelpTrackSchema = z
  .object({ segments: z.array(HelpSegmentSchema).max(80) })
  .superRefine((t, ctx) => {
    const seen = new Set<string>();
    t.segments.forEach((s, i) => {
      if (seen.has(s.id)) ctx.addIssue({ code: "custom", path: ["segments", i, "id"], message: `duplicate segment id ${s.id}` });
      seen.add(s.id);
    });
  });

export const TranscriptSchema = z
  .object({
    cues: z
      .array(
        z.object({
          i: z.number().int().min(0),
          start: seconds,
          end: seconds,
          text: z.string().min(1).max(CUE_TEXT_MAX),
          speaker: z.string().max(40).nullable().default(null),
        }),
      )
      .max(5000),
  })
  .superRefine((t, ctx) => {
    t.cues.forEach((c, k) => {
      if (c.i !== k) ctx.addIssue({ code: "custom", path: ["cues", k, "i"], message: `cue ${k} has i ${c.i}; i must be 0, 1, 2… in order` });
      if (!(c.end > c.start)) ctx.addIssue({ code: "custom", path: ["cues", k, "end"], message: "end must be after start" });
    });
  });

export const QuizItemSchema = z.object({
  start: seconds.describe("Clip start, seconds in the source video."),
  end: seconds.describe("Clip end (after start, at most 120 s later)."),
  question: z.string().min(1).max(1000).describe("The question, in Japanese."),
  reference: z.string().min(1).max(4000).describe("A reference answer, in Japanese."),
  key_points: z.array(z.string().min(1).max(500)).max(10).default([]).describe("What a full answer mentions, in Japanese."),
  question_en: z.string().min(1).max(1000).nullable().default(null).describe("The question in English, shown under the Japanese one."),
  reference_en: z.string().min(1).max(4000).nullable().default(null).describe("The reference answer in English, shown under the Japanese one."),
  key_points_en: z.array(z.string().min(1).max(500)).max(10).nullable().default(null).describe("The key points in English."),
});

/** A quiz item's English, as stored (null when the item has none). */
const quizEnglish = (q: { question_en: string | null; reference_en: string | null; key_points_en: string[] | null }) => ({
  questionEn: q.question_en,
  referenceEn: q.reference_en,
  keyPointsEnJson: q.key_points_en ? JSON.stringify(q.key_points_en) : null,
});
/** The English columns of a quiz row, for the views. */
export const quizEnglishView = (q: { questionEn: string | null; referenceEn: string | null; keyPointsEnJson: string | null }) => ({
  questionEn: q.questionEn,
  referenceEn: q.referenceEn,
  keyPointsEn: q.keyPointsEnJson ? (JSON.parse(q.keyPointsEnJson) as string[]) : [],
});

const { ai_instructions: _ai, previous_versions: _pv, ...cardFields } = fieldShape;
export const StagedCardSchema = z.object({
  cue: z.number().int().min(0).nullable().default(null).describe("Transcript cue index the card came from (★ on that line); null for none."),
  ...cardFields,
  pitch_accents: pitch.optional(),
  already_known: z
    .boolean()
    .default(false)
    .describe(
      "The learner already knows this word (it starts unticked in the Save sheet). Tango also checks their notes: a note with the same word_form and reading whose card is studied (learning/review) counts as known (ticking it updates that note in place, and restores the card if it is suspended); one whose card is still an unstudied new card (even suspended) does not: the card starts ticked and Save moves that existing card to the front of the new queue (unsuspended) and updates its note with this card's content instead of adding a note.",
    ),
});
export type StagedCard = z.infer<typeof StagedCardSchema>;

export const PublishShape = {
  kind: z
    .enum(VIDEO_KINDS)
    .default("hybrid")
    .describe("hybrid: a real Japanese video with a help track (the default). summary: a narrated Japanese summary we made of youtube_id; its help_track may be empty."),
  youtube_id: z
    .string()
    .regex(YOUTUBE_ID, "a YouTube video id")
    .describe("YouTube video id (for a summary: the source video it summarises); publishing the same kind and id again replaces that video."),
  title: z.string().min(1).max(300).describe("YouTube's title; for a summary, our Japanese title."),
  channel: z.string().max(200).default(""),
  source_lang: z
    .string()
    .regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/, "a language code such as ja or en")
    .default("ja")
    .describe("Language of the YouTube source video: ja (the default), en…"),
  source_title: z.string().min(1).max(300).nullable().default(null).describe("Summary: the source video's own title."),
  source_channel: z.string().min(1).max(200).nullable().default(null).describe("Summary: the source video's channel."),
  narrator: z.string().min(1).max(100).nullable().default(null).describe("Summary: the narration voice, e.g. gemini:Puck."),
  duration_s: z.number().positive().max(MAX_VIDEO_S, `videos are at most 45 minutes (${MAX_VIDEO_S} s)`).describe("Length of the source video in seconds (≤ 2700)."),
  domain: z.string().max(100).default("").describe("The domain it trains, e.g. 車・免許."),
  stats: z.object({
    coverage: z.number().min(0).max(100).nullable().default(null).describe("% of the transcript's tokens the learner knows."),
    speed: z.string().max(40).default("").describe("Speech speed label, e.g. slow, natural, fast."),
    speakers: z.number().int().min(0).max(50).nullable().default(null),
    difficulty: z.enum(VIDEO_DIFFICULTIES),
  }),
  video_key: z.string().max(200).describe("The video/<youtube_id>/<id>.mp4 key from create_upload_urls (content_type video/mp4), uploaded."),
  thumbnail_key: key.nullable().default(null).describe("Thumbnail image (media key), or null."),
  help_track: HelpTrackSchema,
  transcript: TranscriptSchema,
  quiz: z.array(QuizItemSchema).max(10).default([]),
  cards: z.array(StagedCardSchema).max(40).default([]),
};
export const PublishSchema = z.object(PublishShape);
export type PublishInput = z.infer<typeof PublishSchema>;

/** Validates publish_video's arguments (inline or from a package file), naming every bad field. */
export function parsePublish(raw: unknown, what = "publish_video"): PublishInput {
  const r = PublishSchema.safeParse(raw);
  if (r.success) return r.data;
  const issues = r.error.issues.slice(0, 12).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
  throw new HttpError(400, `Invalid ${what}: ${issues.join("; ")}${r.error.issues.length > 12 ? `; and ${r.error.issues.length - 12} more` : ""}`);
}

/** publish_video {package_key}: the same arguments as a JSON file in R2 (packages/<youtube_id>/<id>.json, uploaded via
 *  create_upload_urls with content_type application/json and the youtube_id), for a caller whose own request size is
 *  capped. Validated exactly like inline arguments; the file is deleted once the video is published. */
export async function publishVideoFromPackage(d: Db, key: string, now = Date.now()) {
  const m = PACKAGE_KEY.exec(key);
  if (!m) throw new HttpError(400, `Bad package_key ${key}: upload the package JSON via create_upload_urls (content_type application/json with youtube_id) and pass its packages/<youtube_id>/<id>.json key`);
  const { MEDIA } = env();
  const obj = await MEDIA.get(key);
  if (!obj) throw new HttpError(404, `Package ${key} not found: not uploaded yet, or already published`);
  if (obj.size > MAX_PACKAGE_BYTES) throw new HttpError(400, `Package ${key} is ${obj.size} bytes; at most ${MAX_PACKAGE_BYTES}`);
  let raw: unknown;
  try {
    raw = JSON.parse(await obj.text());
  } catch {
    throw new HttpError(400, `Package ${key} is not valid JSON`);
  }
  const input = parsePublish(raw, `package ${key}`);
  if (input.youtube_id !== m[1]) throw new HttpError(400, `Package ${key} was issued for youtube_id ${m[1]} but holds ${input.youtube_id}`);
  const r = await publishVideo(d, input, now);
  await MEDIA.delete(key);
  return { ...r, package_key: key };
}

/** Checks that cross fields (times inside the video, cue references), which zod's per-field shapes can't. */
function crossCheck(v: PublishInput) {
  const bad: string[] = [];
  const end = v.duration_s + EPS;
  v.help_track.segments.forEach((s, i) => {
    if (s.at > end) bad.push(`help_track.segments.${i}.at ${s.at} is past the end (${v.duration_s} s)`);
    if (s.replay && s.replay.end > end) bad.push(`help_track.segments.${i}.replay ends past the end of the video`);
  });
  v.transcript.cues.forEach((c, i) => c.start > end && bad.push(`transcript.cues.${i} starts past the end of the video`));
  v.quiz.forEach((q, i) => {
    if (!(q.end > q.start)) bad.push(`quiz.${i}: end must be after start`);
    if (q.end > end) bad.push(`quiz.${i} ends past the end of the video`);
    if (q.end - q.start > 120) bad.push(`quiz.${i}: a clip is at most 120 s`);
  });
  v.cards.forEach((c, i) => c.cue !== null && c.cue >= v.transcript.cues.length && bad.push(`cards.${i}.cue ${c.cue} is not a transcript cue (0–${v.transcript.cues.length - 1})`));
  if (bad.length) throw new HttpError(400, bad.join("; "));
}

// ---------- views ----------

const parseHelp = (v: Pick<VideoRow, "helpJson">) => JSON.parse(v.helpJson) as HelpTrack;
type Payload = NewNoteFields & { pitch_accents?: number[] };

const COUNTS_SQL = {
  cardsReady: sql<number>`(SELECT COUNT(*) FROM video_cards vc WHERE vc.video_id = videos.id AND vc.state = 'staged')`,
  cardsAdded: sql<number>`(SELECT COUNT(*) FROM video_cards vc WHERE vc.video_id = videos.id AND vc.state IN ('added', 'moved'))`,
};

/** When the mp4 was uploaded: the time in its key's ULID (issued 15 minutes at most before the PUT), else when the
 *  row was last published. */
export function videoUploadedAt(v: Pick<VideoRow, "videoKey" | "updatedAt">): number {
  const id = /\/([0-9A-HJKMNP-TV-Z]{26})\.mp4$/.exec(v.videoKey)?.[1];
  try {
    if (id) return decodeTime(id);
  } catch {
    /* not a ULID */
  }
  return v.updatedAt;
}

export function videoSummary(v: VideoRow, counts: { cardsReady: number; cardsAdded: number }, crtMs?: number, now = Date.now()): VideoSummary {
  const help = parseHelp(v);
  const expiresAt = videoUploadedAt(v) + VIDEO_SHOWN_MS;
  return {
    id: v.id,
    kind: v.kind,
    youtubeId: v.youtubeId,
    sourceLang: v.sourceLang,
    sourceTitle: v.sourceTitle,
    sourceChannel: v.sourceChannel,
    narrator: v.narrator,
    title: v.title,
    channel: v.channel,
    durationS: v.durationS,
    domain: v.domain,
    coverage: v.coverage,
    speed: v.speed,
    speakers: v.speakers,
    difficulty: v.difficulty,
    thumbUrl: mediaUrl(v.thumbKey),
    createdAt: v.createdAt,
    today: crtMs !== undefined && dayNumber(v.createdAt, crtMs) === dayNumber(now, crtMs),
    helpS: { "3": lengthWithHelp(0, help, 3), "2": lengthWithHelp(0, help, 2) },
    cardsReady: Number(counts.cardsReady),
    cardsAdded: Number(counts.cardsAdded),
    positionS: v.positionS,
    maxPositionS: reportedMaxPosition(v),
    watchedS: v.watchedS,
    completedAt: v.completedAt,
    rating: v.rating,
    stars: v.stars,
    expiresAt,
    expired: now >= expiresAt,
  };
}

export function cardView(r: VideoCardRow, suspended = false): VideoCardView {
  const p = JSON.parse(r.payloadJson) as Payload;
  return {
    id: r.id,
    position: r.position,
    cue: r.cue,
    state: r.state,
    noteId: r.noteId,
    wordForm: r.wordForm,
    reading: p.reading ?? "",
    sentenceHtml: p.sentence,
    pictureUrl: mediaUrl(p.picture_key),
    sentenceAudioUrl: mediaUrl(p.sentence_audio_key),
    suspended,
  };
}

export const VIDEOS_LIMIT: IntRange = { min: 1, max: 200, default: 30 };

/** Newest first. `status` all includes archived videos; `kind` keeps one kind (absent: both). `hideExpired` (the feed)
 *  leaves out videos whose mp4 is past the retention window (VIDEO_RETENTION_DAYS): R2's lifecycle rule deletes it, so
 *  it could not play. */
export async function listVideos(
  d: Db,
  o: { status?: "ready" | "archived" | "all"; kind?: VideoKind; limit?: number; crtMs?: number; hideExpired?: boolean; now?: number } = {},
) {
  const status = o.status ?? "ready";
  const now = o.now ?? Date.now();
  // Expired in SQL, before the limit: the mp4 key ends in <ULID>.mp4 (VIDEO_KEY), and a ULID's first 10 characters are
  // its time, sortable as text. So "uploaded after the cutoff" is a string comparison (same rule as videoSummary).
  const fresh = o.hideExpired ? sql`substr(${videos.videoKey}, -30, 10) > ${encodeTime(Math.max(0, now - VIDEO_SHOWN_MS), 10)}` : undefined;
  const rows = await d
    .select({ v: videos, ...COUNTS_SQL })
    .from(videos)
    .where(and(status === "all" ? undefined : eq(videos.status, status), o.kind ? eq(videos.kind, o.kind) : undefined, fresh))
    .orderBy(desc(videos.createdAt), desc(videos.id))
    .limit(clampTo(VIDEOS_LIMIT, o.limit));
  const out = rows.map((r) => videoSummary(r.v, r, o.crtMs, now));
  return o.hideExpired ? out.filter((v) => !v.expired) : out;
}

/** "today" | "unwatched" | "domain:<d>", else a 400. */
export function parseFeedFilter(raw: string | undefined): FeedFilter | undefined {
  if (!raw) return undefined;
  if (raw === "today" || raw === "unwatched" || (raw.startsWith("domain:") && raw.length > 7 && raw.length <= 107)) return raw as FeedFilter;
  throw new HttpError(400, "filter must be today, unwatched or domain:<domain>");
}

/** Watch Home: ready, not expired, not yet watched videos of `kind` (absent: both), newest first, a page at a time (`next` as in
 *  watchHistory), kept to `filter` in SQL so a filter sees every video, not only the newest page. `facets` (today's
 *  count, the domains) are over every video of the kind, whatever the filter. */
export async function watchFeed(
  d: Db,
  o: { kind?: VideoKind; filter?: FeedFilter; cursor?: PageCursor | null; limit?: number; crtMs?: number; now?: number } = {},
): Promise<FeedResponse> {
  const now = o.now ?? Date.now();
  const limit = clampTo(VIDEOS_LIMIT, o.limit);
  const fresh = sql`substr(${videos.videoKey}, -30, 10) > ${encodeTime(Math.max(0, now - VIDEO_SHOWN_MS), 10)}`;
  // Watched (completed) videos leave Home: History has them. Facets count the same set.
  const base = and(eq(videos.status, "ready"), isNull(videos.completedAt), o.kind ? eq(videos.kind, o.kind) : undefined, fresh);
  // "Today" as videoSummary has it (same day number since the collection's creation); never, without one.
  const start = o.crtMs === undefined ? null : dayStartMs(dayNumber(now, o.crtMs), o.crtMs);
  const today = start === null ? sql`0` : and(gte(videos.createdAt, start), sql`${videos.createdAt} < ${start + 86_400_000}`)!;
  const f = o.filter;
  const filter =
    f === "today" ? today : f === "unwatched" ? undefined /* every Home video is unwatched now; still accepted from older clients */ : f?.startsWith("domain:") ? eq(videos.domain, f.slice(7)) : undefined;
  const c = o.cursor;
  const after = c ? or(sql`${videos.createdAt} < ${c.ms}`, and(sql`${videos.createdAt} = ${c.ms}`, sql`${videos.id} < ${c.id}`)) : undefined;
  const [rows, facetRows] = await Promise.all([
    d
      .select({ v: videos, ...COUNTS_SQL })
      .from(videos)
      .where(and(base, filter, after))
      .orderBy(desc(videos.createdAt), desc(videos.id))
      .limit(limit + 1),
    d
      .select({ domain: videos.domain, today: sql<number>`SUM(CASE WHEN ${today} THEN 1 ELSE 0 END)`, newest: sql<number>`MAX(${videos.createdAt})` })
      .from(videos)
      .where(base)
      .groupBy(videos.domain),
  ]);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    videos: page.map((r) => videoSummary(r.v, r, o.crtMs, now)).filter((v) => !v.expired),
    next: rows.length > limit && last ? encodeCursor(last.v.createdAt, last.v.id) : null,
    facets: {
      today: facetRows.reduce((n, r) => n + Number(r.today ?? 0), 0),
      domains: facetRows
        .filter((r) => r.domain)
        .sort((a, b) => Number(b.newest) - Number(a.newest))
        .map((r) => r.domain),
    },
  };
}

/** A video by id, or by youtube_id (and `kind`, when given), else a 404. A youtube_id with both a hybrid and a summary
 *  needs the id or the kind (409): guessing could archive or report on the wrong one. */
export async function videoRow(d: Db, ref: string, kind?: VideoKind): Promise<VideoRow> {
  const rows = await d
    .select()
    .from(videos)
    .where(or(eq(videos.id, ref), and(eq(videos.youtubeId, ref), kind ? eq(videos.kind, kind) : undefined)))
    .limit(3);
  const v = rows.find((r) => r.id === ref && (!kind || r.kind === kind)) ?? (rows.length === 1 && (!kind || rows[0].kind === kind) ? rows[0] : undefined);
  if (v) return v;
  if (rows.filter((r) => r.youtubeId === ref).length > 1)
    throw new HttpError(409, `youtube_id ${ref} has both a hybrid and a summary video: pass the video id, or kind (hybrid or summary)`);
  throw new HttpError(404, `No video ${ref}${kind ? ` of kind ${kind}` : ""}`);
}

export async function videoDetail(d: Db, ref: string, crtMs?: number, kind?: VideoKind): Promise<VideoDetail> {
  const v = await videoRow(d, ref, kind);
  const [vcards, items, answers, mine, deck] = await Promise.all([
    d.select().from(videoCards).where(eq(videoCards.videoId, v.id)).orderBy(asc(videoCards.position), asc(videoCards.id)),
    d.select().from(quizItems).where(eq(quizItems.videoId, v.id)).orderBy(asc(quizItems.position)),
    d.select().from(quizAnswers).where(eq(quizAnswers.videoId, v.id)).orderBy(asc(quizAnswers.answeredAt), asc(quizAnswers.id)),
    d.select().from(mineRequests).where(eq(mineRequests.videoId, v.id)).orderBy(asc(mineRequests.createdAt)),
    resolveDeck(d).catch(() => null),
  ]);
  // The latest answer per item (a rewatch can answer again).
  const latest = new Map(answers.map((a) => [a.quizItemId, a]));
  const counts = { cardsReady: vcards.filter((c) => c.state === "staged").length, cardsAdded: vcards.filter((c) => isSavedCard(c.state)).length };
  const cues = await cuesWithLines(d, v.id, (JSON.parse(v.transcriptJson) as Transcript).cues);
  const restorable = await restorableIds(d, vcards);
  return {
    video: { ...videoSummary(v, counts, crtMs), videoUrl: mediaUrl(v.videoKey)!, savedAt: v.savedAt },
    help: parseHelp(v),
    transcript: { cues },
    cards: vcards.map((c) => cardView(c, restorable.has(c.id))),
    quiz: items.map((q): QuizItemView => {
      const a = latest.get(q.id);
      return {
        id: q.id,
        position: q.position,
        startS: q.startS,
        endS: q.endS,
        question: q.question,
        reference: q.reference,
        keyPoints: JSON.parse(q.keyPointsJson) as string[],
        ...quizEnglishView(q),
        answer: a ? { id: a.id, answerText: a.answerText, selfRating: a.selfRating, answeredAt: a.answeredAt, feedbackText: a.feedbackText } : null,
      };
    }),
    mine: mine.map((m): MineRequestView => ({ id: m.id, cue: m.cue, status: m.status, createdAt: m.createdAt, word: m.word })),
    deckId: deck?.id ?? null,
  };
}

/** A page cursor for History and Saved cards: `<ms>.<id>` of the last item shown (both lists sort by time, then id). */
export type PageCursor = { ms: number; id: string };
export const encodeCursor = (ms: number, id: string) => `${ms}.${id}`;
export function parseCursor(raw: string | undefined): PageCursor | null {
  if (raw == null || raw === "") return null;
  const m = /^(\d{1,15})\.([0-9A-Za-z_-]{1,64})$/.exec(raw);
  if (!m) throw new HttpError(400, "cursor must be the `next` value of the previous page");
  return { ms: Number(m[1]), id: m[2] };
}

export const HISTORY_LIMIT: IntRange = { min: 1, max: 100, default: 30 };

/** The Watch History tab: watched (completed) videos, the latest completion first, a page at a time (`next` is the
 *  cursor for the page after, null on the last one). Archived videos are left out; an expired one stays listed (its
 *  cards and answers are kept) and is marked `expired`. `kind` keeps one kind (absent: both). */
export async function watchHistory(d: Db, o: { limit?: number; cursor?: PageCursor | null; kind?: VideoKind; crtMs?: number; now?: number } = {}): Promise<{ videos: VideoSummary[]; next: string | null }> {
  const now = o.now ?? Date.now();
  const limit = clampTo(HISTORY_LIMIT, o.limit);
  const c = o.cursor;
  const rows = await d
    .select({ v: videos, ...COUNTS_SQL })
    .from(videos)
    .where(
      and(
        eq(videos.status, "ready"),
        isNotNull(videos.completedAt),
        o.kind ? eq(videos.kind, o.kind) : undefined,
        c ? or(sql`${videos.completedAt} < ${c.ms}`, and(sql`${videos.completedAt} = ${c.ms}`, sql`${videos.id} < ${c.id}`)) : undefined,
      ),
    )
    .orderBy(desc(videos.completedAt), desc(videos.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return { videos: page.map((r) => videoSummary(r.v, r, o.crtMs, now)), next: rows.length > limit && last ? encodeCursor(last.v.completedAt!, last.v.id) : null };
}

/** Saved cards pages by video group, so a group always comes whole. */
export const SAVED_GROUPS_LIMIT: IntRange = { min: 1, max: 100, default: 20 };

/** The Watch Saved cards tab: cards the learner saved from videos (added, or their existing new card moved; notes not deleted), grouped by video, the latest Save first,
 *  a page of groups at a time (`next` as in watchHistory), of one `kind` when given; each group has all its cards, in video order. Read-only. */
export async function savedCards(d: Db, o: { limit?: number; cursor?: PageCursor | null; kind?: VideoKind; now?: number } = {}): Promise<{ groups: SavedCardsGroup[]; next: string | null }> {
  const now = o.now ?? Date.now();
  const limit = clampTo(SAVED_GROUPS_LIMIT, o.limit);
  const c = o.cursor;
  const live = and(inArray(videoCards.state, ["added", "moved"]), isNull(notes.deletedAt));
  const savedAt = sql<number>`max(${videoCards.updatedAt})`;
  const heads = await d
    .select({ videoId: videoCards.videoId, savedAt })
    .from(videoCards)
    .innerJoin(notes, eq(notes.id, videoCards.noteId))
    .innerJoin(videos, eq(videos.id, videoCards.videoId))
    .where(and(live, o.kind ? eq(videos.kind, o.kind) : undefined))
    .groupBy(videoCards.videoId)
    .having(c ? or(sql`${savedAt} < ${c.ms}`, and(sql`${savedAt} = ${c.ms}`, sql`${videoCards.videoId} < ${c.id}`)) : undefined)
    .orderBy(desc(savedAt), desc(videoCards.videoId))
    .limit(limit + 1);
  const page = heads.slice(0, limit);
  if (!page.length) return { groups: [], next: null };
  const ids = page.map((h) => h.videoId);
  const rows = await d
    .select({ c: videoCards, v: videos })
    .from(videoCards)
    .innerJoin(videos, eq(videos.id, videoCards.videoId))
    .innerJoin(notes, eq(notes.id, videoCards.noteId))
    .where(and(live, inArray(videoCards.videoId, ids)))
    .orderBy(asc(videoCards.position), asc(videoCards.id));
  // In page order (latest Save first); each group's cards in video order.
  const byVideo = new Map<string, (typeof rows)[number][]>();
  for (const r of rows) byVideo.set(r.v.id, [...(byVideo.get(r.v.id) ?? []), r]);
  const groups = page.flatMap((h): SavedCardsGroup[] => {
    const rs = byVideo.get(h.videoId);
    if (!rs) return [];
    const v = rs[0].v;
    const expired = now >= videoUploadedAt(v) + VIDEO_SHOWN_MS;
    return [{ video: { id: v.id, kind: v.kind, title: v.title, channel: v.channel, durationS: v.durationS, thumbUrl: mediaUrl(v.thumbKey), expired, sourceLang: v.sourceLang, sourceTitle: v.sourceTitle }, savedAt: Number(h.savedAt), cards: rs.map((r) => cardView(r.c)) }];
  });
  const last = page[page.length - 1];
  return { groups, next: heads.length > limit ? encodeCursor(Number(last.savedAt), last.videoId) : null };
}

// ---------- publish (MCP) ----------

/** The staged payload as stored: the create_note fields, HTML sanitised as a note's would be. */
function stagedPayload(c: StagedCard): Payload {
  const { cue: _cue, already_known: _known, ...f } = c;
  return {
    ...f,
    sentence: sanitize(f.sentence),
    ...(f.explanation !== undefined ? { explanation: sanitize(f.explanation) } : {}),
    ...(f.english !== undefined ? { english: sanitize(f.english) } : {}),
  };
}

const wordKey = (word: string, reading: string | undefined) => `${normalizeWord(word)}\t${(reading ?? "").trim()}`;

/** A card Save can move instead of adding a note: the learner's unstudied new card. A buried or suspended one is fine: the move
 *  puts it in queue 'new', which unburies or restores it (a suspended word met again in a video comes back). */
const movable = (c: { type: string; queue: string } | null | undefined) => !!c && c.type === "new";

/** What the learner already has for each "word\treading" (wordKey) of the given cards, from their live notes: `known` when any
 *  matching note's card is studied (learning, review, relearning) or missing; otherwise `move` with the note
 *  of their unstudied new card (the one earliest in its new queue), which Save moves to the front instead of adding a
 *  note. Words without a live note are absent. */
async function existingWords(d: Db, list: { word_form: string; reading: string }[]) {
  const words = [...new Set(list.map((c) => normalizeWord(c.word_form)))];
  const found = new Map<string, { noteId: string; type: string; queue: string; pos: number | null }[]>();
  for (const part of chunk(words)) {
    const rows = await d
      .select({ id: notes.id, w: notes.wordForm, r: notes.reading, type: cards.type, queue: cards.queue, pos: cards.newPosition })
      .from(notes)
      .leftJoin(cards, eq(cards.noteId, notes.id))
      .where(and(inArray(notes.wordForm, part), isNull(notes.deletedAt)));
    for (const r of rows) {
      const k = `${r.w}\t${r.r}`;
      found.set(k, [...(found.get(k) ?? []), { noteId: r.id, type: r.type ?? "", queue: r.queue ?? "", pos: r.pos }]);
    }
  }
  const out = new Map<string, { known: true } | { known: false; noteId: string }>();
  for (const [k, hits] of found) {
    if (!hits.every(movable)) out.set(k, { known: true });
    else out.set(k, { known: false, noteId: hits.sort((a, b) => (a.pos ?? Infinity) - (b.pos ?? Infinity))[0].noteId });
  }
  return out;
}

/** Creates the video, or replaces the one with this kind and youtube_id. A replace rewrites the metadata, help track and
 *  transcript; drops the staged cards the learner has not acted on and stages the new ones (a new card whose word was
 *  already added, moved or skipped from this video is left out), so their classification is recomputed against their
 *  deck as it is now; replaces the quiz only while it has no answers; and keeps the learner's progress, rating, mine requests
 *  and answers.
 *
 *  Each new card is classified against the learner's live notes with the same word_form and reading (existingWords): a word they
 *  really knows (or `already_known` in the input) is staged already_known (unticked); a word whose note's card is an
 *  unstudied new card (suspended or not) is staged with that note_id ("in the deck": ticked, and Save moves that card
 *  forward and updates its note with this card's content instead of adding a note). Only the first card of a video per existing note gets it; a second card for the same note starts
 *  already_known. */
export async function publishVideo(d: Db, input: PublishInput, now = Date.now()) {
  crossCheck(input);
  await checkVideo(input.video_key, input.youtube_id);
  const keys = new Set<string>();
  if (input.thumbnail_key) keys.add(input.thumbnail_key);
  for (const s of input.help_track.segments) for (const k of [s.image_key, s.narration_key]) if (k) keys.add(k);
  for (const c of input.cards) for (const k of [c.sentence_audio_key, c.explanation_audio_key, c.picture_key]) if (k) keys.add(k);
  for (const k of keys) await checkMedia(d, k);

  const help: HelpTrack = {
    segments: input.help_track.segments.map((s) => ({ ...s, body_html: sanitizeHelpHtml(s.body_html) })).sort((a, b) => a.at - b.at),
  };
  const transcript: Transcript = input.transcript;
  const existing = await d.query.videos.findFirst({ where: and(eq(videos.kind, input.kind), eq(videos.youtubeId, input.youtube_id)) });
  const videoId = existing?.id ?? ulid(now);
  const meta = {
    sourceLang: input.source_lang,
    sourceTitle: input.source_title,
    sourceChannel: input.source_channel,
    narrator: input.narrator,
    title: input.title,
    channel: input.channel,
    durationS: input.duration_s,
    domain: input.domain,
    coverage: input.stats.coverage,
    speed: input.stats.speed,
    speakers: input.stats.speakers,
    difficulty: input.stats.difficulty,
    videoKey: input.video_key,
    thumbKey: input.thumbnail_key,
    helpJson: JSON.stringify(help),
    transcriptJson: JSON.stringify(transcript),
    status: "ready" as const,
    updatedAt: now,
  };

  const kept = existing ? await d.select().from(videoCards).where(and(eq(videoCards.videoId, videoId), inArray(videoCards.state, ["added", "moved", "skipped"]))) : [];
  const keptWords = new Set(kept.map((k) => k.wordForm));
  const have = await existingWords(d, input.cards);
  // Video order: by the cue's start time in the (new) transcript, cards without a cue last. Kept cards and new ones
  // are numbered together, so Save's queue order (by position) follows the video after a republish too; ties keep
  // the kept cards' old order, then the order given.
  const cueStart = (cue: number | null) => (cue === null ? Infinity : (transcript.cues[cue]?.start ?? Infinity));
  const fresh = input.cards.map((c, i) => ({ c, i })).filter(({ c }) => !keptWords.has(normalizeWord(c.word_form)));
  const ordered = [
    ...kept.map((k) => ({ start: cueStart(k.cue), tie: [0, k.position] as const, kept: k, fresh: null })),
    ...fresh.map((f) => ({ start: cueStart(f.c.cue), tie: [1, f.i] as const, kept: null, fresh: f })),
  ].sort((a, b) => a.start - b.start || a.tie[0] - b.tie[0] || a.tie[1] - b.tie[1]);
  const position = new Map(ordered.map((o, n) => [o.kept?.id ?? o.fresh!, n] as const));
  const moved = kept.filter((k) => position.get(k.id) !== k.position);
  // In video order, so the first card for an existing note is the one that moves it.
  const claimed = new Set(kept.map((k) => k.noteId).filter((n) => n !== null));
  const cardRows: VideoCardRow[] = fresh
    .map((f) => ({ c: f.c, pos: position.get(f)! }))
    .sort((a, b) => a.pos - b.pos)
    .map(({ c, pos }) => {
      const h = c.already_known ? ({ known: true } as const) : have.get(wordKey(c.word_form, c.reading));
      const noteId = h && !h.known && !claimed.has(h.noteId) ? h.noteId : null;
      if (noteId) claimed.add(noteId);
      return {
        id: ulid(now),
        videoId,
        position: pos,
        cue: c.cue,
        wordForm: normalizeWord(c.word_form),
        payloadJson: JSON.stringify(stagedPayload(c)),
        state: h && !noteId ? "already_known" : "staged",
        source: "publish",
        noteId,
        createdAt: now,
        updatedAt: now,
      };
    });

  const answered = existing ? await d.select({ id: quizAnswers.id }).from(quizAnswers).where(eq(quizAnswers.videoId, videoId)).limit(1) : [];
  const replaceQuiz = !answered.length;
  const quizRows = input.quiz.map((q, n) => ({
    id: ulid(now),
    videoId,
    position: n,
    startS: q.start,
    endS: q.end,
    question: q.question,
    reference: q.reference,
    keyPointsJson: JSON.stringify(q.key_points),
    ...quizEnglish(q),
  }));
  // A quiz with answers is kept, but its English is still brought up to date from the new item at the same position,
  // field by field, and only where the English translates the Japanese that is kept: question_en when the Japanese
  // question is unchanged; reference_en only when the reference is unchanged too; key_points_en only when the key
  // points are unchanged too. A field the new item leaves out (null) keeps the stored English. Answers are untouched.
  const keptQuiz = replaceQuiz ? [] : await d.select().from(quizItems).where(eq(quizItems.videoId, videoId)).orderBy(asc(quizItems.position));
  const englishUpdates = keptQuiz.flatMap((old) => {
    const q = input.quiz[old.position];
    if (!q || q.question.trim() !== old.question.trim()) return [];
    const en = quizEnglish(q);
    const set: Partial<typeof en> = {};
    if (en.questionEn !== null) set.questionEn = en.questionEn;
    if (en.referenceEn !== null && q.reference.trim() === old.reference.trim()) set.referenceEn = en.referenceEn;
    if (en.keyPointsEnJson !== null && JSON.stringify(q.key_points) === old.keyPointsJson) set.keyPointsEnJson = en.keyPointsEnJson;
    return Object.keys(set).length ? [d.update(quizItems).set(set).where(eq(quizItems.id, old.id))] : [];
  });

  const stmts = [
    existing
      ? d.update(videos).set(meta).where(eq(videos.id, videoId))
      : d.insert(videos).values({ id: videoId, kind: input.kind, youtubeId: input.youtube_id, createdAt: now, ...meta }),
    d.delete(videoCards).where(and(eq(videoCards.videoId, videoId), inArray(videoCards.state, ["staged", "already_known"]))),
    ...moved.map((k) => d.update(videoCards).set({ position: position.get(k.id)! }).where(eq(videoCards.id, k.id))),
    ...cardRows.map((r) => d.insert(videoCards).values(r)),
    ...(replaceQuiz ? [d.delete(quizItems).where(eq(quizItems.videoId, videoId)), ...quizRows.map((q) => d.insert(quizItems).values(q))] : englishUpdates),
  ];
  await d.batch(stmts as unknown as Parameters<typeof d.batch>[0]);
  return {
    id: videoId,
    kind: input.kind,
    youtube_id: input.youtube_id,
    replaced: !!existing,
    cards: {
      staged: cardRows.filter((r) => r.state === "staged").length,
      in_deck: cardRows.filter((r) => r.state === "staged" && r.noteId).length,
      already_known: cardRows.filter((r) => r.state === "already_known").length,
      kept_from_before: kept.length,
      left_out_as_already_decided: input.cards.length - fresh.length,
    },
    quiz: replaceQuiz
      ? { items: quizRows.length, with_english: quizRows.filter((q) => q.questionEn).length }
      : {
          items: 0,
          kept: "the quiz already has answers, so the old quiz was kept; only its English was updated: question_en where the Japanese question is unchanged at the same position, reference_en and key_points_en only where the reference / key points are unchanged too; English left out keeps what was stored",
          english_updated: englishUpdates.length,
        },
    help_segments: help.segments.length,
    length_with_help_s: { "3": lengthWithHelp(input.duration_s, help, 3), "2": lengthWithHelp(input.duration_s, help, 2) },
  };
}

export async function archiveVideo(d: Db, ref: string, archived = true, now = Date.now(), kind?: VideoKind) {
  const v = await videoRow(d, ref, kind);
  await d.update(videos).set({ status: archived ? "archived" : "ready", updatedAt: now }).where(eq(videos.id, v.id));
  return { id: v.id, kind: v.kind, youtube_id: v.youtubeId, status: archived ? "archived" : "ready" };
}

/** States whose card is not a note yet, so its payload is still the card's content. In added/moved the note is the
 *  source of truth (update_note). */
const EDITABLE_CARD_STATES = ["staged", "already_known", "skipped"] as const satisfies readonly VideoCardState[];
const MEDIA_FIELDS = ["sentence_audio_key", "explanation_audio_key", "picture_key"] as const;
const HTML_FIELDS = ["explanation", "english"] as const;
export type VideoCardEdit = { id: string } & Partial<Record<(typeof MEDIA_FIELDS)[number] | (typeof HTML_FIELDS)[number], string>>;

/** update_video_cards: change some payload fields of 見る cards that are not notes yet, without a republish. Each item
 *  stands alone: a bad one is reported in its result and the rest still apply. */
export async function updateVideoCards(d: Db, items: VideoCardEdit[]) {
  const results: ({ id: string; ok: true; state: VideoCardState; updated_fields: string[] } | { id: string; ok: false; error: string })[] = [];
  for (const item of items) {
    try {
      results.push({ id: item.id, ok: true, ...(await updateVideoCard(d, item)) });
    } catch (e) {
      results.push({ id: item.id, ok: false, error: errorMessage(e) });
    }
  }
  return { updated: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results };
}

async function updateVideoCard(d: Db, item: VideoCardEdit) {
  const { id, ...edit } = item;
  const fields = [...MEDIA_FIELDS, ...HTML_FIELDS].filter((k) => edit[k] !== undefined);
  if (!fields.length) throw new HttpError(400, "Nothing to change: pass at least one of " + [...MEDIA_FIELDS, ...HTML_FIELDS].join(", "));
  const row = await d.query.videoCards.findFirst({ where: eq(videoCards.id, id) });
  if (!row) throw new HttpError(404, `No video card ${id}`);
  if (!(EDITABLE_CARD_STATES as readonly string[]).includes(row.state))
    throw new HttpError(409, `Video card ${id} is ${row.state}: its note ${row.noteId ?? "(none)"} is the source of truth now; change it with update_note on that note_id`);
  // Validated as publish_video does: registered (or freshly uploaded), allowed type, within the size limit.
  const set: Partial<Payload> = {};
  for (const k of MEDIA_FIELDS) if (edit[k] !== undefined) set[k] = edit[k];
  for (const k of HTML_FIELDS) if (edit[k] !== undefined) set[k] = sanitize(edit[k]); // as stagedPayload does at publish
  // The new keys and every media the new HTML references (/m/ images, [sound:] tags), so Save can't fail on one later.
  const keys = new Set(MEDIA_FIELDS.flatMap((k) => set[k] ?? []));
  for (const k of HTML_FIELDS) for (const key of htmlMediaKeys(set[k] ?? "")) keys.add(key);
  for (const k of keys) await checkMedia(d, k);
  const payloadJson = JSON.stringify({ ...(JSON.parse(row.payloadJson) as Payload), ...set });
  // payload_json only. updated_at is deliberately left alone: it is when the learner decided on the card (Save/skip), read back as
  // their activity by list_watch_activity and as "saved at"; a content fix by the agent is not their activity.
  // Guarded on the state and payload just read, so a Save (or another edit) landing in between is not overwritten.
  const done = await d
    .update(videoCards)
    .set({ payloadJson })
    .where(and(eq(videoCards.id, id), eq(videoCards.payloadJson, row.payloadJson), inArray(videoCards.state, [...EDITABLE_CARD_STATES])))
    .returning({ id: videoCards.id });
  if (!done.length) throw new HttpError(409, `Video card ${id} changed while updating (Saved, or edited at the same time); get_video and retry`);
  return { state: row.state, updated_fields: fields };
}

// ---------- the learner's side (web) ----------

export async function recordProgress(d: Db, ref: string, p: { position_s: number; watched_delta_s: number }, now = Date.now()) {
  const v = await videoRow(d, ref);
  const pos = Math.max(0, Math.min(p.position_s, v.durationS));
  const delta = Math.max(0, Math.min(p.watched_delta_s, PROGRESS_MAX_DELTA_S));
  await d
    .update(videos)
    .set({ positionS: pos, maxPositionS: sql`MAX(${videos.maxPositionS}, ${pos})`, watchedS: sql`${videos.watchedS} + ${delta}`, lastWatchedAt: now })
    .where(eq(videos.id, v.id));
  return { ok: true };
}

/** The furthest point as reported (API, MCP): the whole video once completed. The column itself keeps the furthest
 *  point really played, so "Mark unwatched" can go back to it from any session (#46). */
export const reportedMaxPosition = (v: Pick<VideoRow, "completedAt" | "maxPositionS" | "durationS">) => (v.completedAt ? v.durationS : v.maxPositionS);

/** Marks the video watched (the end of the video, or "Mark watched"). `max_position_s` is left as played: a completed
 *  video reports its whole length (reportedMaxPosition) without the real furthest point being overwritten (#46). */
export async function completeVideo(d: Db, ref: string, now = Date.now()) {
  const v = await videoRow(d, ref);
  await d.update(videos).set({ completedAt: sql`COALESCE(${videos.completedAt}, ${now})` }).where(eq(videos.id, v.id));
  return { ok: true };
}

/** Undoes a completion ("Mark unwatched", or Undo after "Mark watched"): the video counts as not watched again, and its
 *  furthest point is the one really played, which completeVideo no longer overwrites. `positionS` is where the player is
 *  now (played but not yet posted as progress): it can only raise the furthest point (MAX), never lower it. One UPDATE,
 *  computed from the row as it is then, so a progress post landing alongside is never overwritten. A row completed
 *  before #46 keeps the whole length it was given: it can't be told from a video really played to the end, and a full
 *  bar is better than losing real progress. */
export async function uncompleteVideo(d: Db, ref: string, positionS?: number) {
  const v = await videoRow(d, ref);
  const pos = Math.max(0, positionS ?? 0);
  await d
    .update(videos)
    .set({ completedAt: null, maxPositionS: sql`MIN(${videos.durationS}, MAX(${videos.maxPositionS}, ${pos}))` })
    .where(eq(videos.id, v.id));
  return { ok: true };
}

export async function rateVideo(d: Db, ref: string, rating: VideoRating, now = Date.now()) {
  if (!VIDEO_RATINGS.includes(rating)) throw new HttpError(400, `rating must be one of ${VIDEO_RATINGS.join(", ")}`);
  const v = await videoRow(d, ref);
  await d.update(videos).set({ rating, ratedAt: now }).where(eq(videos.id, v.id));
  return { ok: true };
}

/** How much the learner liked a video: 1–5 stars, or null to clear. Sets rated_at too, so list_watch_activity picks it up. */
export async function starVideo(d: Db, ref: string, stars: number | null, now = Date.now()) {
  if (stars !== null && !(Number.isInteger(stars) && stars >= 1 && stars <= VIDEO_STARS_MAX)) throw new HttpError(400, `stars must be 1–${VIDEO_STARS_MAX} or null`);
  const v = await videoRow(d, ref);
  await d.update(videos).set({ stars, ratedAt: now }).where(eq(videos.id, v.id));
  return { ok: true, stars };
}

/** The learner's existing live notes for ticked already_known cards known at publish (no note_id), by video card id: same normalised word_form and trimmed
 *  reading as publishVideo's `known` check (knownWords). Several matches: the one with the most reviews (cards.reps),
 *  then the oldest. Only the first card in video order for a note updates it; a later card for the same note gets
 *  `linkedTo` (that first card's id) and is only linked to the note, so one Save never makes a duplicate for a known
 *  word and two in-place updates never race on one note version. `suspended`: a card of that note is suspended (the
 *  update restores it); `cards`: that note's cards at the versions read (cardsAsRead). */
async function replaceTargets(d: Db, rows: VideoCardRow[]) {
  const out = new Map<string, { note: NoteRow; cardId: string | null; linkedTo: string | null; suspended: boolean; cards: { id: string; version: number }[] }>();
  if (!rows.length) return out;
  const words = [...new Set(rows.map((r) => r.wordForm))];
  const found: { note: NoteRow; cardId: string | null; reps: number; queue: string | null; version: number | null }[] = [];
  for (const part of chunk(words)) {
    const hits = await d
      .select({ note: notes, cardId: cards.id, reps: cards.reps, queue: cards.queue, version: cards.version })
      .from(notes)
      .leftJoin(cards, eq(cards.noteId, notes.id))
      .where(and(inArray(notes.wordForm, part), isNull(notes.deletedAt)));
    found.push(...hits.map((h) => ({ note: h.note, cardId: h.cardId, reps: h.reps ?? 0, queue: h.queue, version: h.version })));
  }
  found.sort((a, b) => b.reps - a.reps || a.note.createdAt - b.note.createdAt || (a.note.id < b.note.id ? -1 : 1));
  const first = new Map<string, string>(); // note id → the video card that updates it
  for (const r of rows) {
    const reading = ((JSON.parse(r.payloadJson) as Payload).reading ?? "").trim();
    const hit = found.find((f) => f.note.wordForm === r.wordForm && f.note.reading === reading);
    if (!hit) continue;
    const linkedTo = first.get(hit.note.id) ?? null;
    if (!linkedTo) first.set(hit.note.id, r.id);
    const same = found.filter((f) => f.note.id === hit.note.id);
    const suspended = same.some((f) => f.queue === "suspended");
    const noteCards = same.flatMap((f) => (f.cardId !== null && f.version !== null ? [{ id: f.cardId, version: f.version }] : []));
    out.set(r.id, { note: hit.note, cardId: hit.cardId, linkedTo, suspended, cards: noteCards });
  }
  return out;
}

/** The ids of `rows`' already_known cards with no note_id whose in-place update target (replaceTargets) has a suspended
 *  card: the Save sheet says ticking them restores it. */
async function restorableIds(d: Db, rows: VideoCardRow[]) {
  const targets = await replaceTargets(d, rows.filter((r) => r.state === "already_known" && !r.noteId));
  return new Set([...targets].filter(([, t]) => t.suspended).map(([id]) => id));
}

/** SQL: note `noteId` has exactly the cards `list`, each still at the version read. A suspend, unsuspend or review in
 *  between bumps a card's version, so a write planned from what was read (e.g. whether to restore) fails instead. */
function cardsAsRead(noteId: string, list: { id: string; version: number }[]) {
  const total = sql`(SELECT COUNT(*) FROM cards WHERE note_id = ${noteId}) = ${list.length}`;
  if (!list.length) return total;
  const keys = list.map((c) => `${c.id}:${c.version}`);
  return sql`${total} AND (SELECT COUNT(*) FROM cards WHERE note_id = ${noteId} AND (id || ':' || version) IN (${sql.join(
    keys.map((k) => sql`${k}`),
    sql`, `,
  )})) = ${list.length}`;
}

const plainText = (html: string) =>
  sanitizeHtml(html.replace(/<br\s*\/?>/gi, " "), { allowedTags: [], allowedAttributes: {}, nonTextTags: CONTENT_TAGS })
    .replace(/\s+/g, " ")
    .trim();

/** The previous_versions block for a sentence being replaced, as the sentence-mining skill's replace mode writes it
 *  (.claude/skills/sentence-mining/scripts/replace_apply.py archive_block): the old sentence as text only,
 *  dated (Japan time), newest block first. Empty when the sentence does not change. */
export function archiveBlock(oldSentence: string, newSentence: string, now: number) {
  const old = plainText(oldSentence);
  if (!old || old === plainText(newSentence)) return "";
  return `<div class="sm-prev" data-archived="${new Date(now + TZ_OFFSET_MS).toISOString().slice(0, 10)}">${old}</div>`;
}

/** The new column values when a video card replaces the content of the learner's existing note: each field the video card
 *  provides (non-empty) overwrites the note's, and a field it leaves empty keeps the note's value, so a sentence-only
 *  card never erases an explanation or audio. The old sentence is archived into previous_versions, the video's tags are
 *  added to the note's, ai_instructions is cleared (a content fix releases a held card, as releasesHold does for
 *  update_note), and the version goes up. Word, reading, pitch, frequency and the card's scheduling are not touched. */
function replacementSet(n: NoteRow, p: Payload, now: number) {
  const tags = [...new Set([...(JSON.parse(n.tagsJson) as string[]), ...(p.tags ?? [])])];
  const sentence = sanitize(p.sentence);
  const html = (v: string | undefined, old: string) => (v?.trim() ? sanitize(v) : old);
  return {
    sentence,
    explanation: html(p.explanation, n.explanation),
    english: html(p.english, n.english),
    sentenceAudioKey: p.sentence_audio_key || n.sentenceAudioKey,
    explanationAudioKey: p.explanation_audio_key || n.explanationAudioKey,
    pictureKey: p.picture_key || n.pictureKey,
    pictureText: p.picture_text?.trim() ? p.picture_text : n.pictureText,
    sourceUrl: p.source_url?.trim() ? p.source_url : n.sourceUrl,
    previousVersions: sanitize(archiveBlock(n.sentence, sentence, now) + n.previousVersions),
    tagsJson: JSON.stringify(tags),
    aiInstructions: "",
    version: n.version + 1,
    updatedAt: now,
  } satisfies Partial<NoteRow>;
}

/** Save: the ticked staged cards become notes + new cards in the default deck, at the front of its new queue in video
 *  order (the "front" rule of reposition_new_cards: just before the deck's lowest new_position). A ticked card "in the
 *  deck" (a note_id from publish: the learner's unstudied new card for that word, suspended or not) creates no note: that
 *  existing card moves to the front of the same queue in its video-order place (into the default deck if it sat in
 *  another one; unburied and unsuspended), its note's content is replaced by the video card's as for an in-place
 *  update below (replacementSet: the recent video's sentence is the one they remember), and the video
 *  card becomes moved. If that card was studied since publish, nothing moves and the video card becomes already_known,
 *  keeping the note_id (ticking it again re-checks that card, so a retry of the same request still adds nothing); if
 *  its note was deleted, a new note is added as for any other card. Staged cards left unticked become skipped (an
 *  in-deck one keeps its note_id, so a later Save can still move it).
 *
 *  One D1 batch (a transaction). Idempotent: each card is claimed by the first statement for it, and its writes happen
 *  only if that claim holds, so a double tap or a retry adds or moves nothing twice. An add claims with state → added
 *  and a note id this request made up (its note, card and media refs are guarded by that id); a move claims with
 *  state → moved only while the existing card and its note are still at the versions read and the payload is the one
 *  read, and the move, the media refs and the note update are guarded by that claim and those versions (both bumped),
 *  so a second request's claim and writes all fail. A move whose claim fails while the card is still unsaved (the
 *  note was edited, the card studied, or the payload changed in between) writes nothing and Save answers 409.
 *
 *  A ticked already_known card from publish (no note_id: a word the learner has studied) adds no second note: it updates their
 *  live note with the same word and reading in place (replaceTargets, replacementSet), keeping its card's scheduling
 *  and deck; a suspended card of that note is restored to the queue for its type (as unsuspend_cards does).
 *  Its claim (state → added, that note_id) also requires the note to be at the version read here, and the update and
 *  media refs require the claim, so a double tap updates once; if the note changed in between (an edit elsewhere),
 *  nothing is written for it and Save answers 409. Every claim that makes or updates a note from the card's payload also
 *  requires the payload to be the one read here, so an update_video_cards in between writes no stale note: that card
 *  stays unsaved and Save answers 409 (the other cards are saved; a retry saves it with its new content). A second ticked card for the same note is only linked to it (state
 *  added, that note_id), and only if the first card's claim holds; so is a ticked already_known card whose note another
 *  card of this Save moves (it is linked only if that move's claim holds). The in-place update's claim also requires
 *  the note's cards to be at the versions read (cardsAsRead), so a suspend or unsuspend in between gives 409, never a
 *  restore decided from a stale queue. With no live match it is added as a new note. */
export async function saveCards(d: Db, ref: string, cardIds: string[], now = Date.now()): Promise<SaveResponse> {
  const v = await videoRow(d, ref);
  const rows = await d.select().from(videoCards).where(eq(videoCards.videoId, v.id)).orderBy(asc(videoCards.position), asc(videoCards.id));
  const ids = new Set(cardIds);
  const unknown = [...ids].filter((i) => !rows.some((r) => r.id === i));
  if (unknown.length) throw new HttpError(400, `Not cards of this video: ${unknown.join(", ")}`);
  const toAdd = rows.filter((r) => ids.has(r.id) && !isSavedCard(r.state));
  const toSkip = rows.filter((r) => !ids.has(r.id) && r.state === "staged");
  const deck = await resolveDeck(d);
  const edge = (await newQueueEdge(d, "front", deck.id)).get(deck.id) ?? 0;

  // The existing cards of the in-deck ones, as they are now.
  // toAdd holds no saved card, so a note_id here is an existing note (from publish, kept through a skip or a stale Save).
  const inDeck = toAdd.filter((r) => r.noteId).map((r) => r.noteId!);
  const current = new Map<string, { id: string; type: string; queue: string; version: number; deleted: boolean; note: NoteRow }>();
  for (const part of chunk([...new Set(inDeck)])) {
    const found = await d
      .select({ noteId: cards.noteId, id: cards.id, type: cards.type, queue: cards.queue, version: cards.version, newPosition: cards.newPosition, deletedAt: notes.deletedAt, note: notes })
      .from(cards)
      .innerJoin(notes, eq(notes.id, cards.noteId))
      .where(inArray(cards.noteId, part));
    // The same rule as publish (existingWords): a note counts as movable only while every card of it is, and the card
    // that moves is the earliest in its new queue (then by id), so a note with several cards always moves the same one.
    const byNote = new Map<string, typeof found>();
    for (const c of found) byNote.set(c.noteId, [...(byNote.get(c.noteId) ?? []), c]);
    for (const [noteId, list] of byNote) {
      const blocker = list.find((c) => !movable(c));
      const pick = blocker ?? [...list].sort((a, b) => (a.newPosition ?? Infinity) - (b.newPosition ?? Infinity) || (a.id < b.id ? -1 : 1))[0];
      current.set(noteId, { ...pick, deleted: pick.deletedAt !== null });
    }
  }

  const targets = await replaceTargets(d, toAdd.filter((r) => r.state === "already_known" && !r.noteId));
  const planned = new Map<string, { noteId: string; cardId: string; newPosition: number }>();
  const moves = new Map<string, { at: number; noteId: string; cardId: string; newPosition: number; restores: boolean }>();
  const replacing = new Map<string, { noteId: string; cardId: string | null; claimAt: number; restores: boolean }>();
  const known: string[] = [];
  const stmts: unknown[] = [];
  const unsaved = notInArray(videoCards.state, ["added", "moved"]);
  // A claim that writes a note from the payload holds only while the payload is the one read here: an update_video_cards
  // landing in between makes it fail, so no note is made from stale content (the card stays unsaved; see `lost` below).
  const samePayload = (r: typeof videoCards.$inferSelect) => eq(videoCards.payloadJson, r.payloadJson);
  let pos = edge - (toAdd.length - targets.size);
  // Notes this Save moves (and so updates, bumping their version): the in-deck card that moves each one.
  const movers = new Map<string, string>();
  for (const r of toAdd) {
    const ex = r.noteId ? current.get(r.noteId) : undefined;
    if (ex && !ex.deleted && movable(ex) && !targets.has(r.id) && !movers.has(r.noteId!)) movers.set(r.noteId!, r.id);
  }
  // Links to a moved note, run after every claim so they see the mover's claim wherever it sits in video order.
  const links: { r: (typeof toAdd)[number]; stmt: unknown }[] = [];
  for (const r of toAdd) {
    const t = targets.get(r.id);
    const mover = t ? movers.get(t.note.id) : undefined;
    if (t && mover) {
      // Another ticked card of this Save moves this note and gives it that card's content: only link this one, and only
      // if that move's claim holds, so the note is never written twice in one Save (and no claim on a stale version).
      const moverClaimed = sql`EXISTS (SELECT 1 FROM video_cards WHERE id = ${mover} AND note_id = ${t.note.id} AND state = 'moved')`;
      links.push({ r, stmt: d.update(videoCards).set({ state: "added", noteId: t.note.id, updatedAt: now }).where(and(eq(videoCards.id, r.id), unsaved, moverClaimed)) });
      replacing.set(r.id, { noteId: t.note.id, cardId: t.cardId, claimAt: -1, restores: false });
      continue;
    }
    if (t?.linkedTo) {
      // Same note as an earlier card in this Save, which updates it: only link this one, in the same claim-guarded way.
      const firstClaimed = sql`EXISTS (SELECT 1 FROM video_cards WHERE id = ${t.linkedTo} AND note_id = ${t.note.id} AND state = 'added')`;
      replacing.set(r.id, { noteId: t.note.id, cardId: t.cardId, claimAt: stmts.length, restores: false });
      stmts.push(d.update(videoCards).set({ state: "added", noteId: t.note.id, updatedAt: now }).where(and(eq(videoCards.id, r.id), unsaved, firstClaimed)));
      continue;
    }
    if (t) {
      const n = t.note;
      // The note at the version read, and its cards as read: whether to restore was decided from their queues.
      const atVersion = sql`EXISTS (SELECT 1 FROM notes WHERE id = ${n.id} AND version = ${n.version} AND deleted_at IS NULL) AND ${cardsAsRead(n.id, t.cards)}`;
      const claimed = sql`EXISTS (SELECT 1 FROM video_cards WHERE id = ${r.id} AND note_id = ${n.id} AND state = 'added')`;
      const set = replacementSet(n, JSON.parse(r.payloadJson) as Payload, now);
      const refs = await mediaRefStmts(d, noteMediaKeys(n), noteMediaKeys({ ...n, ...set }), sql`${atVersion} AND ${claimed}`);
      replacing.set(r.id, { noteId: n.id, cardId: t.cardId, claimAt: stmts.length, restores: t.suspended });
      stmts.push(
        d.update(videoCards).set({ state: "added", noteId: n.id, updatedAt: now }).where(and(eq(videoCards.id, r.id), unsaved, samePayload(r), atVersion)),
        ...refs,
        // Restore a suspended card of the note (scheduling and deck kept), before the note's version moves on.
        ...(t.suspended
          ? [
              d
                .update(cards)
                .set({ queue: sql.raw(QUEUE_FOR_TYPE_SQL) as unknown as "new", version: sql`${cards.version} + 1`, updatedAt: now })
                .where(and(eq(cards.noteId, n.id), eq(cards.queue, "suspended"), atVersion, claimed)),
            ]
          : []),
        d.update(notes).set(set).where(and(eq(notes.id, n.id), eq(notes.version, n.version), claimed)),
      );
      continue;
    }
    const ex = r.noteId ? current.get(r.noteId) : undefined;
    if (ex && !ex.deleted) {
      const still = and(eq(videoCards.id, r.id), eq(videoCards.state, r.state), eq(videoCards.noteId, r.noteId!));
      if (!movable(ex)) {
        stmts.push(d.update(videoCards).set({ state: "already_known", updatedAt: now }).where(still));
        known.push(r.id);
        continue;
      }
      const newPosition = pos++;
      // The move also replaces the note's content with this card's, guarded like an in-place update: the claim needs
      // the note at the version read (and the payload read), and the refs and note update need the claim.
      const n = ex.note;
      const set = replacementSet(n, JSON.parse(r.payloadJson) as Payload, now);
      const noteAt = sql`EXISTS (SELECT 1 FROM notes WHERE id = ${n.id} AND version = ${n.version} AND deleted_at IS NULL)`;
      const claimed = sql`EXISTS (SELECT 1 FROM video_cards WHERE id = ${r.id} AND state = 'moved' AND note_id = ${r.noteId})`;
      const refs = await mediaRefStmts(d, noteMediaKeys(n), noteMediaKeys({ ...n, ...set }), sql`${noteAt} AND ${claimed}`);
      moves.set(r.id, { at: stmts.length, noteId: r.noteId!, cardId: ex.id, newPosition, restores: ex.queue === "suspended" });
      stmts.push(
        d
          .update(videoCards)
          .set({ state: "moved", updatedAt: now })
          .where(and(still, samePayload(r), noteAt, sql`EXISTS (SELECT 1 FROM cards WHERE id = ${ex.id} AND version = ${ex.version} AND type = 'new')`)),
        ...refs,
        d
          .update(cards)
          // queue 'new' unburies or unsuspends it: a new card can also sit in queue 'buried' (buried in Anki, or by
          // Tango) or 'suspended', and the study queue serves only queue 'new', so it would never be shown otherwise.
          .set({ newPosition, deckId: deck.id, queue: "new", buriedUntilDay: null, version: ex.version + 1, updatedAt: now })
          .where(and(eq(cards.id, ex.id), eq(cards.version, ex.version), claimed)),
        d.update(notes).set(set).where(and(eq(notes.id, n.id), eq(notes.version, n.version), claimed)),
      );
      continue;
    }
    const noteId = ulid(now);
    const guard = sql`EXISTS (SELECT 1 FROM video_cards WHERE id = ${r.id} AND note_id = ${noteId})`;
    const p = await prepareNote(d, { ...(JSON.parse(r.payloadJson) as Payload), allow_duplicate: true }, { deckId: deck.id, newPosition: pos++, guard, now, noteId });
    stmts.push(
      d
        .update(videoCards)
        .set({ state: "added", noteId, updatedAt: now })
        .where(and(eq(videoCards.id, r.id), unsaved, samePayload(r))),
      ...p.stmts,
    );
    planned.set(r.id, { noteId, cardId: p.cardId, newPosition: p.newPosition });
  }
  for (const l of links) {
    replacing.get(l.r.id)!.claimAt = stmts.length;
    stmts.push(l.stmt);
  }
  if (toSkip.length) stmts.push(d.update(videoCards).set({ state: "skipped", updatedAt: now }).where(and(inArray(videoCards.id, toSkip.map((r) => r.id)), eq(videoCards.state, "staged"))));
  if (planned.size || moves.size || replacing.size) stmts.push(d.update(videos).set({ savedAt: now }).where(eq(videos.id, v.id)));
  const res = stmts.length ? ((await d.batch(stmts as unknown as Parameters<typeof d.batch>[0])) as unknown as { meta: { changes: number } }[]) : [];

  const after = await d.select().from(videoCards).where(eq(videoCards.videoId, v.id)).orderBy(asc(videoCards.position), asc(videoCards.id));
  // A planned add, move or in-place update whose claim failed while the card is still unsaved: its note, its existing
  // card or its own content changed in between (an edit elsewhere, a review, or update_video_cards). Nothing was
  // written for it, and a retry saves it (or, for a card studied in between, finds it known).
  const lost = after.filter((r) => (replacing.has(r.id) || planned.has(r.id) || moves.has(r.id)) && !isSavedCard(r.state));
  if (lost.length) {
    const noteOf = (id: string) => replacing.get(id)?.noteId ?? moves.get(id)?.noteId;
    const which = lost.map((r) => (noteOf(r.id) ? `${r.wordForm} (note ${noteOf(r.id)})` : r.wordForm)).join(", ");
    throw new HttpError(409, `Your card for ${which} changed while saving; nothing was written for it. Save again`);
  }
  const added: SaveResponse["added"] = [];
  const moved: SaveResponse["moved"] = [];
  const updated: SaveResponse["updated"] = [];
  const restored: string[] = [];
  const alreadyAdded: string[] = [];
  for (const r of after) {
    if (!ids.has(r.id) || known.includes(r.id)) continue;
    const p = planned.get(r.id);
    const m = moves.get(r.id);
    const u = replacing.get(r.id);
    if (p && r.noteId === p.noteId) added.push({ cardId: p.cardId, noteId: p.noteId, newPosition: p.newPosition, videoCardId: r.id });
    else if (m && res[m.at]?.meta.changes === 1) {
      moved.push({ cardId: m.cardId, noteId: m.noteId, newPosition: m.newPosition });
      if (m.restores) restored.push(r.id);
    } else if (u && res[u.claimAt]?.meta.changes === 1) {
      updated.push({ videoCardId: r.id, noteId: u.noteId, cardId: u.cardId });
      if (u.restores) restored.push(r.id);
    } else alreadyAdded.push(r.id);
  }
  const restorable = await restorableIds(d, after);
  return { added, moved, updated, restored, alreadyAdded, known, skipped: toSkip.length, deckId: deck.id, cards: after.map((c) => cardView(c, restorable.has(c.id))) };
}

type MineResult = MineRequestView & { moved?: boolean };

const mineView = (m: typeof mineRequests.$inferSelect): MineRequestView => ({ id: m.id, cue: m.cue, status: m.status, createdAt: m.createdAt, word: m.word });

/** A unique live note for a word. Read all its cards so the claim can reject a concurrent review or edit. */
async function mineNote(d: Db, word: string, reading?: string) {
  const found = await d.select().from(notes).where(and(eq(notes.wordForm, normalizeWord(word)), reading === undefined ? undefined : eq(notes.reading, reading.trim()), isNull(notes.deletedAt)));
  if (found.length !== 1) return null;
  const note = found[0];
  const list = await d.select().from(cards).where(eq(cards.noteId, note.id));
  const movableCards = list.length > 0 && list.every(movable);
  const pick = movableCards ? [...list].sort((a, b) => (a.newPosition ?? Infinity) - (b.newPosition ?? Infinity) || a.id.localeCompare(b.id))[0] : null;
  return { note, list, pick };
}

/** Claim the request before touching a card. A stale card or note leaves the request pending. */
async function claimHave(d: Db, m: typeof mineRequests.$inferSelect, word: string, now: number, hit: NonNullable<Awaited<ReturnType<typeof mineNote>>>) {
  const deck = hit.pick ? await resolveDeck(d) : null;
  const edge = deck ? (await newQueueEdge(d, "front", deck.id)).get(deck.id) ?? 0 : 0;
  const n = hit.note;
  const still = sql`EXISTS (SELECT 1 FROM notes WHERE id = ${n.id} AND version = ${n.version} AND deleted_at IS NULL) AND ${cardsAsRead(n.id, hit.list)}`;
  // The card write sees whether this batch's immediately preceding claim won.
  const claimed = sql`changes() = 1 AND EXISTS (SELECT 1 FROM mine_requests WHERE id = ${m.id} AND status = 'have' AND fulfilled_at = ${now})`;
  const stmts: unknown[] = [d.update(mineRequests).set({ status: "have", word: m.word ?? normalizeWord(word), fulfilledAt: now }).where(and(eq(mineRequests.id, m.id), eq(mineRequests.status, "pending"), m.word === null ? isNull(mineRequests.word) : eq(mineRequests.word, m.word), still))];
  if (hit.pick && deck) stmts.push(d.update(cards).set({ deckId: deck.id, queue: "new", newPosition: edge - 1, buriedUntilDay: null, version: hit.pick.version + 1, updatedAt: now }).where(and(eq(cards.id, hit.pick.id), eq(cards.version, hit.pick.version), claimed)));
  const res = (await d.batch(stmts as unknown as Parameters<typeof d.batch>[0])) as unknown as { meta: { changes: number } }[];
  return { claimed: res[0].meta.changes === 1, moved: !!hit.pick && res[1]?.meta.changes === 1, noteId: n.id, cardId: hit.pick?.id ?? hit.list[0]?.id ?? null };
}

/** One request per line. A new word replaces a pending word; a closed request stays closed. */
export async function requestMine(d: Db, ref: string, cue: number, now = Date.now(), word: string | null = null): Promise<MineResult> {
  const v = await videoRow(d, ref);
  const t = JSON.parse(v.transcriptJson) as Transcript;
  const c = t.cues[cue];
  if (!Number.isInteger(cue) || !c) throw new HttpError(400, `No transcript line ${cue}`);
  const card = await d.query.videoCards.findFirst({ where: and(eq(videoCards.videoId, v.id), eq(videoCards.cue, cue)) });
  if (card) throw new HttpError(409, `Line ${cue} already has a card (${card.wordForm})`);
  const picked = word !== null;
  if (!word) {
    const [line] = await cuesWithLines(d, v.id, [c]);
    const firstNew = line.tokens?.find((t) => t.new);
    word = firstNew?.base ?? firstNew?.surface ?? null;
  }
  const whereCue = and(eq(mineRequests.videoId, v.id), eq(mineRequests.cue, cue));
  const insert = () => d.insert(mineRequests).values({ id: ulid(now), videoId: v.id, cue, cueText: c.text, createdAt: now, word }).onConflictDoNothing();
  await insert();
  let m = await d.query.mineRequests.findFirst({ where: whereCue });
  if (!m) {
    await insert();
    m = await d.query.mineRequests.findFirst({ where: whereCue });
    if (!m) throw new HttpError(409, "This heart changed while saving; tap it again");
  }
  if (m.status !== "pending") return mineView(m);
  // The word Tango took from the line itself never replaces one they picked.
  if (word && m.word !== word && (picked || !m.word)) {
    const changedAt = Math.max(now, m.createdAt + 1);
    const changed = await d.update(mineRequests).set({ id: ulid(changedAt), createdAt: changedAt, word }).where(and(eq(mineRequests.id, m.id), eq(mineRequests.status, "pending"), m.word === null ? isNull(mineRequests.word) : eq(mineRequests.word, m.word)));
    m = await d.query.mineRequests.findFirst({ where: whereCue });
    if (!m) throw new HttpError(409, "This heart changed while saving; tap it again");
    if (changed.meta.changes !== 1) return mineView(m);
  }
  if (m.status !== "pending" || !m.word) return mineView(m);
  const hit = await mineNote(d, m.word);
  if (!hit) return mineView(m);
  const [line] = await cuesWithLines(d, v.id, [c]);
  const token = line.tokens?.find((t) => t.surface === m.word && (!t.base || t.base === m.word));
  if (token?.reading && hit.note.reading && normalizeReading(token.reading) !== normalizeReading(hit.note.reading)) return mineView(m);
  const claimed = await claimHave(d, m, m.word, now, hit);
  const after = await d.query.mineRequests.findFirst({ where: whereCue });
  if (!after) throw new HttpError(409, "This heart changed while saving; tap it again");
  return { ...mineView(after), ...(claimed.claimed ? { moved: claimed.moved } : {}) };
}

/** Session-only undo of a pending heart. Closed requests and retries change nothing. */
export async function removeMine(d: Db, ref: string, cue: number) {
  const v = await videoRow(d, ref);
  const result = await d.delete(mineRequests).where(and(eq(mineRequests.videoId, v.id), eq(mineRequests.cue, cue), eq(mineRequests.status, "pending")));
  return { removed: result.meta.changes === 1 };
}

/** A typed answer with the learner's self-rating. `id` comes from the client, so a retry stores nothing twice. */
export async function answerQuiz(d: Db, ref: string, itemId: string, a: { id: string; text: string; self_rating: QuizSelfRating }, now = Date.now()) {
  const v = await videoRow(d, ref);
  if (!QUIZ_SELF_RATINGS.includes(a.self_rating)) throw new HttpError(400, `self_rating must be one of ${QUIZ_SELF_RATINGS.join(", ")}`);
  const item = await d.query.quizItems.findFirst({ where: and(eq(quizItems.id, itemId), eq(quizItems.videoId, v.id)) });
  if (!item) throw new HttpError(404, `No quiz item ${itemId} on this video`);
  await d
    .insert(quizAnswers)
    .values({ id: a.id, quizItemId: item.id, videoId: v.id, answerText: a.text, selfRating: a.self_rating, answeredAt: now })
    .onConflictDoNothing();
  const row = (await d.query.quizAnswers.findFirst({ where: eq(quizAnswers.id, a.id) }))!;
  if (row.quizItemId !== item.id) throw new HttpError(409, `Answer id ${a.id} is already used`);
  return { id: row.id, answerText: row.answerText, selfRating: row.selfRating, answeredAt: row.answeredAt, feedbackText: row.feedbackText };
}

// ---------- the routine's side (MCP) ----------

export async function setQuizFeedback(d: Db, answerId: string, text: string, now = Date.now()) {
  const [row] = await d.update(quizAnswers).set({ feedbackText: text, feedbackAt: now }).where(eq(quizAnswers.id, answerId)).returning();
  if (!row) throw new HttpError(404, `No quiz answer ${answerId}`);
  return { id: row.id, feedback_text: row.feedbackText, feedback_at: new Date(now).toISOString() };
}

/** Turns a mine request into a card at once: a video card (added) and a real note + card at the front of the default
 *  deck's new queue, in one batch that only writes if this call is the one that claims the request. A request that is
 *  already fulfilled returns what it became. */
export async function fulfilMineRequest(d: Db, requestId: string, f: Payload & { allow_duplicate?: boolean }, now = Date.now()) {
  const m = await d.query.mineRequests.findFirst({ where: eq(mineRequests.id, requestId) });
  if (!m) throw new HttpError(404, `No mine request ${requestId}`);
  const existing = async () => {
    const r = await d.query.mineRequests.findFirst({ where: eq(mineRequests.id, requestId) });
    if (!r) throw new HttpError(404, `No mine request ${requestId}`);
    if (r.status === "pending") return { request_id: r.id, already_fulfilled: false, pending: true, message: "Nothing was written. Re-read this request, use its word, and try again." };
    const vc = r.videoCardId ? await d.query.videoCards.findFirst({ where: eq(videoCards.id, r.videoCardId) }) : undefined;
    if (r.status === "have") {
      return { request_id: r.id, already_fulfilled: true, had_card: true, moved: false, note_id: null, card_id: null };
    }
    return { request_id: r.id, already_fulfilled: true, video_card_id: r.videoCardId, note_id: vc?.noteId ?? null };
  };
  if (m.status !== "pending") return existing();
  if (!f.allow_duplicate) {
    const hit = await mineNote(d, f.word_form, f.reading ?? "");
    if (hit) {
      const claimed = await claimHave(d, m, f.word_form, now, hit);
      if (!claimed.claimed) return existing();
      return { request_id: m.id, already_fulfilled: false, had_card: true, moved: claimed.moved, note_id: claimed.noteId, card_id: claimed.cardId };
    }
    const duplicates = await d.select({ id: notes.id }).from(notes).where(and(eq(notes.wordForm, normalizeWord(f.word_form)), eq(notes.reading, (f.reading ?? "").trim()), isNull(notes.deletedAt))).orderBy(asc(notes.id));
    if (duplicates.length) return { request_id: m.id, already_fulfilled: false, pending: true, ambiguous: true, note_ids: duplicates.map((n) => n.id), message: "Nothing was written. Several notes have this word and reading; pass allow_duplicate to make a new card, or leave this pending and report the note_ids." };
  }
  const deck = await resolveDeck(d);
  const edge = (await newQueueEdge(d, "front", deck.id)).get(deck.id) ?? 0;
  const vcId = ulid(now);
  const noteId = ulid(now);
  const guard = sql`EXISTS (SELECT 1 FROM mine_requests WHERE id = ${m.id} AND video_card_id = ${vcId})`;
  const { allow_duplicate, ...fields } = f;
  const payload: Payload = { ...fields, sentence: sanitize(fields.sentence), ...(fields.explanation !== undefined ? { explanation: sanitize(fields.explanation) } : {}), ...(fields.english !== undefined ? { english: sanitize(fields.english) } : {}) };
  const p = await prepareNote(d, { ...payload, allow_duplicate }, { deckId: deck.id, newPosition: edge - 1, guard, now, noteId });
  const maxPos = await d.select({ p: sql<number>`COALESCE(MAX(position), -1)` }).from(videoCards).where(eq(videoCards.videoId, m.videoId));
  const vc: VideoCardRow = {
    id: vcId,
    videoId: m.videoId,
    position: Number(maxPos[0]?.p ?? -1) + 1,
    cue: m.cue,
    wordForm: normalizeWord(payload.word_form),
    payloadJson: JSON.stringify(payload),
    state: "added",
    source: "mine",
    noteId,
    createdAt: now,
    updatedAt: now,
  };
  await d.batch([
    d.update(mineRequests).set({ status: "fulfilled", videoCardId: vcId, fulfilledAt: now, word: m.word ?? normalizeWord(payload.word_form) }).where(and(eq(mineRequests.id, m.id), eq(mineRequests.status, "pending"), m.word === null ? isNull(mineRequests.word) : eq(mineRequests.word, m.word))),
    d.insert(videoCards).select(selectRow(videoCards, vc, guard)),
    ...p.stmts,
  ] as unknown as Parameters<typeof d.batch>[0]);
  const after = await d.query.mineRequests.findFirst({ where: eq(mineRequests.id, m.id) });
  if (after?.videoCardId !== vcId) return existing();
  return { request_id: m.id, already_fulfilled: false, video_card_id: vcId, note_id: noteId, card_id: p.cardId, deck_id: deck.id, new_position: p.newPosition };
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** Everything the routine adapts to, since `since` (epoch ms): videos published or touched since then with their watch
 *  state, Save/skip decisions, quiz answers (with the question and reference), and mine requests (every pending one,
 *  plus those fulfilled since). */
export async function watchActivity(d: Db, since: number) {
  const touched = or(
    gte(videos.createdAt, since),
    gte(videos.lastWatchedAt, since),
    gte(videos.completedAt, since),
    gte(videos.ratedAt, since),
    gte(videos.savedAt, since),
  );
  const [vids, decisions, answers, mine] = await Promise.all([
    d
      .select({
        v: videos,
        staged: sql<number>`(SELECT COUNT(*) FROM video_cards vc WHERE vc.video_id = videos.id AND vc.state = 'staged')`,
        added: sql<number>`(SELECT COUNT(*) FROM video_cards vc WHERE vc.video_id = videos.id AND vc.state = 'added')`,
        moved: sql<number>`(SELECT COUNT(*) FROM video_cards vc WHERE vc.video_id = videos.id AND vc.state = 'moved')`,
        skipped: sql<number>`(SELECT COUNT(*) FROM video_cards vc WHERE vc.video_id = videos.id AND vc.state = 'skipped')`,
        known: sql<number>`(SELECT COUNT(*) FROM video_cards vc WHERE vc.video_id = videos.id AND vc.state = 'already_known')`,
      })
      .from(videos)
      .where(touched)
      .orderBy(desc(videos.createdAt)),
    d
      .select({ c: videoCards, youtubeId: videos.youtubeId })
      .from(videoCards)
      .innerJoin(videos, eq(videos.id, videoCards.videoId))
      .where(and(gte(videoCards.updatedAt, since), inArray(videoCards.state, ["added", "moved", "skipped"])))
      .orderBy(asc(videoCards.updatedAt), asc(videoCards.position)),
    d
      .select({ a: quizAnswers, q: quizItems })
      .from(quizAnswers)
      .innerJoin(quizItems, eq(quizItems.id, quizAnswers.quizItemId))
      .where(gte(quizAnswers.answeredAt, since))
      .orderBy(asc(quizAnswers.answeredAt)),
    d
      .select({ m: mineRequests, transcriptJson: videos.transcriptJson, youtubeId: videos.youtubeId })
      .from(mineRequests)
      .innerJoin(videos, eq(videos.id, mineRequests.videoId))
      .where(or(eq(mineRequests.status, "pending"), gte(mineRequests.fulfilledAt, since)))
      .orderBy(asc(mineRequests.createdAt)),
  ]);
  return {
    since: iso(since),
    now: iso(Date.now()),
    videos: vids.map(({ v, staged, added, moved, skipped, known }) => ({
      id: v.id,
      kind: v.kind,
      youtube_id: v.youtubeId,
      source_lang: v.sourceLang,
      title: v.title,
      channel: v.channel,
      domain: v.domain,
      difficulty: v.difficulty,
      coverage: v.coverage,
      duration_s: v.durationS,
      status: v.status,
      created_at: iso(v.createdAt),
      position_s: v.positionS,
      max_position_s: reportedMaxPosition(v),
      watched_s: Math.round(v.watchedS),
      last_watched_at: iso(v.lastWatchedAt),
      completed_at: iso(v.completedAt),
      rating: v.rating,
      stars: v.stars,
      rated_at: iso(v.ratedAt),
      saved_at: iso(v.savedAt),
      cards: { staged: Number(staged), added: Number(added), moved: Number(moved), skipped: Number(skipped), already_known: Number(known) },
    })),
    card_decisions: decisions.map(({ c, youtubeId }) => ({
      video_card_id: c.id,
      video_id: c.videoId,
      youtube_id: youtubeId,
      word_form: c.wordForm,
      cue: c.cue,
      state: c.state,
      source: c.source,
      note_id: c.noteId,
      at: iso(c.updatedAt),
    })),
    quiz_answers: answers.map(({ a, q }) => ({
      answer_id: a.id,
      video_id: a.videoId,
      quiz_item_id: q.id,
      clip: { start: q.startS, end: q.endS },
      question: q.question,
      reference: q.reference,
      key_points: JSON.parse(q.keyPointsJson) as string[],
      question_en: q.questionEn,
      reference_en: q.referenceEn,
      key_points_en: q.keyPointsEnJson ? (JSON.parse(q.keyPointsEnJson) as string[]) : null,
      answer_text: a.answerText,
      self_rating: a.selfRating,
      answered_at: iso(a.answeredAt),
      feedback_text: a.feedbackText,
    })),
    mine_requests: mine.map(({ m, transcriptJson, youtubeId }) => {
      const cues = (JSON.parse(transcriptJson) as Transcript).cues;
      const c = cues[m.cue];
      return {
        request_id: m.id,
        video_id: m.videoId,
        youtube_id: youtubeId,
        cue: m.cue,
        text: m.cueText,
        word: m.word,
        start: c?.start ?? null,
        end: c?.end ?? null,
        context: { before: cues[m.cue - 1]?.text ?? null, after: cues[m.cue + 1]?.text ?? null },
        status: m.status,
        created_at: iso(m.createdAt),
        fulfilled_at: iso(m.fulfilledAt),
        video_card_id: m.videoCardId,
      };
    }),
  };
}
