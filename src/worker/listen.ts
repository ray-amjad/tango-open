// 聴く (Listen) routes, mounted at /api/listen (src/worker/index.ts). The audiobook app's session API ported route for
// route (docs/MCP.md "聴く" lists them), behind Tango's own session; plus Make card. Every handler checks the session.
import { Hono, type Context } from "hono";
import { z } from "zod";
import { baseAudioMimeType } from "@/lib/listen";
import { requireApiSession } from "@/server/auth";
import { db } from "@/server/env";
import { HttpError, invalid, jsonBody } from "@/server/errors";
import { getBook, getTrack, listBooks, loadProgress, saveProgress, transcriptView } from "@/server/listen/books";
import { makeCardFromHighlight, makeCards, MAX_CARDS_PER_CALL } from "@/server/listen/cards";
import { abMedia } from "@/server/listen/env";
import { explain, explainInputSchema } from "@/server/listen/explain";
import { deleteHighlight, highlightInputSchema, highlightNoteSchema, listHighlights, saveHighlight, updateHighlightNote } from "@/server/listen/highlights";
import { CapBody, followLink, listPodcasts, queueEpisode, refreshIfOld, setCap, setFollowed, showView, unqueueEpisode, usageOf } from "@/server/listen/podcasts";
import { createRecording, deleteRecording, getRecording, listRecordings, MAX_RECORDING_BYTES, MAX_RECORDING_MS, MAX_REQUEST_BYTES } from "@/server/listen/shadowing";
import { TRANSLATE_AT_ONCE, translateSentences } from "@/server/listen/translations";

type Env = { Bindings: CloudflareEnv };
export const listen = new Hono<Env>();

const session = (c: Context<Env>) => requireApiSession(c.req.raw);

async function parseBody<S extends z.ZodType>(req: Request, schema: S): Promise<z.infer<S>> {
  const r = schema.safeParse(await jsonBody(req));
  if (!r.success) throw invalid(r.error);
  return r.data;
}

/** A positive integer path/query param, or 400 naming it. */
export function idParam(value: string | undefined, name: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `${name} must be a positive integer`);
  return n;
}
const optionalId = (v: string | undefined, name: string) => (v === undefined || v === "" ? undefined : idParam(v, name));

type ByteRange = { offset: number; length: number };

/** One `bytes=a-b`, `bytes=a-` or `bytes=-n` range against `size` bytes. No header → null; anything else → "unsatisfiable". */
export function parseRange(header: string | null | undefined, size: number): ByteRange | null | "unsatisfiable" {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2]) || size === 0) return "unsatisfiable";
  if (!m[1]) {
    const length = Math.min(Number(m[2]), size);
    return length ? { offset: size - length, length } : "unsatisfiable";
  }
  const start = Number(m[1]);
  const last = m[2] ? Number(m[2]) : size - 1;
  if (start >= size || last < start) return "unsatisfiable";
  return { offset: start, length: Math.min(last, size - 1) - start + 1 };
}

/** GET/HEAD of an tango-audiobooks object with Range support (the earlier audiobook app's serveObject). */
export async function serveObject(req: Request, key: string, contentType: string): Promise<Response> {
  const bucket = abMedia();
  const head = await bucket.head(key);
  if (!head) throw new HttpError(404, "Audio not found");
  const range = parseRange(req.headers.get("range"), head.size);
  const headers = new Headers({ "accept-ranges": "bytes", etag: head.httpEtag, "cache-control": "private, max-age=3600" });
  if (range === "unsatisfiable") {
    headers.set("content-range", `bytes */${head.size}`);
    return Response.json({ error: "Range not satisfiable" }, { status: 416, headers });
  }
  headers.set("content-type", contentType);
  headers.set("content-length", String(range ? range.length : head.size));
  if (range) headers.set("content-range", `bytes ${range.offset}-${range.offset + range.length - 1}/${head.size}`);
  const status = range ? 206 : 200;
  if (req.method === "HEAD") return new Response(null, { status, headers });
  const obj = await bucket.get(key, range ? { range } : undefined);
  if (!obj) throw new HttpError(404, "Audio not found");
  return new Response(obj.body, { status, headers });
}

// Library and playback
listen.get("/books", async (c) => {
  await session(c);
  return c.json({ books: await listBooks(db()) });
});

listen.get("/books/:bookId", async (c) => {
  await session(c);
  const book = await getBook(db(), idParam(c.req.param("bookId"), "bookId"));
  if (!book) throw new HttpError(404, "Book not found");
  return c.json({ book });
});

listen.get("/tracks/:trackId/transcript", async (c) => {
  await session(c);
  const t = await transcriptView(db(), idParam(c.req.param("trackId"), "trackId"));
  if (!t) throw new HttpError(404, "Track not found");
  return c.json(t);
});

const TranslateBody = z.object({ from: z.number().int().min(0), count: z.number().int().min(1).max(TRANSLATE_AT_ONCE) });
listen.post("/tracks/:trackId/translate", async (c) => {
  await session(c);
  const { from, count } = await parseBody(c.req.raw, TranslateBody);
  return c.json(await translateSentences(db(), idParam(c.req.param("trackId"), "trackId"), from, count));
});

listen.get("/progress", async (c) => {
  await session(c);
  return c.json({ progress: await loadProgress({ bookId: optionalId(c.req.query("bookId"), "bookId"), trackId: optionalId(c.req.query("trackId"), "trackId") }) });
});

const ProgressBody = z.object({ bookId: z.number().int().positive(), trackId: z.number().int().positive(), positionMs: z.number().int().min(0), playbackRate: z.number().min(0.25).max(4), at: z.number().int().min(0).optional() });
// Also sent with keepalive on pagehide, and as a text/plain sendBeacon body (no preflight): the JSON is parsed either way.
listen.put("/progress", async (c) => {
  await session(c);
  return c.json({ progress: await saveProgress(await parseBody(c.req.raw, ProgressBody)) });
});
listen.post("/progress", async (c) => {
  await session(c);
  return c.json({ progress: await saveProgress(await parseBody(c.req.raw, ProgressBody)) });
});

for (const method of ["GET", "HEAD"] as const) {
  listen.on(method, "/audio/:trackId", async (c) => {
    await session(c);
    const track = await getTrack(idParam(c.req.param("trackId"), "trackId"));
    if (!track) throw new HttpError(404, "Track not found");
    return serveObject(c.req.raw, track.audio_key, "audio/mpeg");
  });
}

// Podcasts (src/server/listen/podcasts.ts)
listen.get("/podcasts", async (c) => {
  await session(c);
  return c.json(await listPodcasts(db()));
});
const FollowBody = z.object({
  link: z.string().trim().min(1).max(2000),
  /** Apple's answer to an earlier error's `askApple`, asked by the browser. */
  apple: z.object({ url: z.string().max(3000), body: z.string().max(1_000_000) }).optional(),
});
listen.post("/podcasts", async (c) => {
  await session(c);
  const b = await parseBody(c.req.raw, FollowBody);
  return c.json(await followLink(db(), b.link, Date.now(), b.apple), 201);
});
listen.put("/podcasts/limit", async (c) => {
  await session(c);
  return c.json({ usage: await setCap(db(), (await parseBody(c.req.raw, CapBody)).hours) });
});
listen.get("/podcasts/:bookId", async (c) => {
  await session(c);
  const id = idParam(c.req.param("bookId"), "bookId");
  const offset = Number(c.req.query("offset") ?? 0);
  if (!Number.isInteger(offset) || offset < 0) throw new HttpError(400, "offset must be a non-negative integer");
  if (!offset && !c.req.query("q")) await refreshIfOld(db(), id);
  return c.json(await showView(db(), id, { q: c.req.query("q"), offset }));
});
const FollowedBody = z.object({ followed: z.boolean() });
listen.put("/podcasts/:bookId/followed", async (c) => {
  await session(c);
  return c.json(await setFollowed(db(), idParam(c.req.param("bookId"), "bookId"), (await parseBody(c.req.raw, FollowedBody)).followed));
});
listen.post("/episodes/:id/queue", async (c) => {
  await session(c);
  const episode = await queueEpisode(db(), idParam(c.req.param("id"), "id"));
  return c.json({ episode, usage: await usageOf(db()) });
});
listen.delete("/episodes/:id/queue", async (c) => {
  await session(c);
  const episode = await unqueueEpisode(db(), idParam(c.req.param("id"), "id"));
  return c.json({ episode, usage: await usageOf(db()) });
});

// Explanations (Workers AI, cached in explanation_cache)
listen.post("/explain", async (c) => {
  await session(c);
  const r = await explain(await parseBody(c.req.raw, explainInputSchema));
  return c.json(r, 200, { "x-explanation-cache": r.cached ? "HIT" : "MISS", "server-timing": `${r.cached ? "explanation-cache" : "workers-ai"};dur=${r.durationMs}` });
});

// Highlights
listen.get("/highlights", async (c) => {
  await session(c);
  const limit = c.req.query("limit");
  const offset = Number(c.req.query("offset") ?? 0);
  if (!Number.isInteger(offset) || offset < 0) throw new HttpError(400, "offset must be a non-negative integer");
  const exported = c.req.query("exported");
  return c.json(
    await listHighlights(db(), {
      bookId: optionalId(c.req.query("bookId"), "bookId"),
      trackId: optionalId(c.req.query("trackId"), "trackId"),
      q: c.req.query("q"),
      exported: exported === "true" ? true : exported === "false" ? false : undefined,
      limit: limit ? idParam(limit, "limit") : undefined,
      offset,
    }),
  );
});

listen.post("/highlights", async (c) => {
  await session(c);
  const { highlight, created } = await saveHighlight(db(), await parseBody(c.req.raw, highlightInputSchema));
  return c.json({ highlight }, created ? 201 : 200);
});

listen.patch("/highlights/:id", async (c) => {
  await session(c);
  const { note } = await parseBody(c.req.raw, highlightNoteSchema);
  const highlight = await updateHighlightNote(db(), idParam(c.req.param("id"), "id"), note);
  if (!highlight) throw new HttpError(404, "Highlight not found");
  return c.json({ highlight });
});

listen.delete("/highlights/:id", async (c) => {
  await session(c);
  if (!(await deleteHighlight(db(), idParam(c.req.param("id"), "id")))) throw new HttpError(404, "Highlight not found");
  return c.json({ ok: true });
});

// Make card: one highlight, or several ("Make all") in one request.
listen.post("/highlights/:id/card", async (c) => {
  await session(c);
  return c.json(await makeCardFromHighlight(db(), idParam(c.req.param("id"), "id")));
});

const CardsBody = z.object({ ids: z.array(z.number().int().positive()).min(1).max(MAX_CARDS_PER_CALL) });
listen.post("/cards", async (c) => {
  await session(c);
  return c.json(await makeCards(db(), (await parseBody(c.req.raw, CardsBody)).ids));
});

// Shadowing (the earlier audiobook app's takes)
listen.get("/shadowing", async (c) => {
  await session(c);
  const q = { trackId: c.req.query("trackId"), startMs: c.req.query("startMs"), endMs: c.req.query("endMs") };
  const given = Object.values(q).filter((v) => v !== undefined).length;
  if (!given) return c.json({ recordings: await listRecordings() });
  const [trackId, startMs, endMs] = [Number(q.trackId), Number(q.startMs), Number(q.endMs)];
  const valid = given === 3 && Number.isInteger(trackId) && trackId > 0 && Number.isInteger(startMs) && startMs >= 0 && Number.isInteger(endMs) && endMs > startMs;
  if (!valid) throw new HttpError(400, "録音履歴の検索条件が正しくありません");
  return c.json({ recordings: await listRecordings({ trackId, startMs, endMs }) });
});

const formInt = (v: FormDataEntryValue | null, name: string) => {
  const n = Number(v);
  if (typeof v !== "string" || !Number.isInteger(n) || n <= 0) throw new HttpError(400, `${name}が必要です`);
  return n;
};

listen.post("/shadowing", async (c) => {
  await session(c);
  if (Number(c.req.header("content-length")) > MAX_REQUEST_BYTES) throw new HttpError(413, "録音データが大きすぎます");
  let form: FormData;
  try {
    form = await c.req.raw.formData();
  } catch {
    throw new HttpError(400, "録音データが必要です");
  }
  const recording = form.get("recording");
  if (!(recording instanceof Blob) || recording.size === 0) throw new HttpError(400, "録音データが必要です");
  if (recording.size > MAX_RECORDING_BYTES) throw new HttpError(400, "録音データが大きすぎます");
  const durationMs = formInt(form.get("durationMs"), "録音時間");
  if (durationMs > MAX_RECORDING_MS) throw new HttpError(400, "録音時間が長すぎます");
  const result = await createRecording({ sentenceId: formInt(form.get("sentenceId"), "文ID"), durationMs, mimeType: recording.type, data: await recording.arrayBuffer() });
  return c.json({ recording: result }, 201);
});

/** One take with every take of the same sentence, newest first (the Shadow page's book take). */
listen.get("/shadowing/:id", async (c) => {
  await session(c);
  const r = await getRecording(c.req.param("id"));
  if (!r) throw new HttpError(404, "録音が見つかりません");
  const { r2Key: _key, ...recording } = r;
  return c.json({ recording, takes: await listRecordings({ trackId: r.trackId, startMs: r.sentenceStartMs, endMs: r.sentenceEndMs }) });
});

listen.delete("/shadowing/:id", async (c) => {
  await session(c);
  if (!(await deleteRecording(c.req.param("id")))) throw new HttpError(404, "録音が見つかりません");
  return c.json({ removed: true });
});

for (const method of ["GET", "HEAD"] as const) {
  listen.on(method, "/shadowing/:id/audio", async (c) => {
    await session(c);
    const rec = await getRecording(c.req.param("id"));
    if (!rec) throw new HttpError(404, "録音が見つかりません");
    return serveObject(c.req.raw, rec.r2Key, baseAudioMimeType(rec.mimeType));
  });
}
