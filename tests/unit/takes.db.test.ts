import { afterAll, beforeAll, describe, expect, it } from "vitest";
import worker from "@/worker/index";
import type { ShadowTake, TakesPage } from "@/lib/contract";
import { startD1, CRT, type D1Proxy } from "./support/d1";

// The Shadow page's one list (GET /api/takes) and a book take's own page, on a real D1 and R2.
const ORIGIN = "https://t.test";
const T0 = Date.UTC(2026, 11, 20, 3, 0, 0);
const MIN = 60_000;
let proxy: D1Proxy;
let cookie = "";
const send = (method: string, p: string, body?: unknown) =>
  worker.fetch(
    new Request(ORIGIN + p, { method, headers: { origin: ORIGIN, cookie }, body: body === undefined ? undefined : JSON.stringify(body) }) as Parameters<typeof worker.fetch>[0],
    proxy.env,
    proxy.ctx as unknown as ExecutionContext,
  );
const page = async (q = "") => (await (await send("GET", `/api/takes${q}`)).json()) as TakesPage;
const ids = (p: TakesPage) => p.takes.map((t) => t.id);
const sqlTime = (t: number) => new Date(t).toISOString().slice(0, 19).replace("T", " ");

beforeAll(async () => {
  proxy = await startD1();
  const DB = proxy.env.DB;
  const run = (sql: string, ...a: unknown[]) => DB.prepare(sql).bind(...a).run();
  await run("INSERT INTO settings VALUES ('crt_ms', ?)", String(CRT));
  await run("INSERT INTO notes (id, word_form, reading, sentence, created_at, updated_at) VALUES ('n1','詩吟','しぎん','<b>詩吟</b>を習う',0,0)");
  const card = (id: string, at: number, reviewed: number | null, drill: number) =>
    run("INSERT INTO recordings (id, note_id, key, content_type, bytes, duration_ms, take, speed, mode, source, created_at, reviewed_at, drill) VALUES (?,'n1',?,'audio/webm',10,2000,1,0.85,'overlap','review',?,?,?)", id, `rec/${id}.webm`, at, reviewed, drill);
  await card("c1", T0, null, 0);
  await card("c2", T0 + 2 * MIN, T0, 0);
  await card("c3", T0 + 4 * MIN, T0, 1);
  for (const [b, title] of [[1, "テストの本"], [2, "テスト番組"]] as const) {
    await run("INSERT INTO books (id, slug, title, audio_path, shelf) VALUES (?,?,?,'x','listening')", b, `b${b}`, title);
    await run("INSERT INTO tracks (id, book_id, sort_index, filename, title, duration_ms, audio_key, file_rel_path, uploaded, is_available, status) VALUES (?,?,1,'a.mp3','第1章',60000,?,'x',1,1,'completed')", b * 10, b, `a${b}`);
  }
  await run("INSERT INTO podcasts (book_id, feed_url, followed_at) VALUES (2,'https://f.test/x',0)");
  const book = async (id: string, track: number, take: number, at: number) => {
    await proxy.env.AUDIOBOOKS_MEDIA.put(`shadowing/${id}.webm`, "x");
    await run("INSERT INTO shadowing_recordings (id,track_id,sentence_start_ms,sentence_end_ms,sentence_text,speaker,take_number,r2_key,mime_type,size_bytes,duration_ms,created_at) VALUES (?,?,0,2000,'店員です。',NULL,?,?,'audio/webm',1,1800,?)", id, track, take, `shadowing/${id}.webm`, sqlTime(at));
  };
  await book("b1", 10, 1, T0 + MIN);
  await book("b2", 10, 2, T0 + 3 * MIN);
  await book("b3", 20, 1, T0 + 4 * MIN); // the same moment as c3
  const res = await send("POST", "/api/login", { password: ["local", "dev", "password"].join("-") });
  cookie = res.headers.get("set-cookie")!.split(";")[0];
}, 60_000);
afterAll(() => proxy?.dispose());

describe("GET /api/takes", () => {
  it("lists takes of cards and of books together, newest first, each saying where it comes from", async () => {
    const p = await page();
    expect(ids(p)).toEqual(["c3", "b3", "b2", "c2", "b1", "c1"]);
    expect(p.more).toBe(false);
    expect(p.takes[0]).toMatchObject({ kind: "card", word: "詩吟", text: "詩吟を習う", speed: 0.85, status: "flagged", from: null, url: "/m/rec/c3.webm" } satisfies Partial<ShadowTake>);
    expect(p.takes[1]).toMatchObject({ kind: "book", text: "店員です。", status: "not_reviewed", at: T0 + 4 * MIN, url: "/api/listen/shadowing/b3/audio", from: { title: "テスト番組", podcast: true, bookId: 2, trackId: 20, startMs: 0 } });
    expect(p.takes[2].from).toMatchObject({ title: "テストの本", podcast: false });
  });

  it("filters", async () => {
    expect(ids(await page("?show=cards"))).toEqual(["c3", "c2", "c1"]);
    expect(ids(await page("?show=books"))).toEqual(["b3", "b2", "b1"]);
    expect(ids(await page("?show=not_reviewed"))).toEqual(["b3", "b2", "b1", "c1"]);
    expect(ids(await page("?show=flagged"))).toEqual(["c3"]);
    expect((await send("GET", "/api/takes?show=x")).status).toBe(400);
  });

  it("reads on from the last one, so every take is reached once, also between two of the same moment", async () => {
    for (const limit of [1, 2, 4]) {
      const seen: string[] = [];
      let q = "";
      for (let i = 0; i < 10; i++) {
        const p = await page(`?limit=${limit}${q}`);
        seen.push(...ids(p));
        if (!p.more) break;
        const last = p.takes[p.takes.length - 1];
        q = `&before=${last.at}:${last.id}`;
      }
      expect(seen).toEqual(["c3", "b3", "b2", "c2", "b1", "c1"]);
    }
    expect((await send("GET", "/api/takes?before=1")).status).toBe(400);
  });

  it("needs a session", async () => {
    const keep = cookie;
    cookie = "";
    expect((await send("GET", "/api/takes")).status).toBe(401);
    expect((await send("GET", "/api/listen/shadowing/b1")).status).toBe(401);
    cookie = keep;
  });
});

describe("a book take", () => {
  it("comes with the other takes of its sentence, and never its storage key", async () => {
    const r = (await (await send("GET", "/api/listen/shadowing/b1")).json()) as { recording: Record<string, unknown>; takes: { id: string }[] };
    expect(r.recording).toMatchObject({ id: "b1", takeNumber: 1, bookTitle: "テストの本" });
    expect(r.recording).not.toHaveProperty("r2Key");
    expect(r.takes.map((t) => t.id)).toEqual(["b2", "b1"]);
  });

  it("deleted: its row and its sound go, the others stay", async () => {
    expect((await send("DELETE", "/api/listen/shadowing/b1")).status).toBe(200);
    expect((await send("GET", "/api/listen/shadowing/b1")).status).toBe(404);
    expect(await proxy.env.AUDIOBOOKS_MEDIA.head("shadowing/b1.webm")).toBeNull();
    expect(ids(await page("?show=books"))).toEqual(["b3", "b2"]);
  });
});
