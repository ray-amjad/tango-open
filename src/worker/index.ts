// Worker entry. Static assets (the SPA in dist/) are served by Workers assets before this runs;
// only /api/* and /m/* reach it (wrangler.jsonc run_worker_first).
import { Hono, type Context } from "hono";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { checkBearer, login, logout, requireApiSession } from "@/server/auth";
import { db, secret, withEnv, type Db } from "@/server/env";
import { pausable, pausedResponse, writesPaused } from "@/server/pause";
import { errorResponse, HttpError, intParam, invalid, jsonBody } from "@/server/errors";
import { buildMcpServer } from "@/server/mcp";
import { noteView, noteWithCard, SEARCH_LIMIT, searchNotes, softDeleteNote, updateNote, type NoteFields } from "@/server/notes";
import { BUTTON_MODES, DEFAULT_STATS_PERIOD, MEDIA_PATH, QUIZ_SELF_RATINGS, STATS_PERIODS, VIDEO_KINDS, VIDEO_RATINGS, VIDEO_STARS_MAX, RECORDING_FILTERS, REVEAL_AUDIO, SHADOW_MARK_KINDS, SHADOW_POOLS, TAKE_FILTERS, type ButtonMode, type RecordingFilter, type RevealAudio, type ShadowPool, type TakeFilter, type VideoKind } from "@/lib/contract";
import { deleteRecording, listRecordings, RECORDINGS_LIMIT, recordingDetail, recordingView, saveRecording } from "@/server/recordings";
import { listTakes } from "@/server/takes";
import { deleteMark, revisitView, setMark, SHADOW_N, shadowQueue } from "@/server/shadow";
import { markDone, today } from "@/server/shadowDay";
import { HEATMAP_DAYS, heatmap, stats } from "@/server/stats";
import { localDownload, localUpload } from "@/server/media";
import { answerQuiz, completeVideo, parseFeedFilter, watchFeed, rateVideo, starVideo, recordProgress, removeMine, requestMine, HISTORY_LIMIT, parseCursor, SAVED_GROUPS_LIMIT, saveCards, savedCards, uncompleteVideo, videoDetail, VIDEOS_LIMIT, watchHistory } from "@/server/watch";
import { domainScores } from "@/server/domains";
import { HeardBody, saveHeard } from "@/server/heard";
import { ReminderBody, reminderText, reminderView, sendDueReminder, setReminder } from "@/server/reminder";
import { keepWatchedSound } from "@/server/videoSound";
import { askLine, AskBody, explainLine, ExplainBody, explainWord, WordBody } from "@/server/watchAi";
import { answerCard, buildQueue, QUEUE_N, listDecks, loadSettings, setExtraNew, setSetting, undoLast, type AppSettings } from "@/server/study";
import { MAX_SESSION_MS, recordStudyTime, studyToday } from "@/server/studyTime";
import { adminImport } from "./admin";
import { ingest } from "./ingest";
import { listen } from "./listen";
import { passive } from "./passive";
import { serveMedia } from "./media";

type Env = { Bindings: CloudflareEnv };
const app = new Hono<Env>();

/** Session check and settings read in parallel (one round trip). */
const sessionAndSettings = async (c: Context<Env>) => {
  const d = db();
  const [, s] = await Promise.all([requireApiSession(c.req.raw), loadSettings(d)]);
  return { d, s };
};

const N = z.number().int().min(QUEUE_N.min).max(QUEUE_N.max).default(QUEUE_N.default);

app.use("/api/*", async (c, next) => {
  await next();
  if (!c.res.headers.has("cache-control")) c.res.headers.set("cache-control", "no-store");
  c.res.headers.set("x-content-type-options", "nosniff");
});

app.post("/api/login", async (c) => {
  const { password } = await jsonBody<{ password?: string }>(c.req.raw);
  if (!password) throw new HttpError(400, "Password required");
  const r = await login(password);
  if (r.ok) return Response.json({ ok: true }, { headers: { "set-cookie": r.cookie } });
  return Response.json({ error: r.reason === "locked" ? "Too many attempts; wait 15 minutes" : "Wrong password" }, { status: r.reason === "locked" ? 429 : 401 });
});

app.post("/api/logout", async (c) => {
  await requireApiSession(c.req.raw);
  return Response.json({ ok: true }, { headers: { "set-cookie": await logout(c.req.raw) } });
});

app.get("/api/me", async (c) => {
  const { s } = await sessionAndSettings(c);
  return c.json({ settings: { buttonMode: s.buttonMode, revealAudio: s.revealAudio, testDb: s.testDb, offlineApp: s.offlineApp, passive: s.passive, shadowDaily: s.shadowDaily } });
});

const deckList = async (d: Db, s: AppSettings) =>
  (await listDecks(d, s)).map(({ id, name, counts, extraNew, unseen, maxExtra }) => ({ id, name, counts, extraNew, unseen, maxExtra }));

app.get("/api/decks", async (c) => {
  const { d, s } = await sessionAndSettings(c);
  return c.json({ decks: await deckList(d, s) });
});

const ExtraNewBody = z.union([z.object({ add: z.number().int().min(1).max(1000) }).strict(), z.object({ set: z.number().int().min(0).max(100_000) }).strict()]);

// The + on a Decks row: more new cards from this deck for today only. Answers with the whole deck list, recounted.
app.post("/api/decks/:id/extra-new", async (c) => {
  const parsed = ExtraNewBody.safeParse(await jsonBody(c.req.raw));
  if (!parsed.success) throw invalid(parsed.error);
  const { d, s } = await sessionAndSettings(c);
  await setExtraNew(d, c.req.param("id"), s, parsed.data);
  return c.json({ decks: await deckList(d, s) });
});

// The home page's streak and heatmap: per-day review counts for the last `days` days (default 16 weeks).
app.get("/api/stats/heatmap", async (c) => {
  const n = intParam("days", c.req.query("days"), HEATMAP_DAYS);
  const { d, s } = await sessionAndSettings(c);
  return c.json(await heatmap(d, s, n));
});

// The stats page: every graph for one deck (or all) and a period of 30, 91 or 365 days, or 0 for all history.
app.get("/api/stats", async (c) => {
  const period = Number(c.req.query("days") ?? DEFAULT_STATS_PERIOD);
  if (!(STATS_PERIODS as readonly number[]).includes(period)) throw new HttpError(400, `days must be one of ${STATS_PERIODS.join(", ")}`);
  const { d, s } = await sessionAndSettings(c);
  return c.json(await stats(d, s, c.req.query("deck") || null, period));
});

app.patch("/api/settings", async (c) => {
  await requireApiSession(c.req.raw);
  const body = await jsonBody<{ buttonMode?: ButtonMode; revealAudio?: RevealAudio; offlineApp?: boolean; passive?: boolean; shadowDaily?: boolean }>(c.req.raw);
  if (body.buttonMode === undefined && body.revealAudio === undefined && body.offlineApp === undefined && body.passive === undefined && body.shadowDaily === undefined) throw new HttpError(400, "Nothing to change: send buttonMode, revealAudio, offlineApp, passive or shadowDaily");
  if (body.passive !== undefined && typeof body.passive !== "boolean") throw new HttpError(400, "passive must be true or false");
  if (body.shadowDaily !== undefined && typeof body.shadowDaily !== "boolean") throw new HttpError(400, "shadowDaily must be true or false");
  if (body.offlineApp !== undefined && typeof body.offlineApp !== "boolean") throw new HttpError(400, "offlineApp must be true or false");
  if (body.buttonMode !== undefined && !BUTTON_MODES.includes(body.buttonMode)) throw new HttpError(400, `buttonMode must be one of ${BUTTON_MODES.join(", ")}`);
  if (body.revealAudio !== undefined && !REVEAL_AUDIO.includes(body.revealAudio)) throw new HttpError(400, `revealAudio must be one of ${REVEAL_AUDIO.join(", ")}`);
  if (body.buttonMode !== undefined) await setSetting(db(), "button_mode", body.buttonMode);
  if (body.revealAudio !== undefined) await setSetting(db(), "reveal_audio", body.revealAudio);
  if (body.offlineApp !== undefined) await setSetting(db(), "offline_app", body.offlineApp);
  if (body.passive !== undefined) await setSetting(db(), "passive", body.passive);
  if (body.shadowDaily !== undefined) await setSetting(db(), "shadow_daily", body.shadowDaily);
  return c.json({ ok: true });
});

// The Decks home's Daily session: today's timed minutes toward the goal, summed across devices.
app.get("/api/study/today", async (c) => {
  const { d, s } = await sessionAndSettings(c);
  return c.json(await studyToday(d, s));
});

const StudyTimeBody = z.object({
  id: z.string().min(10).max(40),
  ms: z.number().int().nonnegative().max(MAX_SESSION_MS * 2),
  cards: z.number().int().nonnegative().max(10_000).default(0),
});

// A running session reports its total so far (not a delta), so a resend is harmless; answers with today's total.
app.post("/api/study/time", async (c) => {
  const parsed = StudyTimeBody.safeParse(await jsonBody(c.req.raw));
  if (!parsed.success) throw invalid(parsed.error);
  const { d, s } = await sessionAndSettings(c);
  return c.json(await recordStudyTime(d, s, parsed.data));
});

app.get("/api/review/queue", async (c) => {
  const deck = c.req.query("deck");
  if (!deck) throw new HttpError(400, "deck is required");
  const n = intParam("n", c.req.query("n"), QUEUE_N);
  const { d, s } = await sessionAndSettings(c);
  return c.json(await buildQueue(d, deck, s, { n, exclude: c.req.queries("exclude") ?? [], forced: c.req.query("card") || null, video: c.req.query("video") || null }));
});

const AnswerBody = z.object({
  cardId: z.string(),
  grade: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  reviewId: z.string().min(10).max(40),
  durationMs: z.number().int().nonnegative(),
  version: z.number().int(),
  deck: z.string(),
  exclude: z.array(z.string()).max(100).default([]),
  n: N,
  video: z.string().max(64).optional(),
});

app.post("/api/review/answer", async (c) => {
  const parsed = AnswerBody.safeParse(await jsonBody(c.req.raw));
  if (!parsed.success) throw invalid(parsed.error);
  const { deck, exclude, n, video, ...input } = parsed.data;
  const d = db();
  // The session check runs alongside the answer's reads and gates its writes.
  const r = await answerCard(d, null, input, { gate: requireApiSession(c.req.raw) });
  const queue = await buildQueue(d, deck, r.settings, { n, exclude, video });
  return c.json({ ok: true, ...(r.duplicate ? { duplicate: true } : {}), buried: r.buried, leech: r.leech, queue });
});

const UndoBody = z.object({ deck: z.string().optional(), exclude: z.array(z.string()).max(100).default([]), n: N, video: z.string().max(64).optional() });

// With {deck}, the response also carries that deck's queue led by the restored card (saves a second request).
app.post("/api/review/undo", async (c) => {
  const parsed = UndoBody.safeParse(c.req.header("content-length") === "0" || !c.req.header("content-type") ? {} : await jsonBody(c.req.raw));
  if (!parsed.success) throw new HttpError(400, "Invalid undo body");
  const { d, s } = await sessionAndSettings(c);
  const { card, reviewId } = await undoLast(d);
  const { deck, exclude, n, video } = parsed.data;
  const queue = deck === card.deckId ? await buildQueue(d, deck, s, { n, exclude, forced: card.id, video }) : undefined;
  return c.json({ ok: true, cardId: card.id, deckId: card.deckId, reviewId, ...(queue ? { queue } : {}) });
});

app.get("/api/notes", async (c) => {
  await requireApiSession(c.req.raw);
  const q = (k: string) => c.req.query(k) || undefined;
  const rows = await searchNotes(db(), { query: q("q"), tag: q("tag"), deckId: q("deck"), limit: Number(q("limit") ?? SEARCH_LIMIT.default), offset: Number(q("offset") ?? 0) });
  return c.json({
    results: rows.map(({ note, card }) => ({ ...noteView(note), card: { id: card.id, deckId: card.deckId, type: card.type, queue: card.queue, dueDay: card.dueDay, lapses: card.lapses, stability: card.stability } })),
  });
});

app.get("/api/notes/:id", async (c) => {
  await requireApiSession(c.req.raw);
  const { note, card } = await noteWithCard(db(), c.req.param("id"));
  return c.json({ note: noteView(note), raw: note, card });
});

// Like MCP update_note, a shown-field change releases a held card unless the body sets ai_instructions (updateNote).
app.patch("/api/notes/:id", async (c) => {
  await requireApiSession(c.req.raw);
  const { version, ...fields } = await jsonBody<Partial<NoteFields> & { version?: number; pitch_accents?: number[] | null }>(c.req.raw);
  const note = await updateNote(db(), c.req.param("id"), version, fields);
  return c.json({ note: note && noteView(note) });
});

app.delete("/api/notes/:id", async (c) => {
  await requireApiSession(c.req.raw);
  await softDeleteNote(db(), c.req.param("id"));
  return c.json({ ok: true });
});

// Shadow mode. The queue and the Revisit page never write: shadowing leaves scheduling alone. Marks (skips and "Got it")
// are their own table. ?pool=mix|fresh|revisit (default mix), ?deck= optional (all decks), ?note= one note's round.
app.get("/api/shadow/today", async (c) => {
  const { d, s } = await sessionAndSettings(c);
  if (!s.shadowDaily) throw new HttpError(404, "Daily shadowing is off");
  return c.json(await today(d, s));
});

app.put("/api/shadow/today/:id", async (c) => {
  const { d, s } = await sessionAndSettings(c);
  if (!s.shadowDaily) throw new HttpError(404, "Daily shadowing is off");
  const body = z.object({ done: z.boolean() }).safeParse(await jsonBody(c.req.raw));
  if (!body.success) throw invalid(body.error);
  return c.json(await markDone(d, Number(c.req.param("id")), body.data.done));
});

app.get("/api/shadow/queue", async (c) => {
  const pool = (c.req.query("pool") || "mix") as ShadowPool;
  if (!SHADOW_POOLS.includes(pool)) throw new HttpError(400, `pool must be one of ${SHADOW_POOLS.join(", ")}`);
  const n = intParam("n", c.req.query("n"), SHADOW_N);
  const { d, s } = await sessionAndSettings(c);
  return c.json(await shadowQueue(d, s, { pool, deckId: c.req.query("deck") || null, n, noteId: c.req.query("note") || undefined }));
});

app.get("/api/shadow/revisit", async (c) => {
  const { d, s } = await sessionAndSettings(c);
  return c.json(await revisitView(d, s));
});

const MarkBody = z.object({ kind: z.enum(SHADOW_MARK_KINDS) });
app.put("/api/shadow/marks/:noteId", async (c) => {
  const body = MarkBody.safeParse(await jsonBody(c.req.raw));
  if (!body.success) throw invalid(body.error);
  const { d, s } = await sessionAndSettings(c);
  return c.json({ mark: await setMark(d, s, c.req.param("noteId"), body.data.kind) });
});

app.delete("/api/shadow/marks/:noteId", async (c) => {
  await requireApiSession(c.req.raw);
  return c.json(await deleteMark(db(), c.req.param("noteId")));
});

// A kept take: raw audio body (audio/webm, audio/mp4 or audio/ogg, ≤ 5 MB), metadata in the query.
app.post("/api/recordings", async (c) => {
  await requireApiSession(c.req.raw);
  return c.json({ recording: recordingView(await saveRecording(db(), c.req.raw)) });
});

app.get("/api/recordings", async (c) => {
  await requireApiSession(c.req.raw);
  const status = (c.req.query("status") || "all") as RecordingFilter;
  if (!RECORDING_FILTERS.includes(status)) throw new HttpError(400, `status must be one of ${RECORDING_FILTERS.join(", ")}`);
  const limit = intParam("limit", c.req.query("limit"), { ...RECORDINGS_LIMIT, default: 200 });
  const rows = await listRecordings(db(), { status, limit, noteId: c.req.query("note") || undefined });
  return c.json({
    recordings: rows.map((r) => ({ ...recordingView(r), note: { wordForm: r.wordForm, reading: r.reading, sentenceText: r.sentenceText } })),
  });
});

// The Shadow page's list: takes of cards and of books together. ?before=<at>:<id> of the last one shown reads on.
app.get("/api/takes", async (c) => {
  await requireApiSession(c.req.raw);
  const show = (c.req.query("show") || "all") as TakeFilter;
  if (!TAKE_FILTERS.includes(show)) throw new HttpError(400, `show must be one of ${TAKE_FILTERS.join(", ")}`);
  const raw = c.req.query("before");
  const before = raw === undefined ? null : /^(\d{1,15}):([\w-]{1,64})$/.exec(raw);
  if (raw !== undefined && !before) throw new HttpError(400, "before must be <at>:<id>");
  return c.json(await listTakes({ show, before: before ? { at: Number(before[1]), id: before[2] } : undefined, limit: intParam("limit", c.req.query("limit"), { min: 1, max: 300, default: 100 }) }));
});

app.get("/api/recordings/:id", async (c) => {
  await requireApiSession(c.req.raw);
  const r = await recordingDetail(db(), c.req.param("id"));
  return c.json({
    recording: recordingView(r.recording),
    note: r.note && noteView(r.note),
    card: r.card && { id: r.card.id, deckId: r.card.deckId },
    takes: r.takes.map(recordingView),
  });
});

// Delete a bad take (the Shadow take page): its audio, then its row (a failed audio delete is a 503 and keeps the take). Nothing else on the card changes.
app.delete("/api/recordings/:id", async (c) => {
  await requireApiSession(c.req.raw);
  const id = c.req.param("id");
  if (!(await deleteRecording(db(), id))) throw new HttpError(404, `No recording ${id}`);
  return c.json({ ok: true, id });
});

// 見る. The video itself streams from /m/<video_key> (Range/206, same session check as all media).
/** ?kind=hybrid|summary (absent: both), else a 400. */
function kindParam(raw: string | undefined): VideoKind | undefined {
  const kind = raw || undefined;
  if (kind !== undefined && !VIDEO_KINDS.includes(kind as VideoKind)) throw new HttpError(400, `kind must be one of ${VIDEO_KINDS.join(", ")}`);
  return kind as VideoKind | undefined;
}

app.get("/api/videos", async (c) => {
  const { d, s } = await sessionAndSettings(c);
  const kind = kindParam(c.req.query("kind"));
  const filter = parseFeedFilter(c.req.query("filter"));
  return c.json(await watchFeed(d, { kind, filter, cursor: parseCursor(c.req.query("cursor")), limit: intParam("limit", c.req.query("limit"), VIDEOS_LIMIT), crtMs: s.crtMs }));
});

// Before /api/videos/:id. Read-only views for the Watch History and Saved cards tabs, paged: ?cursor=<next> for more; ?kind= as above.
app.get("/api/videos/history", async (c) => {
  const { d, s } = await sessionAndSettings(c);
  return c.json(await watchHistory(d, { limit: intParam("limit", c.req.query("limit"), HISTORY_LIMIT), cursor: parseCursor(c.req.query("cursor")), kind: kindParam(c.req.query("kind")), crtMs: s.crtMs }));
});

app.get("/api/videos/saved", async (c) => {
  const { d } = await sessionAndSettings(c);
  return c.json(await savedCards(d, { limit: intParam("limit", c.req.query("limit"), SAVED_GROUPS_LIMIT), cursor: parseCursor(c.req.query("cursor")), kind: kindParam(c.req.query("kind")) }));
});

// 見る domain mastery: computed live from the DB on every request (src/server/domains.ts).
app.get("/api/watch/domains", async (c) => {
  const { d, s } = await sessionAndSettings(c);
  return c.json(await domainScores(d, s.crtMs));
});

app.get("/api/videos/:id", async (c) => {
  const { d, s } = await sessionAndSettings(c);
  return c.json(await videoDetail(d, c.req.param("id"), s.crtMs));
});

const parse = <T extends z.ZodTypeAny>(schema: T, v: unknown): z.infer<T> => {
  const r = schema.safeParse(v);
  if (!r.success) throw invalid(r.error);
  return r.data;
};
const ProgressBody = z.object({ position_s: z.number().finite().min(0), watched_delta_s: z.number().finite().min(0).default(0) });
const SaveBody = z.object({ card_ids: z.array(z.string().min(1).max(64)).max(100) });
const MineBody = z.object({ cue: z.number().int().min(0), word: z.string().trim().min(1).max(60).optional() });
const RateBody = z.object({ rating: z.enum(VIDEO_RATINGS) });
const StarsBody = z.object({ stars: z.number().int().min(1).max(VIDEO_STARS_MAX).nullable() });
const AnswerQuizBody = z.object({ id: z.string().min(10).max(40), text: z.string().max(4000), self_rating: z.enum(QUIZ_SELF_RATINGS) });

app.post("/api/videos/:id/progress", async (c) => {
  await requireApiSession(c.req.raw);
  return c.json(await recordProgress(db(), c.req.param("id"), parse(ProgressBody, await jsonBody(c.req.raw))));
});
app.post("/api/videos/:id/complete", async (c) => {
  await requireApiSession(c.req.raw);
  return c.json(await completeVideo(db(), c.req.param("id")));
});
// position_s: optional, can only raise the furthest point (the web player sends none: its progress post covers it). max_position_s: still accepted from older
// clients and ignored, as it could be the whole length read from an already-completed video (#46).
const UncompleteBody = z.object({ position_s: z.number().finite().min(0).optional(), max_position_s: z.number().finite().min(0).optional() });
app.post("/api/videos/:id/uncomplete", async (c) => {
  await requireApiSession(c.req.raw);
  const b = parse(UncompleteBody, await jsonBody(c.req.raw));
  return c.json(await uncompleteVideo(db(), c.req.param("id"), b.position_s));
});
app.post("/api/videos/:id/rate", async (c) => {
  await requireApiSession(c.req.raw);
  return c.json(await rateVideo(db(), c.req.param("id"), parse(RateBody, await jsonBody(c.req.raw)).rating));
});
// stars: 1–5, or null to clear.
app.post("/api/videos/:id/stars", async (c) => {
  await requireApiSession(c.req.raw);
  return c.json(await starVideo(db(), c.req.param("id"), parse(StarsBody, await jsonBody(c.req.raw)).stars));
});
// Idempotent: a double tap or a retry adds nothing twice (saveCards).
app.post("/api/videos/:id/save", async (c) => {
  await requireApiSession(c.req.raw);
  return c.json(await saveCards(db(), c.req.param("id"), parse(SaveBody, await jsonBody(c.req.raw)).card_ids));
});
app.post("/api/videos/:id/mine", async (c) => {
  await requireApiSession(c.req.raw);
  const b = parse(MineBody, await jsonBody(c.req.raw));
  return c.json({ request: await requestMine(db(), c.req.param("id"), b.cue, Date.now(), b.word ?? null) });
});
app.delete("/api/videos/:id/mine/:cue", async (c) => {
  await requireApiSession(c.req.raw);
  return c.json(await removeMine(db(), c.req.param("id"), cueParam(c.req.param("cue"))));
});
// 見る AI (src/server/watchAi.ts): Claude through AI Gateway. Explain and word cards are cached in D1 (paid once); Ask is not.
const cueParam = (raw: string) => {
  if (!/^\d{1,5}$/.test(raw)) throw new HttpError(400, "cue must be a line index");
  return Number(raw);
};
const aiHeaders = (cached: boolean) => ({ "x-ai-cache": cached ? "HIT" : "MISS" });
app.post("/api/videos/:id/lines/:cue/explain", async (c) => {
  await requireApiSession(c.req.raw);
  const r = await explainLine(db(), c.req.param("id"), cueParam(c.req.param("cue")), parse(ExplainBody, await jsonBody(c.req.raw)));
  return c.json(r, 200, aiHeaders(r.cached));
});
app.post("/api/videos/:id/lines/:cue/word", async (c) => {
  await requireApiSession(c.req.raw);
  const r = await explainWord(db(), c.req.param("id"), cueParam(c.req.param("cue")), parse(WordBody, await jsonBody(c.req.raw)));
  return c.json(r, 200, aiHeaders(r.cached));
});
app.post("/api/videos/:id/lines/:cue/ask", async (c) => {
  await requireApiSession(c.req.raw);
  return c.json(await askLine(db(), c.req.param("id"), cueParam(c.req.param("cue")), parse(AskBody, await jsonBody(c.req.raw)).question));
});
app.post("/api/videos/:id/quiz/:item/answer", async (c) => {
  await requireApiSession(c.req.raw);
  return c.json({ answer: await answerQuiz(db(), c.req.param("id"), c.req.param("item"), parse(AnswerQuizBody, await jsonBody(c.req.raw))) });
});

// What was really heard, from the player's heartbeats (src/lib/heard.ts). Safe to send twice.
app.post("/api/heard", async (c) => {
  await requireApiSession(c.req.raw);
  const { spans, sentAt } = parse(HeardBody, await jsonBody(c.req.raw));
  return c.json(await saveHeard(db(), spans, Date.now(), sentAt));
});

// The one daily reminder (src/server/reminder.ts).
app.get("/api/reminder", async (c) => {
  await requireApiSession(c.req.raw);
  return c.json(await reminderView(db()));
});
app.put("/api/reminder", async (c) => {
  await requireApiSession(c.req.raw);
  return c.json(await setReminder(db(), parse(ReminderBody, await jsonBody(c.req.raw))));
});
app.get("/api/reminder/text", async (c) => {
  const { d, s } = await sessionAndSettings(c);
  return c.json(await reminderText(d, s));
});

// 聴く (Listen): the earlier audiobook app's reader, inside Tango (src/worker/listen.ts).
app.route("/api/listen", listen);
app.route("/api/passive", passive);
// 聴く book ingest: the earlier audiobook app's /api/admin book routes, /api/upload and /api/audio (src/worker/ingest.ts).
app.route("/api", ingest);

// Local dev only: the stand-in for a presigned R2 PUT (LOCAL_UPLOADS in .dev.vars; see src/server/media.ts localUploadBase).
app.put("/api/local-upload/*", (c) => localUpload(c.req.raw, decodeURIComponent(new URL(c.req.url).pathname.slice("/api/local-upload/".length))));

app.get("/api/local-download/*", (c) => localDownload(c.req.raw, decodeURIComponent(new URL(c.req.url).pathname.slice("/api/local-download/".length))));

app.post("/api/admin/import", (c) => {
  checkBearer(c.req.raw, secret("ADMIN_TOKEN"));
  return adminImport(c.req.raw);
});

// Stateless Streamable HTTP: a fresh server + transport per POST, JSON responses, no sessions or SSE.
app.post("/api/mcp", async (c) => {
  try {
    checkBearer(c.req.raw, secret("MCP_TOKEN"));
  } catch (e) {
    const res = errorResponse(e);
    if (res.status === 401) res.headers.set("www-authenticate", 'Bearer realm="tango"');
    return res;
  }
  const server = buildMcpServer(db, new URL(c.req.url).origin);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await server.connect(transport);
    return await transport.handleRequest(c.req.raw);
  } finally {
    await server.close();
  }
});
app.on(["GET", "DELETE"], "/api/mcp", () =>
  Response.json(
    { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed: this MCP server is stateless, POST only" }, id: null },
    { status: 405, headers: { allow: "POST" } },
  ),
);

app.get(`${MEDIA_PATH}*`, (c) => serveMedia(c.req.raw));

app.notFound((c) => c.json({ error: "Not found" }, 404));
app.onError((e) => errorResponse(e));

export { app };

export default {
  fetch: (req, e, ctx) => {
    if (writesPaused(e) && req.method !== "GET" && req.method !== "HEAD") return pausedResponse();
    const env = pausable(e);
    return withEnv(env, () => app.fetch(req, env, ctx));
  },
  // While writes are paused the reminder waits: the cron asks again every 5 minutes.
  // Once an hour it also keeps the sound of newly watched videos (src/server/videoSound.ts); neither job stops the other.
  scheduled: async (event, env) => {
    if (writesPaused(env)) return;
    await withEnv(env, async () => {
      const jobs: Promise<unknown>[] = [sendDueReminder(db())];
      if (new Date(event.scheduledTime).getUTCMinutes() < 5) jobs.push(keepWatchedSound(db()));
      const bad = (await Promise.allSettled(jobs)).find((r) => r.status === "rejected");
      if (bad) throw bad.reason;
    });
  },
} satisfies ExportedHandler<CloudflareEnv>;
