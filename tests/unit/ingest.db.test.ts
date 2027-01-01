import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import worker from "@/worker/index";
import { hmac } from "@/server/crypto";
import { db, type Db } from "@/server/env";
import { deleteBook } from "@/server/listen/ingest";
import { buildMcpServer } from "@/server/mcp";
import { ROOT, startD1, type D1Proxy } from "./support/d1";

// 聴く book ingest on an in-memory D1 + R2: the earlier audiobook app's /api/admin routes, the signed upload PUT and the MCP
// ingest tools, wire-compatible with the old Worker , then the book as
// the Listen player sees it.
const ORIGIN = "https://tango.test";
const PASSWORD = ["local", "dev", "password"].join("-");
const FIX = path.join(ROOT, "tests/fixtures/listen");
const fixture = JSON.parse(readFileSync(path.join(FIX, "book.json"), "utf8"));
const MP3 = new Uint8Array(readFileSync(path.join(FIX, "chapter-01.mp3")));
// A 1×1 PNG, built at run time.
const PNG_B64 = ["iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk", "YPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="].join("");

let proxy: D1Proxy;
let client: Client;
let cookie = "";
let adminToken = "";
let mcpToken = "";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type Opts = { auth?: string | null; cookie?: boolean; body?: unknown; headers?: Record<string, string>; raw?: BodyInit };

async function req(method: string, p: string, o: Opts = {}) {
  const headers: Record<string, string> = { ...(o.headers ?? {}) };
  const auth = o.auth === undefined ? adminToken : o.auth;
  if (auth !== null) headers.authorization = `Bearer ${auth}`;
  if (o.cookie) Object.assign(headers, { cookie, origin: ORIGIN });
  if (o.body !== undefined) headers["content-type"] = "application/json";
  const res = await worker.fetch(
    new Request(p.startsWith("http") ? p : ORIGIN + p, { method, headers, body: o.raw ?? (o.body === undefined ? undefined : JSON.stringify(o.body)) }) as unknown as Parameters<typeof worker.fetch>[0],
    proxy.env,
    proxy.ctx as unknown as ExecutionContext,
  );
  return { status: res.status, headers: res.headers, json: (await res.clone().json().catch(() => null)) as Json, res };
}
async function mcp<T = Json>(name: string, args: Record<string, unknown>): Promise<T> {
  const r = await client.callTool({ name, arguments: args });
  const text = (r.content as { text: string }[])[0].text;
  if (r.isError) throw new Error(text);
  return JSON.parse(text) as T;
}
/** An upload URL's path and query on the test origin (its base is LOCAL_UPLOADS or the request's origin). */
const onOrigin = (u: string) => {
  const url = new URL(u);
  return `${ORIGIN}${url.pathname}${url.search}`;
};
const put = (url: string, body: Uint8Array, headers: Record<string, string>) => req("PUT", onOrigin(url), { auth: null, headers, raw: body as unknown as BodyInit });
const ab = (q: string, ...b: unknown[]) => proxy.env.DB.prepare(q).bind(...b).all<Json>().then((r) => r.results);

const chapter = (filename: string, size = MP3.byteLength) => ({ filename, title: `章 ${filename}`, duration_ms: fixture.tracks[0].duration_ms, size_bytes: size });

beforeAll(async () => {
  proxy = await startD1();
  adminToken = proxy.env.ADMIN_TOKEN;
  mcpToken = proxy.env.MCP_TOKEN;
  const login = await req("POST", "/api/login", { auth: null, body: { password: PASSWORD }, headers: { origin: ORIGIN } });
  cookie = login.headers.get("set-cookie")!.split(";")[0];
  const server = buildMcpServer(db, ORIGIN);
  client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
}, 60_000);

afterAll(async () => {
  await client?.close();
  await proxy?.dispose();
});

describe("聴く ingest: auth", () => {
  const routes: [string, string, unknown?][] = [
    ["GET", "/api/admin/books"],
    ["POST", "/api/admin/books", { slug: "x", title: "x", shelf: "library" }],
    ["PATCH", "/api/admin/books/1", { title: "y" }],
    ["DELETE", "/api/admin/books/1", { confirm: true }],
    ["POST", "/api/admin/books/1/chapters", { chapters: [chapter("01.mp3")] }],
    ["POST", "/api/admin/books/1/chapters/confirm", {}],
    ["GET", "/api/admin/tracks"],
    ["PATCH", "/api/admin/tracks/1", { status: "queued" }],
    ["PUT", "/api/admin/tracks/1/transcript", { sentences: [] }],
  ];
  it("every admin route is a 401 with no token, a wrong token, the MCP token or a session cookie alone", async () => {
    expect(adminToken).toBeTruthy();
    for (const [method, p, body] of routes) {
      for (const o of [{ auth: null }, { auth: "wrong" }, { auth: `${adminToken}x` }, { auth: mcpToken }, { auth: null, cookie: true }] as Opts[]) {
        const r = await req(method, p, { ...o, body });
        expect(r.status, `${method} ${p} ${JSON.stringify(o)}`).toBe(401);
      }
    }
    expect(await ab("SELECT * FROM books")).toEqual([]);
  });

  it("/api/audio needs a session or the MCP/admin bearer", async () => {
    expect((await req("GET", "/api/audio/1", { auth: null })).status).toBe(401);
    expect((await req("GET", "/api/audio/1", { auth: "wrong" })).status).toBe(401);
    expect((await req("GET", "/api/audio/1", { auth: mcpToken })).status).toBe(404);
    expect((await req("GET", "/api/audio/1", { auth: null, cookie: true })).status).toBe(404);
  });
});

describe("聴く ingest: the admin HTTP flow (local/admin-client.ts)", () => {
  let bookId = 0;
  let slots: Json[] = [];
  const slug = "ingest-book";

  it("creates a book (201), refuses its slug again (409) and validates the body (400)", async () => {
    const r = await req("POST", "/api/admin/books", { body: { slug, title: fixture.book.title, author: fixture.book.author, shelf: "unlistened" } });
    expect(r.status).toBe(201);
    expect(r.json.book).toMatchObject({ slug, shelf: "unlistened", audio_path: `audiobooks/unlistened/${slug}`, is_available: true, track_count: 0, uploaded_count: 0 });
    bookId = r.json.book.id;
    expect((await req("POST", "/api/admin/books", { body: { slug, title: "again", shelf: "library" } })).status).toBe(409);
    const bad = await req("POST", "/api/admin/books", { body: { slug: "a/b", title: "", shelf: "nope" } });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatch(/slug/);
    expect((await req("GET", "/api/admin/books")).json.books.map((b: Json) => b.slug)).toEqual([slug]);
  });

  it("updates a book; a move into listened stamps a finish date", async () => {
    const r = await req("PATCH", `/api/admin/books/${bookId}`, { body: { shelf: "listened" } });
    expect(r.status).toBe(200);
    expect(r.json.book.finished_at).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const back = await req("PATCH", `/api/admin/books/${bookId}`, { body: { shelf: "unlistened" } });
    expect(back.json.book).toMatchObject({ shelf: "unlistened", finished_at: null });
    expect((await req("PATCH", `/api/admin/books/${bookId}`, { body: {} })).status).toBe(400);
    expect((await req("PATCH", "/api/admin/books/999", { body: { title: "x" } })).status).toBe(404);
  });

  it("adds chapters with a signed upload URL each, hidden until confirmed", async () => {
    const r = await req("POST", `/api/admin/books/${bookId}/chapters`, { body: { chapters: [chapter("01.mp3"), chapter("02 二.mp3")] } });
    expect(r.status).toBe(200);
    slots = r.json.chapters;
    expect(slots.map((c: Json) => c.key)).toEqual([`audio/${slug}/01.mp3`, `audio/${slug}/02 二.mp3`]);
    for (const c of slots) {
      expect(c).toMatchObject({ uploaded: false, method: "PUT", headers: { "Content-Type": "audio/mpeg", "Content-Length": String(MP3.byteLength) } });
      expect(new URL(c.upload_url).pathname).toBe(`/api/upload/${c.key.split("/").map(encodeURIComponent).join("/")}`);
      expect(Date.parse(c.expires_at) - Date.now()).toBeGreaterThan(59 * 60_000);
    }
    expect((await req("POST", `/api/admin/books/${bookId}/chapters`, { body: { chapters: [chapter("a.mp3"), chapter("a.mp3")] } })).status).toBe(400);
    expect((await req("POST", `/api/admin/books/${bookId}/chapters`, { body: { chapters: [chapter("big.mp3", 100 * 1024 * 1024 + 1)] } })).status).toBe(400);
    expect((await req("GET", `/api/listen/books`, { auth: null, cookie: true })).json.books).toEqual([]);
  });

  it("refuses an upload with a wrong key, size, signature, type or an expired URL", async () => {
    const [s] = slots;
    const u = new URL(onOrigin(s.upload_url));
    const other = new URL(u);
    other.pathname = `/api/upload/audio/${slug}/other.mp3`;
    expect((await put(other.toString(), MP3, s.headers)).status).toBe(403);
    const bigger = new URL(u);
    bigger.searchParams.set("size", String(MP3.byteLength + 1));
    expect((await put(bigger.toString(), MP3, { ...s.headers, "Content-Length": String(MP3.byteLength + 1) })).status).toBe(403);
    const badSig = new URL(u);
    const sig = u.searchParams.get("sig")!;
    badSig.searchParams.set("sig", (sig[0] === "x" ? "y" : "x") + sig.slice(1));
    expect((await put(badSig.toString(), MP3, s.headers)).status).toBe(403);
    const later = new URL(u);
    later.searchParams.set("exp", String(Number(u.searchParams.get("exp")) + 60));
    expect((await put(later.toString(), MP3, s.headers)).status).toBe(403);
    // A correctly signed URL whose expiry has passed.
    const exp = Math.floor(Date.now() / 1000) - 10;
    const expired = new URL(u);
    expired.searchParams.set("exp", String(exp));
    expired.searchParams.set("sig", await hmac(proxy.env.SESSION_SECRET, `upload\n${s.key}\n${MP3.byteLength}\n${exp}`));
    const ex = await put(expired.toString(), MP3, s.headers);
    expect(ex.status).toBe(403);
    expect(ex.json.error).toMatch(/expired/);
    expect((await put(u.toString(), MP3, { ...s.headers, "Content-Type": "audio/ogg" })).status).toBe(415);
    expect((await put(u.toString(), MP3.slice(1), { ...s.headers, "Content-Length": String(MP3.byteLength - 1) })).status).toBe(400);
    expect(await proxy.env.AUDIOBOOKS_MEDIA.head(s.key)).toBeNull();
  });

  it("confirm lists what is missing; the uploads land under audio/<slug>/ and confirm makes them playable", async () => {
    const before = await req("POST", `/api/admin/books/${bookId}/chapters/confirm`, { body: {} });
    expect(before.json).toMatchObject({ book_id: bookId, confirmed: [] });
    expect(before.json.missing.map((m: Json) => m.reason)).toEqual(["not in R2", "not in R2"]);
    for (const s of slots) {
      const r = await put(s.upload_url, MP3, s.headers);
      expect(r.status).toBe(200);
      expect(r.json).toEqual({ ok: true, key: s.key, size_bytes: MP3.byteLength });
    }
    const one = await req("POST", `/api/admin/books/${bookId}/chapters/confirm`, { body: { track_ids: [slots[0].track_id, 9999] } });
    expect(one.json.confirmed.map((c: Json) => c.track_id)).toEqual([slots[0].track_id]);
    expect(one.json.missing).toEqual([{ track_id: 9999, key: null, reason: "not a track of this book" }]);
    // A confirmed chapter's URL can't replace it.
    expect((await put(slots[0].upload_url, MP3, slots[0].headers)).status).toBe(409);
    const rest = await req("POST", `/api/admin/books/${bookId}/chapters/confirm`, { body: {} });
    expect(rest.json.confirmed.map((c: Json) => c.track_id)).toEqual([slots[1].track_id]);
    // Re-adding the same chapters: already uploaded, no URL.
    const again = await req("POST", `/api/admin/books/${bookId}/chapters`, { body: { chapters: [chapter("01.mp3"), chapter("02 二.mp3")] } });
    expect(again.json.chapters.map((c: Json) => [c.uploaded, c.upload_url])).toEqual([[true, null], [true, null]]);
  });

  it("lists tracks by status, sets status, and puts transcripts (given words and server-segmented)", async () => {
    const pending = await req("GET", `/api/admin/tracks?bookId=${bookId}`);
    expect(pending.json.tracks.map((t: Json) => [t.id, t.status])).toEqual(slots.map((s) => [s.track_id, "pending"]));
    expect((await req("GET", "/api/admin/tracks?status=nope")).status).toBe(400);
    const st = await req("PATCH", `/api/admin/tracks/${slots[0].track_id}`, { body: { status: "processing", assembly_transcript_id: "aai-1" } });
    expect(st.json.track).toMatchObject({ status: "processing", assemblyTranscriptId: "aai-1", uploaded: true, isAvailable: true });
    expect((await req("PATCH", "/api/admin/tracks/9999", { body: { status: "queued" } })).status).toBe(404);

    const sentences = fixture.tracks[0].sentences;
    const tx = await req("PUT", `/api/admin/tracks/${slots[0].track_id}/transcript`, { body: { segmentation_version: 4, sentences } });
    expect(tx.status).toBe(200);
    expect(tx.json).toEqual({ track_id: slots[0].track_id, sentence_count: 3, word_count: sentences.reduce((n: number, s: Json) => n + s.words.length, 0) });
    const noWords = sentences.map((s: Json) => ({ text: s.text, start_ms: s.start_ms, end_ms: s.end_ms }));
    const tx2 = await req("PUT", `/api/admin/tracks/${slots[1].track_id}/transcript`, { body: { sentences: noWords } });
    expect(tx2.json.word_count).toBeGreaterThan(3);
    const bad = await req("PUT", `/api/admin/tracks/${slots[1].track_id}/transcript`, { body: { sentences: [{ text: "x", start_ms: 10, end_ms: 5 }] } });
    expect(bad.status).toBe(400);
    expect((await req("GET", `/api/admin/tracks?bookId=${bookId}&status=completed`)).json.tracks).toHaveLength(2);
  });

  it("the Listen library, player transcript and audio show the new book without a deploy", async () => {
    const books = await req("GET", "/api/listen/books", { auth: null, cookie: true });
    expect(books.json.books).toEqual([expect.objectContaining({ id: bookId, slug, trackCount: 2, completedCount: 2 })]);
    const book = await req("GET", `/api/listen/books/${bookId}`, { auth: null, cookie: true });
    expect(book.json.book.tracks.map((t: Json) => t.filename)).toEqual(["01.mp3", "02 二.mp3"]);
    const t = await req("GET", `/api/listen/tracks/${slots[1].track_id}/transcript`, { auth: null, cookie: true });
    expect(t.json.sentences.map((s: Json) => s.text)).toEqual(fixture.tracks[0].sentences.map((s: Json) => s.text));
    for (const s of t.json.sentences) expect(s.words.map((w: Json) => w.text).join("")).toBe(s.text.replace(/\s/g, ""));
    const audio = await req("GET", `/api/audio/${slots[0].track_id}`, { auth: mcpToken, headers: { range: "bytes=100-1123" } });
    expect(audio.status).toBe(206);
    expect(audio.headers.get("content-range")).toBe(`bytes 100-1123/${MP3.byteLength}`);
    expect(new Uint8Array(await audio.res.arrayBuffer())).toEqual(MP3.slice(100, 1124));
  });

  it("delete needs confirm: true, removes rows and objects, and Tango's cover and translations for it", async () => {
    await mcp("set_book_cover", { book: bookId, image_base64: PNG_B64 });
    await mcp("put_translations", { track_id: slots[0].track_id, translations: [{ index: 0, en: "x" }] });
    expect((await req("DELETE", `/api/admin/books/${bookId}`, { body: {} })).status).toBe(400);
    const r = await req("DELETE", `/api/admin/books/${bookId}`, { body: { confirm: true } });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ book_id: bookId, slug, deleted: { tracks: 2, highlights: 0, recordings: 0, objects: 2 } });
    expect(await ab("SELECT id FROM books")).toEqual([]);
    expect(await ab("SELECT id FROM sentences")).toEqual([]);
    expect((await proxy.env.AUDIOBOOKS_MEDIA.list({ prefix: `audio/${slug}/` })).objects).toEqual([]);
    expect((await proxy.env.MEDIA.list({ prefix: `covers/${bookId}/` })).objects).toEqual([]);
    expect((await proxy.env.DB.prepare("SELECT COUNT(*) AS n FROM listen_books").first<Json>()).n).toBe(0);
    expect((await proxy.env.DB.prepare("SELECT COUNT(*) AS n FROM listen_translations").first<Json>()).n).toBe(0);
    expect((await req("DELETE", `/api/admin/books/${bookId}`, { body: { confirm: true } })).status).toBe(404);
    expect((await req("GET", `/api/audio/${slots[0].track_id}`, { auth: mcpToken })).status).toBe(404);
  });
});

describe("聴く ingest: MCP tools", () => {
  it("lists the ingest tools with the earlier audiobook app's annotations", async () => {
    const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t.annotations]));
    for (const n of ["create_book", "update_book", "add_chapters", "confirm_chapters", "set_track_status"]) expect(tools.get(n)).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    for (const n of ["delete_book", "put_transcript"]) expect(tools.get(n)).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });

  it("create_book → add_chapters → PUT → confirm_chapters → put_transcript → set_track_status → delete_book", async () => {
    const { book } = await mcp("create_book", { slug: "mcp-book", title: "MCP本", shelf: "listening" });
    expect((await mcp("update_book", { book_id: book.id, author: "著者" })).book.author).toBe("著者");
    await expect(mcp("create_book", { slug: "mcp-book", title: "x", shelf: "listening" })).rejects.toThrow(/already exists/);
    const added = await mcp("add_chapters", { book_id: book.id, chapters: [chapter("01.mp3")] });
    const [slot] = added.chapters;
    // The MCP request's origin (here ORIGIN) unless LOCAL_UPLOADS overrides it for wrangler dev.
    const local = (proxy.env as Json).LOCAL_UPLOADS as string | undefined;
    const base = local ? (local === "1" ? "http://localhost:8788" : local) : ORIGIN;
    expect(new URL(slot.upload_url).origin).toBe(base);
    expect((await put(slot.upload_url, MP3, slot.headers)).status).toBe(200);
    const c = await mcp("confirm_chapters", { book_id: book.id });
    expect(c.confirmed.map((x: Json) => x.track_id)).toEqual([slot.track_id]);
    const tx = await mcp("put_transcript", { track_id: slot.track_id, sentences: fixture.tracks[0].sentences });
    expect(tx.sentence_count).toBe(3);
    expect((await mcp("get_transcript", { track_id: slot.track_id })).track.status).toBe("completed");
    expect((await mcp("set_track_status", { track_id: slot.track_id, status: "error", error: "boom" })).track).toMatchObject({ status: "error", error: "boom" });
    await expect(mcp("set_track_status", { track_id: 9999, status: "queued" })).rejects.toThrow(/No track 9999/);
    const logged = await proxy.env.DB.prepare("SELECT tool, args_json FROM mcp_log WHERE tool = 'put_transcript'").first<Json>();
    expect(logged.tool).toBe("put_transcript");
    expect(await mcp("list_books", {})).toMatchObject({ books: [expect.objectContaining({ slug: "mcp-book", track_count: 1, uploaded_count: 1, is_available: true })] });
    await expect(mcp("delete_book", { book_id: book.id })).rejects.toThrow();
    const d = await mcp("delete_book", { book_id: book.id, confirm: true });
    expect(d.deleted).toMatchObject({ tracks: 1, objects: 1 });
    await expect(mcp("get_book", { book: "mcp-book" })).rejects.toThrow(/no book/i);
  });
});

describe("聴く ingest: delete_book is retryable", () => {
  it("a failed Tango cleanup leaves the book in place; the retry removes everything, and a new book on the same id inherits nothing", async () => {
    const { book } = await mcp("create_book", { slug: "retry-book", title: "再試行", shelf: "library" });
    const [slot] = (await mcp("add_chapters", { book_id: book.id, chapters: [chapter("01.mp3")] })).chapters;
    expect((await put(slot.upload_url, MP3, slot.headers)).status).toBe(200);
    await mcp("confirm_chapters", { book_id: book.id });
    await mcp("put_transcript", { track_id: slot.track_id, sentences: fixture.tracks[0].sentences });
    await mcp("set_book_cover", { book: book.id, image_base64: PNG_B64 });
    await mcp("put_translations", { track_id: slot.track_id, translations: [{ index: 0, en: "x" }] });
    const tangoRows = async () => [
      (await proxy.env.DB.prepare("SELECT COUNT(*) AS n FROM listen_books WHERE book_id = ?").bind(book.id).first<Json>()).n,
      (await proxy.env.DB.prepare("SELECT COUNT(*) AS n FROM listen_translations WHERE track_id = ?").bind(slot.track_id).first<Json>()).n,
    ];
    expect(await tangoRows()).toEqual([1, 1]);

    // Tango's D1 fails mid-delete: the audiobooks rows must still be there, so the call can be repeated.
    const failing = { delete: () => { throw new Error("Tango D1 unavailable"); } } as unknown as Db;
    await expect(deleteBook(failing, book.id)).rejects.toThrow(/Tango D1 unavailable/);
    expect(await ab("SELECT id FROM books WHERE id = ?", book.id)).toHaveLength(1);
    expect(await ab("SELECT id FROM tracks WHERE book_id = ?", book.id)).toHaveLength(1);

    const r = await mcp("delete_book", { book_id: book.id, confirm: true });
    expect(r).toMatchObject({ book_id: book.id, slug: "retry-book", deleted: { tracks: 1 } });
    expect(await ab("SELECT id FROM books WHERE id = ?", book.id)).toEqual([]);
    expect(await tangoRows()).toEqual([0, 0]);
    expect((await proxy.env.MEDIA.list({ prefix: `covers/${book.id}/` })).objects).toEqual([]);

    // SQLite hands the next book the same id; it starts with no cover.
    const { book: next } = await mcp("create_book", { slug: "retry-book-2", title: "次", shelf: "library" });
    expect(next.id).toBe(book.id);
    expect((await proxy.env.DB.prepare("SELECT COUNT(*) AS n FROM listen_books WHERE book_id = ?").bind(next.id).first<Json>()).n).toBe(0);
    await mcp("delete_book", { book_id: next.id, confirm: true });
  });
});

describe("聴く ingest: delete_book against concurrent Listen writes", () => {
  /** A book with one transcribed, playable chapter. */
  async function bookWithChapter(slug: string) {
    const { book } = await mcp("create_book", { slug, title: slug, shelf: "library" });
    const [slot] = (await mcp("add_chapters", { book_id: book.id, chapters: [chapter("01.mp3")] })).chapters;
    expect((await put(slot.upload_url, MP3, slot.headers)).status).toBe(200);
    await mcp("confirm_chapters", { book_id: book.id });
    await mcp("put_transcript", { track_id: slot.track_id, sentences: fixture.tracks[0].sentences });
    return { bookId: book.id as number, trackId: slot.track_id as number };
  }
  const tangoRows = async (bookId: number, trackId: number) => [
    (await proxy.env.DB.prepare("SELECT COUNT(*) AS n FROM listen_books WHERE book_id = ?").bind(bookId).first<Json>()).n,
    (await proxy.env.DB.prepare("SELECT COUNT(*) AS n FROM listen_translations WHERE track_id = ?").bind(trackId).first<Json>()).n,
    (await proxy.env.MEDIA.list({ prefix: `covers/${bookId}/` })).objects.length,
  ];

  it("a cover and a translation written between the first Tango sweep and the audiobooks delete are swept too", async () => {
    const { bookId, trackId } = await bookWithChapter("race-book");
    // Tango's D1, with set_book_cover and put_translations landing right after the first sweep's last delete
    // (listen_translations), while the book and its track still exist.
    const real = db();
    let deletes = 0;
    let interleaved: Json = null;
    const racing = new Proxy(real, {
      get(t, k) {
        if (k !== "delete") return Reflect.get(t, k, t);
        return (table: Parameters<typeof real.delete>[0]) => {
          const builder = t.delete(table);
          const n = ++deletes;
          return {
            where: (cond: Parameters<typeof builder.where>[0]) =>
              builder.where(cond).then(async (r) => {
                if (n === 3) {
                  interleaved = {
                    cover: await mcp("set_book_cover", { book: bookId, image_base64: PNG_B64 }),
                    translations: await mcp("put_translations", { track_id: trackId, translations: [{ index: 0, en: "late" }] }),
                  };
                  expect(await tangoRows(bookId, trackId)).toEqual([1, 1, 1]);
                }
                return r;
              }),
          };
        };
      },
    }) as Db;
    const r = await deleteBook(racing, bookId);
    expect(interleaved?.cover.cover_key).toMatch(new RegExp(`^covers/${bookId}/`));
    expect(r).toMatchObject({ book_id: bookId, deleted: { tracks: 1 } });
    expect(await ab("SELECT id FROM books WHERE id = ?", bookId)).toEqual([]);
    expect(await tangoRows(bookId, trackId)).toEqual([0, 0, 0]);
    // After the delete, the same writes refuse the book and track.
    await expect(mcp("set_book_cover", { book: bookId, image_base64: PNG_B64 })).rejects.toThrow(/No book/);
    await expect(mcp("put_translations", { track_id: trackId, translations: [{ index: 0, en: "x" }] })).rejects.toThrow();
  });

  it("a new book that reuses an id clears Tango rows left under it (a failed second sweep)", async () => {
    const { bookId } = await bookWithChapter("leftover-book");
    await mcp("delete_book", { book_id: bookId, confirm: true });
    // As if a late cover landed after the delete's last sweep.
    const key = `covers/${bookId}/LEFTOVER.png`;
    await proxy.env.MEDIA.put(key, new Uint8Array([1]));
    await proxy.env.DB.prepare("INSERT INTO listen_books (book_id, cover_key, cover_type, cover_bytes, cover_source, updated_at) VALUES (?, ?, 'image/png', 1, 'upload', 0)").bind(bookId, key).run();
    const { book } = await mcp("create_book", { slug: "leftover-book-2", title: "次", shelf: "library" });
    expect(book.id).toBe(bookId);
    expect((await proxy.env.DB.prepare("SELECT COUNT(*) AS n FROM listen_books WHERE book_id = ?").bind(bookId).first<Json>()).n).toBe(0);
    expect(await proxy.env.MEDIA.head(key)).toBeNull();
    await mcp("delete_book", { book_id: bookId, confirm: true });
  });
});
