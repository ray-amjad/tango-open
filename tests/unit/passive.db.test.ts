import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ulid } from "ulid";
import worker from "@/worker/index";
import { cutAdts } from "@/lib/adts";
import type { HeardSpan } from "@/lib/heard";
import type { PassiveStop, PassiveToday } from "@/lib/passive";
import { db } from "@/server/env";
import { retireHeardBook, saveHeard } from "@/server/heard";
import { frameAt } from "@/server/listen/mp3";
import { soundKey } from "@/server/videoSound";
import { CRT, ROOT, startD1, type D1Proxy } from "./support/d1";

// Listen > Passive end to end against a real D1 and R2: what is cut, the order, one part's sound, the repeats, the minutes.
const MIN = 60_000;
const DAY = 86_400_000;
const NOW = Date.now();
const ORIGIN = "https://t.test";
const MP3 = readFileSync(path.join(ROOT, "tests/fixtures/listen/chapter-01.mp3"));
const AAC = readFileSync(path.join(ROOT, "tests/fixtures/sound/clip.aac"));
let proxy: D1Proxy;
let cookie = "";
const PASSWORD = ["local", "dev", "password"].join("-");
const sqlTime = (t: number) => new Date(t).toISOString().slice(0, 19).replace("T", " ");
const run = (sql: string, ...args: unknown[]) => proxy.env.DB.prepare(sql).bind(...args).run();
const send = (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) =>
  worker.fetch(
    new Request(ORIGIN + p, { method, headers: { origin: ORIGIN, cookie, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }) as Parameters<typeof worker.fetch>[0],
    proxy.env,
    proxy.ctx as unknown as ExecutionContext,
  );
const stops = async (q = "") => ((await (await send("GET", `/api/passive/next${q}`)).json()) as { stops: PassiveStop[] }).stops;
const today = async () => (await (await send("GET", "/api/passive/today")).json()) as PassiveToday;
const part = (id: number) => proxy.env.DB.prepare("SELECT * FROM passive_parts WHERE id = ?").bind(id).first<{ repeats: number; due_at: number; last_heard_at: number; retired_at: number | null }>();
const span = (s: PassiveStop, share: [number, number], at: number, o: Partial<HeardSpan> = {}): HeardSpan => {
  const len = s.toMs - s.fromMs;
  const fromMs = Math.round(s.fromMs + share[0] * len);
  const toMs = Math.round(s.fromMs + share[1] * len);
  return { id: ulid(), kind: s.kind, item: s.item, part: s.part, passive: s.id, fromMs, toMs, rate: 1, startedAt: at, endedAt: at + toMs - fromMs, ...o };
};

beforeAll(async () => {
  proxy = await startD1();
  const book = (id: number, shelf: string, finished: number | null) =>
    run("INSERT INTO books (id, slug, title, audio_path, shelf, finished_at, created_at, updated_at) VALUES (?, ?, ?, 'x', ?, ?, '2025-01-01 00:00:00', ?)", id, `b${id}`, `本${id}`, shelf, finished && new Date(finished).toISOString(), sqlTime(NOW - 90 * DAY));
  const track = (id: number, b: number, ms: number) =>
    run("INSERT INTO tracks (id, book_id, sort_index, filename, title, duration_ms, audio_key, file_rel_path, uploaded, is_available, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'x', 1, 1, 'completed')", id, b, id, `${id}.mp3`, `第${id}章`, ms, `k${id}`);
  await run("INSERT INTO settings VALUES ('crt_ms', ?)", String(CRT));
  await book(1, "listened", NOW - 5 * DAY); // finished: both chapters
  await track(11, 1, 16 * MIN);
  await track(12, 1, 17_763); // the fixture's real length
  await book(2, "listening", null); // one chapter finished, one half way
  await track(21, 2, 8 * MIN);
  await track(22, 2, 8 * MIN);
  await book(3, "unlistened", null);
  await track(31, 3, 8 * MIN);
  await run("INSERT INTO track_playback_progress (track_id, book_id, position_ms, updated_at) VALUES (21, 2, ?, ?), (22, 2, ?, ?)", 8 * MIN, sqlTime(NOW - 4 * DAY), 4 * MIN, sqlTime(NOW));
  await proxy.env.AUDIOBOOKS_MEDIA.put("k12", MP3);
  for (const [id, doneAt] of [["v1", NOW - 6 * DAY], ["nosound", NOW - 6 * DAY], ["half", null]] as const) {
    const v = { id, videoKey: `video/${id}/${ulid(NOW - 6 * DAY)}.mp4` };
    await run("INSERT INTO videos (id, youtube_id, title, channel, duration_s, difficulty, video_key, help_json, transcript_json, created_at, updated_at, watched_s, last_watched_at, completed_at) VALUES (?, ?, ?, 'ch', 3, 'easy', ?, '{\"segments\":[]}', '{\"cues\":[]}', 0, 0, 40, ?, ?)", id, id, `動画${id}`, v.videoKey, NOW - 6 * DAY, doneAt);
    if (id !== "nosound") await proxy.env.MEDIA.put(soundKey(v), AAC);
  }
  cookie = (await send("POST", "/api/login", { password: PASSWORD })).headers.get("set-cookie")!.split(";")[0];
}, 60_000);
afterAll(() => proxy?.dispose());

describe("passive listening", () => {
  it("is on without a setting; its switch turns it off and on again", async () => {
    expect((await (await send("GET", "/api/me")).json()) as object).toMatchObject({ settings: { passive: true } });
    expect((await send("PATCH", "/api/settings", { passive: false })).status).toBe(200);
    expect((await send("GET", "/api/passive/next")).status).toBe(404);
    expect((await proxy.env.DB.prepare("SELECT count(*) AS n FROM passive_parts").first<{ n: number }>())!.n).toBe(0);
    expect((await send("PATCH", "/api/settings", { passive: true })).status).toBe(200);
  });

  it("needs a session", async () => {
    const keep = cookie;
    cookie = "";
    for (const p of ["/next", "/today", "/audio/1"]) expect((await send("GET", `/api/passive${p}`)).status).toBe(401);
    cookie = keep;
  });

  it("cuts finished chapters and watched videos with a kept sound, once, and orders them", async () => {
    const road = await stops();
    // v1 6 days, book 1 (three parts) 5 days, book 2's finished chapter 4 days.
    expect(road.map((s) => [s.title, s.partTitle])).toEqual([
      ["動画v1", "ch"], ["本1", "1 of 2 · 第11章"], ["本2", "第21章"], ["本1", "2 of 2 · 第11章"], ["本1", "第12章"],
    ]);
    expect(road[1]).toMatchObject({ kind: "book", item: "1", part: "11", fromMs: 0, toMs: 8 * MIN, repeats: 0, old: false });
    expect(await stops()).toEqual(road);
    // What is on the road is not offered again until there is nothing else.
    const rest = await stops(`?exclude=${road.slice(0, 3).map((s) => s.id)}&before=book:1`);
    expect(rest.map((s) => s.id)).toEqual([road[3].id, road[4].id]);
    expect((await stops(`?exclude=${road.map((s) => s.id)}&before=book:1`)).length).toBeGreaterThan(0);
  });

  it("serves one part as a file of its own that ends with the soft sound, with Range", async () => {
    const road = await stops();
    const s = road.find((x) => x.part === "12")!;
    const whole = await send("GET", `/api/passive/audio/${s.id}`);
    expect([whole.status, whole.headers.get("content-type")]).toEqual([200, "audio/mpeg"]);
    const bytes = Buffer.from(await whole.arrayBuffer());
    expect(Number(whole.headers.get("content-length"))).toBe(bytes.length);
    // 17.8 s of chapter and 1.9 s of sound, frame after frame with nothing between.
    let ms = 0;
    for (let i = 0; i < bytes.length; ) {
      const f = frameAt(bytes, i);
      expect(f, `byte ${i}`).not.toBeNull();
      ms += f!.durationMs;
      i += f!.length;
    }
    expect(ms).toBeGreaterThan(19_400);
    expect(ms).toBeLessThan(19_900);
    const some = await send("GET", `/api/passive/audio/${s.id}`, undefined, { range: "bytes=100-299" });
    expect([some.status, some.headers.get("content-range")]).toEqual([206, `bytes 100-299/${bytes.length}`]);
    expect(Buffer.from(await some.arrayBuffer()).equals(bytes.subarray(100, 300))).toBe(true);

    const v = await send("GET", `/api/passive/audio/${road[0].id}`);
    expect(v.headers.get("content-type")).toBe("audio/aac");
    expect(Buffer.from(await v.arrayBuffer()).subarray(0, 9000).equals(AAC.subarray(0, 9000))).toBe(true); // 3 s; the file runs a few frames longer
    // Chapter 11 has no file: the phone moves on.
    expect((await send("GET", `/api/passive/audio/${road[1].id}`)).status).toBe(404);
  });

  it("counts a repeat at 80%, once a day, waits 10 then 30 days, then retires it", async () => {
    const s = (await stops())[1];
    const before = (await part(s.id))!;
    let at = NOW - 60 * DAY; // before the first listen: does not count
    await saveHeard(db(), [span(s, [0, 1], at)]);
    expect(await part(s.id)).toEqual(before);

    at = NOW - 4 * DAY;
    await saveHeard(db(), [span(s, [0, 0.5], at)]);
    expect((await part(s.id))!.repeats).toBe(0);
    const second = span(s, [0.45, 0.85], at + 10 * MIN);
    await saveHeard(db(), [second]);
    const end = second.endedAt;
    expect(await part(s.id)).toMatchObject({ repeats: 1, last_heard_at: end, due_at: end + 10 * DAY });
    // A resend, the tail, and hearing it again the same day change nothing.
    await saveHeard(db(), [second, span(s, [0.85, 1], end + 1000), span(s, [0, 1], end + 3_600_000)]);
    expect(await part(s.id)).toMatchObject({ repeats: 1, due_at: end + 10 * DAY });
    await saveHeard(db(), [span(s, [0, 1], NOW - 2 * DAY)]);
    expect(await part(s.id)).toMatchObject({ repeats: 2, due_at: NOW - 2 * DAY + 8 * MIN + 30 * DAY });
    await saveHeard(db(), [span(s, [0, 1], NOW - DAY)]);
    expect((await part(s.id))!.retired_at).toBe(NOW - DAY + 8 * MIN);
    expect((await stops()).some((x) => x.id === s.id)).toBe(false);
  });

  it("counts each day of a phone that was offline for days", async () => {
    const s = (await stops()).find((x) => x.part === "12")!;
    await saveHeard(db(), [span(s, [0, 1], NOW - 1 * DAY), span(s, [0, 0.4], NOW - 3 * DAY), span(s, [0, 1], NOW - 4 * DAY)]);
    expect(await part(s.id)).toMatchObject({ repeats: 2, last_heard_at: NOW - DAY + (s.toMs - s.fromMs) });
  });

  it("a skipped part comes back tomorrow", async () => {
    const [first] = await stops();
    expect((await send("POST", `/api/passive/parts/${first.id}/skip`)).status).toBe(200);
    // Its wait is unchanged, and it stays away today even with everything else on the road.
    expect((await part(first.id))!.due_at).toBe(first.dueAt);
    const after = await stops();
    expect(after.some((x) => x.id === first.id)).toBe(false);
    expect((await stops(`?exclude=${after.map((x) => x.id)}`)).some((x) => x.id === first.id)).toBe(false);
    expect((await part(first.id))!.repeats).toBe(0);
    // With one part left unskipped, that one plays again rather than a skipped one.
    const [one, ...others] = await stops();
    for (const x of others) await send("POST", `/api/passive/parts/${x.id}/skip`);
    expect((await stops(`?exclude=${one.id}`)).map((x) => x.id)).toEqual([one.id]);
    await run("UPDATE passive_parts SET skipped_until = NULL WHERE id <> ?", first.id);
    expect((await send("POST", "/api/passive/parts/99999/skip")).status).toBe(404);
  });

  it("adds up today by the clock: passive, active and how each part stands", async () => {
    const t = await today();
    const s = (await stops()).find((x) => x.part === "21")!;
    const at = t.dayStart + 1000;
    // Twice the speed: 8 minutes of recording are 4 of the clock.
    await saveHeard(db(), [span(s, [0, 1], at, { rate: 2, endedAt: at + 4 * MIN }), span(s, [0, 0.5], at + 10 * MIN, { passive: undefined })]);
    await run("INSERT INTO study_sessions (id, day, ms, cards, started_at, updated_at) VALUES ('x', ?, ?, 0, ?, 0)", Math.floor((Date.now() - CRT) / DAY), 5 * MIN, at + 20 * MIN);
    const u = await today();
    expect([u.passiveMs, u.activeMs]).toEqual([4 * MIN, 4 * MIN + 5 * MIN]);
    expect(u.strip.map((b) => b.passive)).toEqual([true, false, false]);
    expect(u.parts).toEqual([{ id: s.id, heardMs: 4 * MIN, repeats: 1, lastHeardAt: at + 4 * MIN, dueAt: at + 4 * MIN + 10 * DAY }]);
  });

  it("a deleted book takes its parts with it", async () => {
    await retireHeardBook(db(), 1);
    expect((await proxy.env.DB.prepare("SELECT count(*) AS n FROM passive_parts WHERE item = '1'").first<{ n: number }>())!.n).toBe(0);
  });

  it("cuts only chapters from a finished book and never offers a stored title page", async () => {
    const finishedAt = NOW - 5 * DAY;
    await run(
      "INSERT INTO books (id, slug, title, audio_path, shelf, finished_at, created_at, updated_at) VALUES (4, 'front-matter', 'Front matter', 'x', 'listened', ?, '2025-01-01 00:00:00', ?)",
      new Date(finishedAt).toISOString(),
      sqlTime(finishedAt),
    );
    for (const [id, title] of [[41, "タイトルページ"], [42, "第一章"], [43, "第二章"], [44, "奥付"]] as const) {
      await run(
        "INSERT INTO tracks (id, book_id, sort_index, filename, title, duration_ms, audio_key, file_rel_path, uploaded, is_available, status) VALUES (?, 4, ?, ?, ?, ?, ?, 'x', 1, 1, 'completed')",
        id,
        id,
        `${id}.mp3`,
        title,
        8 * MIN,
        `k${id}`,
      );
    }
    await run(
      "INSERT INTO passive_parts (kind, item, part, from_ms, to_ms, last_heard_at, due_at) VALUES ('book', '4', '41', 0, ?, ?, ?)",
      8 * MIN,
      finishedAt,
      NOW + 100 * DAY,
    );

    await stops(); // Cut all newly finished chapters before excluding other books from this assertion.
    const exclude = (await proxy.env.DB.prepare("SELECT id FROM passive_parts WHERE NOT (kind = 'book' AND item = '4')").all<{ id: number }>()).results.map((x) => x.id).join(",");
    const road = await stops(`?exclude=${exclude}`);
    expect(road.map((s) => s.part).sort()).toEqual(["42", "43"]);
    expect((await proxy.env.DB.prepare("SELECT part FROM passive_parts WHERE kind = 'book' AND item = '4' ORDER BY part").all<{ part: string }>()).results.map((x) => x.part)).toEqual(["41", "42", "43"]);
  });
});

describe("cutAdts", () => {
  const stream = (b: Uint8Array, step: number) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < b.length; i += step) c.enqueue(b.slice(i, i + step));
        c.close();
      },
    });
  it("cuts whole frames whatever the chunks, and pieces join up", async () => {
    for (const step of [1, 37, 1000, 1e6]) {
      const a = (await cutAdts(stream(AAC, step), 0, 1000))!;
      const b = (await cutAdts(stream(AAC, step), 1000, 60_000))!;
      const both = Buffer.concat([a.bytes, b.bytes]);
      // The frame that crosses the cut is in both.
      expect(both.length - AAC.length).toBeGreaterThanOrEqual(0);
      expect(both.length - AAC.length).toBeLessThan(1000);
      expect(Buffer.from(a.bytes).equals(AAC.subarray(0, a.bytes.length))).toBe(true);
      expect(Buffer.from(b.bytes).equals(AAC.subarray(AAC.length - b.bytes.length))).toBe(true);
    }
    expect(await cutAdts(stream(AAC, 100), 60_000, 70_000)).toBeNull();
  });
});
