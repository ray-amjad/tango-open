// 聴く book ingest over HTTP, mounted at /api (src/worker/index.ts): the earlier audiobook app's /api/admin book and track
// routes, its signed chapter upload PUT /api/upload/<key> and its bearer-readable GET /api/audio/<trackId>, wire-compatible
// route for route (same methods, bodies, response shapes and status codes), so its scripts
// local/ work against Tango by changing only AUDIOBOOKS_URL and the token. Logic: src/server/listen/ingest.ts.
//
// Auth: /api/admin/* takes Tango's existing ADMIN_TOKEN as a bearer (constant-time), the same secret /api/admin/import
// takes; a session cookie alone is a 401. /api/upload/* is authorised by its own signature (add_chapters hands it out).
import { Hono, type Context } from "hono";
import { z } from "zod";
import { checkBearer, requireApiSession } from "@/server/auth";
import { db, secret } from "@/server/env";
import { HttpError, invalid, jsonBody } from "@/server/errors";
import { getTrack, listManagedBooks, podcastIds } from "@/server/listen/books";
import {
  addChapters, addChaptersSchema, confirmChapters, confirmChaptersSchema, createBook, createBookSchema, deleteBook, deleteBookSchema,
  listAdminTracks, parseStatuses, putTranscript, setTrackStatus, trackStatusSchema, transcriptSchema, updateBook, updateBookSchema,
} from "@/server/listen/ingest";
import { receiveUpload, uploadBase } from "@/server/listen/uploads";
import { idParam, serveObject } from "./listen";

type Env = { Bindings: CloudflareEnv };
export const ingest = new Hono<Env>();

const admin = (c: Context<Env>) => checkBearer(c.req.raw, secret("ADMIN_TOKEN"));

/** The old app's parseBody: a JSON body validated by a zod schema; 400 lists every failing field. */
async function parseBody<S extends z.ZodType>(req: Request, schema: S): Promise<z.infer<S>> {
  const r = schema.safeParse(await jsonBody(req));
  if (!r.success) throw invalid(r.error);
  return r.data;
}
const optionalId = (v: string | undefined, name: string) => (v === undefined || v === "" ? undefined : idParam(v, name));

// Chapter uploads: the signed URL is the credential (no session, no bearer, no Origin).
ingest.put("/upload/*", async (c) => c.json({ ok: true, ...(await receiveUpload(c.req.raw)) }));

ingest.get("/admin/books", async (c) => {
  admin(c);
  // Podcast shows are stored as books but have no folder and are transcribed elsewhere.
  const [books, shows] = await Promise.all([listManagedBooks(), podcastIds(db())]);
  return c.json({ books: books.filter((b) => !shows.has(b.id)) });
});

ingest.post("/admin/books", async (c) => {
  admin(c);
  return c.json({ book: await createBook(db(), await parseBody(c.req.raw, createBookSchema)) }, 201);
});

ingest.patch("/admin/books/:id", async (c) => {
  admin(c);
  return c.json({ book: await updateBook(idParam(c.req.param("id"), "id"), await parseBody(c.req.raw, updateBookSchema)) });
});

ingest.delete("/admin/books/:id", async (c) => {
  admin(c);
  await parseBody(c.req.raw, deleteBookSchema);
  return c.json(await deleteBook(db(), idParam(c.req.param("id"), "id")));
});

ingest.post("/admin/books/:id/chapters", async (c) => {
  admin(c);
  const { chapters } = await parseBody(c.req.raw, addChaptersSchema);
  return c.json(await addChapters(idParam(c.req.param("id"), "id"), chapters, uploadBase(new URL(c.req.url).origin)));
});

ingest.post("/admin/books/:id/chapters/confirm", async (c) => {
  admin(c);
  const { track_ids } = await parseBody(c.req.raw, confirmChaptersSchema);
  return c.json(await confirmChapters(idParam(c.req.param("id"), "id"), track_ids));
});

ingest.get("/admin/tracks", async (c) => {
  admin(c);
  const limit = c.req.query("limit");
  const tracks = await listAdminTracks({
    statuses: parseStatuses(c.req.query("status")),
    bookId: optionalId(c.req.query("bookId"), "bookId"),
    limit: limit ? idParam(limit, "limit") : undefined,
    notBooks: [...(await podcastIds(db()))],
  });
  return c.json({ tracks });
});

ingest.patch("/admin/tracks/:id", async (c) => {
  admin(c);
  const track = await setTrackStatus(idParam(c.req.param("id"), "id"), await parseBody(c.req.raw, trackStatusSchema));
  if (!track) throw new HttpError(404, "Track not found");
  return c.json({ track });
});

ingest.put("/admin/tracks/:id/transcript", async (c) => {
  admin(c);
  const r = await putTranscript(idParam(c.req.param("id"), "id"), await parseBody(c.req.raw, transcriptSchema));
  if (!r) throw new HttpError(404, "Track not found");
  return c.json(r);
});

// A chapter's mp3 for the scripts (sample-book.ts checks playback with Range): a session, or the MCP or admin bearer, as
// on the earlier audiobook app. The player itself uses /api/listen/audio/<trackId>.
for (const method of ["GET", "HEAD"] as const) {
  ingest.on(method, "/audio/:trackId", async (c) => {
    if (!c.req.header("authorization")) await requireApiSession(c.req.raw);
    else {
      try {
        checkBearer(c.req.raw, secret("MCP_TOKEN"));
      } catch {
        checkBearer(c.req.raw, secret("ADMIN_TOKEN"));
      }
    }
    const track = await getTrack(idParam(c.req.param("trackId"), "trackId"));
    if (!track) throw new HttpError(404, "Track not found");
    return serveObject(c.req.raw, track.audio_key, "audio/mpeg");
  });
}
