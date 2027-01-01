import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CRT, startD1, type D1Proxy } from "./support/d1";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ulid } from "ulid";
import worker from "@/worker/index";
import { db } from "@/server/env";
import { buildMcpServer } from "@/server/mcp";
import { fulfilMineRequest, HelpTrackSchema, requestMine, sanitizeHelpHtml, saveCards, TranscriptSchema } from "@/server/watch";
import { lengthWithHelp, visibleSegments, type HelpTrack } from "@/lib/contract";

// 見る end to end on an in-memory D1 + R2: publish over MCP, read it on the web API, stream the video with Range,
// Save (idempotent, front of the new queue, video order), mine, quiz, and read it all back with list_watch_activity.
const ORIGIN = "https://tango.test";
const YT = "abcDEF12345";
const BYTES = new Uint8Array(1000).map((_, i) => i % 251);
const PASSWORD = ["local", "dev", "password"].join("-");

let proxy: D1Proxy;
let client: Client;
let cookie = "";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
async function call(method: string, p: string, init: { body?: BodyInit | object; headers?: Record<string, string>; noCookie?: boolean } = {}) {
  const isJson = init.body !== undefined && !(init.body instanceof Uint8Array) && typeof init.body === "object";
  const res = await worker.fetch(
    new Request(ORIGIN + p, {
      method,
      headers: { ...(init.noCookie ? {} : { cookie }), ...(method !== "GET" ? { origin: ORIGIN } : {}), ...(isJson ? { "content-type": "application/json" } : {}), ...init.headers },
      body: isJson ? JSON.stringify(init.body) : (init.body as BodyInit | undefined),
    }) as unknown as Parameters<typeof worker.fetch>[0],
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
const rows = (q: string, ...b: unknown[]) => proxy.env.DB.prepare(q).bind(...b).all<Json>().then((r) => r.results);

const mediaKey = (ext: string) => `media/${ulid()}.${ext}`;
const put = (key: string, type: string, body: Uint8Array | string = "x") => proxy.env.MEDIA.put(key, body, { httpMetadata: { contentType: type } });

const seg = (o: Record<string, unknown>) => ({ title: "t", body_html: "", keywords: [], image_key: null, narration_key: null, duration_s: 10, replay: null, ...o });
const cues = Array.from({ length: 8 }, (_, i) => ({ i, start: i * 5, end: i * 5 + 4, text: `行${i}の文です。`, speaker: i % 2 ? "B" : "A" }));
let videoKey = "";
let pic = "";
let audio = "";
const pkg = (o: Record<string, unknown> = {}) => ({
  youtube_id: YT,
  title: "中古車が一番安くなるのは何月?",
  channel: "中古車屋さん",
  duration_s: 40,
  domain: "車・免許",
  stats: { coverage: 92, speed: "fast", speakers: 2, difficulty: "medium" },
  video_key: videoKey,
  thumbnail_key: pic,
  help_track: {
    segments: [
      seg({ id: "s1", kind: "primer", at: 0, level: 1, body_html: "これは<b>決算</b>の話。<script>alert(1)</script><a href='https://x'>x</a>", narration_key: audio }),
      seg({ id: "s2", kind: "next", at: 10, level: 2, keywords: ["決算"] }),
      seg({ id: "s3", kind: "replay", at: 20, level: 3, replay: { start: 12, end: 16, rate: 0.8 } }),
      seg({ id: "s4", kind: "recap", at: 40, level: 1 }),
    ],
  },
  transcript: { cues },
  quiz: [
    { start: 5, end: 12, question: "なぜ笑った?", reference: "業者あるあるだから", key_points: ["毎年同じ質問"] },
    { start: 20, end: 30, question: "3月は?", reference: "高い", key_points: [] },
  ],
  cards: [
    // Given out of video order: Save must queue them by cue.
    { cue: 6, word_form: "引っ越し", reading: "ひっこし", sentence: "<b>引っ越し</b>シーズン", explanation: "<b>引っ越し</b>は…", picture_key: pic, sentence_audio_key: audio },
    { cue: 1, word_form: "決算", reading: "けっさん", sentence: "実は3月って<b>決算</b>なんで<img src=x onerror=alert(1)>", tags: ["video::abc"] },
    { cue: 3, word_form: "相場", reading: "そうば", sentence: "<b>相場</b>は上がる" },
    {
      cue: 4,
      word_form: "走行距離",
      reading: "そうこうきょり",
      sentence: "<b>走行距離</b>が短い車は高い",
      explanation: "<b>走行距離</b>は車が走った長さだよ",
      english: "<p><b>走行距離</b> means mileage</p>",
      sentence_audio_key: audio,
      picture_key: pic,
      source_url: "https://youtu.be/abcDEF12345?t=20",
      tags: ["video::abc", "watch"],
    },
    { cue: null, word_form: "ぶっちゃけ", reading: "ぶっちゃけ", sentence: "<b>ぶっちゃけ</b>9月", already_known: true },
  ],
  ...o,
});

beforeAll(async () => {
  proxy = await startD1();
  const DB = proxy.env.DB;
  const params = JSON.stringify([0.2172, 1.1771, 3.2602, 16.1507, 7.0114, 0.57, 2.0966, 0.0069, 1.5261, 0.112, 1.0178, 1.849, 0.1133, 0.3127, 2.2934, 0.2191, 3.0004, 0.7536, 0.3332, 0.1437, 0.2]);
  await DB.batch([
    DB.prepare("INSERT INTO settings VALUES ('crt_ms', ?)").bind(String(CRT)),
    DB.prepare("INSERT INTO deck_configs VALUES ('dc_1','c',10,9999,'[1,10]','[10]',0.85,?,36500,5,0)").bind(params),
    DB.prepare("INSERT INTO decks (id, name, config_id, position) VALUES ('d_main','Main','dc_1',0), ('d_def','Deferred','dc_1',1)"),
    // An existing new queue (positions 5..7) and a note the learner already has (走行距離).
    DB.prepare(
      `INSERT INTO notes (id, word_form, reading, sentence, created_at, updated_at) VALUES ('n_a','机','つくえ','机',0,0), ('n_b','椅子','いす','椅子',0,0)`,
    ),
    // 走行距離: a reviewed card with its own content, tags and an archive, which a ticked video card replaces in place.
    DB.prepare(
      `INSERT INTO notes (id, word_form, reading, sentence, explanation, english, sentence_audio_key, tags_json, previous_versions, ai_instructions, version, created_at, updated_at)
       VALUES ('n_k','走行距離','そうこうきょり','古い<b>走行距離</b>の文<br>二行目','古い説明','old english','media/OLDAUDIO.mp3','["mine::old","video::abc"]','<div class="sm-prev" data-archived="2026-01-01">もっと古い文</div>','fix it',3,0,0)`,
    ),
    DB.prepare(
      `INSERT INTO cards (id, note_id, deck_id, type, queue, new_position, updated_at) VALUES ('c_a','n_a','d_main','new','new',5,0), ('c_b','n_b','d_main','new','new',6,0)`,
    ),
    DB.prepare("INSERT INTO media (key, sha256, content_type, bytes, ref_count, created_at) VALUES ('media/OLDAUDIO.mp3','x','audio/mpeg',1,1,0)"),
    DB.prepare(
      `INSERT INTO cards (id, note_id, deck_id, type, queue, due_day, new_position, interval_days, stability, difficulty, last_review_at, reps, lapses, version, updated_at)
       VALUES ('c_k','n_k','d_main','review','review',120,NULL,30,25.5,6.1,1000,9,2,4,0)`,
    ),
  ]);
  videoKey = `video/${YT}/${ulid()}.mp4`;
  await put(videoKey, "video/mp4", BYTES);
  pic = mediaKey("jpg");
  audio = mediaKey("mp3");
  await put(pic, "image/jpeg");
  await put(audio, "audio/mpeg");
  const login = await call("POST", "/api/login", { body: { password: PASSWORD } });
  cookie = login.headers.get("set-cookie")!.split(";")[0];
  const server = buildMcpServer(db);
  client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
}, 60_000);

afterAll(async () => {
  await client?.close();
  await proxy?.dispose();
});

describe("help track schema", () => {
  const track = pkgTrack();
  function pkgTrack() {
    return {
      segments: [
        seg({ id: "a", kind: "primer", at: 0, level: 1, duration_s: 20 }),
        seg({ id: "b", kind: "next", at: 60, level: 2, duration_s: 15 }),
        seg({ id: "c", kind: "replay", at: 90, level: 3, replay: { start: 70, end: 80, rate: 0.5 } }),
      ],
    };
  }
  it("accepts the spec's shape and fills defaults", () => {
    const r = HelpTrackSchema.safeParse({ segments: [{ id: "s", kind: "catch", at: 3, level: 2, duration_s: 5 }] });
    expect(r.success).toBe(true);
    expect(r.data!.segments[0]).toMatchObject({ title: "", body_html: "", keywords: [], image_key: null, narration_key: null, replay: null });
  });
  it("rejects bad kinds, levels, replay ranges, duplicate ids and non-media keys", () => {
    const bad = (s: object) => HelpTrackSchema.safeParse({ segments: [seg({ id: "x", kind: "next", at: 1, level: 1, ...s })] }).success;
    expect(bad({ kind: "intro" })).toBe(false);
    expect(bad({ level: 4 })).toBe(false);
    expect(bad({ level: 0 })).toBe(false);
    expect(bad({ kind: "replay" })).toBe(false); // needs a range
    expect(bad({ kind: "replay", replay: { start: 5, end: 4, rate: 1 } })).toBe(false);
    expect(bad({ replay: { start: 1, end: 4, rate: 1 } })).toBe(false); // only replay segments replay
    expect(bad({ image_key: "https://evil.example/x.png" })).toBe(false);
    expect(bad({ at: -1 })).toBe(false);
    expect(HelpTrackSchema.safeParse({ segments: [seg({ id: "x", kind: "next", at: 1, level: 1 }), seg({ id: "x", kind: "catch", at: 2, level: 1 })] }).success).toBe(false);
    expect(TranscriptSchema.safeParse({ cues: [{ i: 1, start: 0, end: 1, text: "a" }] }).success).toBe(false);
    expect(TranscriptSchema.safeParse({ cues: [{ i: 0, start: 2, end: 1, text: "a" }] }).success).toBe(false);
  });
  it("sanitises body_html to b, br, ruby and span.nw", () => {
    expect(sanitizeHelpHtml('<b>決算</b><br><ruby>決算<rt>けっさん</rt></ruby><span class="nw x" style="color:red">相場</span>')).toBe(
      '<b>決算</b><br /><ruby>決算<rt>けっさん</rt></ruby><span class="nw">相場</span>',
    );
    expect(sanitizeHelpHtml('<script>alert(1)</script><style>b{}</style><a href="https://x">link</a><img src=x onerror=alert(1)><i onclick="x">i</i>')).toBe("linki");
  });
  it("counts help per level: たくさん 3, 少し 2, なし 0", () => {
    const t = HelpTrackSchema.parse(track) as HelpTrack;
    expect(visibleSegments(t, 0)).toEqual([]);
    expect(visibleSegments(t, 2).map((s) => s.id)).toEqual(["a", "b"]);
    expect(lengthWithHelp(100, t, 2)).toBe(135);
    expect(lengthWithHelp(100, t, 3)).toBe(155); // the replay is 10 s at 0.5×
  });
});

describe("publish_video", () => {
  it("refuses videos over 45 minutes, missing uploads, times past the end and unknown cues", async () => {
    await expect(mcp("publish_video", pkg({ duration_s: 2701 }))).rejects.toThrow(/45 minutes/);
    await expect(mcp("publish_video", pkg({ video_key: `video/${YT}/${ulid()}.mp4` }))).rejects.toThrow(/has not been uploaded/);
    await expect(mcp("publish_video", pkg({ video_key: videoKey.replace(YT, "otherVideo1") }))).rejects.toThrow(/video_key must be/);
    await expect(mcp("publish_video", pkg({ quiz: [{ start: 30, end: 45, question: "q", reference: "r" }] }))).rejects.toThrow(/past the end/);
    await expect(mcp("publish_video", pkg({ cards: [{ cue: 99, word_form: "a", reading: "a", sentence: "a" }] }))).rejects.toThrow(/not a transcript cue/);
    await expect(mcp("publish_video", pkg({ thumbnail_key: mediaKey("jpg") }))).rejects.toThrow(/not been uploaded/);
    expect(await rows("SELECT * FROM videos")).toEqual([]);
  });

  it("publishes: sanitised help, staged cards in video order, known words unticked, quiz", async () => {
    const r = await mcp("publish_video", pkg());
    expect(r).toMatchObject({ youtube_id: YT, replaced: false, cards: { staged: 3, already_known: 2 }, quiz: { items: 2 }, help_segments: 4 });
    expect(r.length_with_help_s).toEqual({ "3": 40 + 10 + 10 + 5 + 10, "2": 40 + 10 + 10 + 10 });
    const d = (await call("GET", `/api/videos/${r.id}`)).json;
    expect(d.help.segments[0].body_html).toBe("これは<b>決算</b>の話。x");
    expect(d.cards.map((c: Json) => [c.wordForm, c.state])).toEqual([
      ["決算", "staged"],
      ["相場", "staged"],
      ["走行距離", "already_known"], // a note with that word + reading exists
      ["引っ越し", "staged"],
      ["ぶっちゃけ", "already_known"], // no cue: last
    ]);
    expect(d.cards[0].sentenceHtml).not.toMatch(/onerror/);
    expect(d.video).toMatchObject({ videoUrl: `/m/${videoKey}`, thumbUrl: `/m/${pic}`, today: true, cardsReady: 3, helpS: { "3": 35, "2": 30 } });
    const feed = (await call("GET", "/api/videos")).json.videos;
    expect(feed).toHaveLength(1);
    expect(feed[0]).toMatchObject({ id: r.id, coverage: 92, speakers: 2, difficulty: "medium", domain: "車・免許" });
    expect((await rows("SELECT tool FROM mcp_log WHERE tool = 'publish_video'")).length).toBeGreaterThan(0);
  });
});

describe("video streaming", () => {
  it("serves the video with Range (206) behind the session, as iOS Safari needs", async () => {
    const url = `/m/${videoKey}`;
    expect((await call("GET", url, { noCookie: true })).status).toBe(401);
    const probe = await call("GET", url, { headers: { range: "bytes=0-1" } });
    expect(probe.status).toBe(206);
    expect(probe.headers.get("content-range")).toBe("bytes 0-1/1000");
    expect(probe.headers.get("content-length")).toBe("2");
    expect(probe.headers.get("accept-ranges")).toBe("bytes");
    expect(probe.headers.get("content-type")).toBe("video/mp4");
    expect([...new Uint8Array(await probe.res.arrayBuffer())]).toEqual([0, 1]);
    const mid = await call("GET", url, { headers: { range: "bytes=500-" } });
    expect(mid.status).toBe(206);
    expect(mid.headers.get("content-range")).toBe("bytes 500-999/1000");
    expect((await mid.res.arrayBuffer()).byteLength).toBe(500);
    const tail = await call("GET", url, { headers: { range: "bytes=-10" } });
    expect(tail.headers.get("content-range")).toBe("bytes 990-999/1000");
    expect((await call("GET", url, { headers: { range: "bytes=5000-" } })).status).toBe(416);
    const full = await call("GET", url);
    expect(full.status).toBe(200);
    expect(full.headers.get("content-length")).toBe("1000");
  });
});

describe("save", () => {
  it("adds the ticked cards once, at the front of the new queue in video order; a double tap adds nothing more", async () => {
    const v = (await call("GET", `/api/videos/${YT}`)).json;
    const byWord = Object.fromEntries(v.cards.map((c: Json) => [c.wordForm, c.id]));
    const cardBefore = (await rows("SELECT * FROM cards WHERE id = 'c_k'"))[0];
    // Ticked: 決算, 引っ越し, 走行距離 (already known: replaces n_k's content); unticked: 相場 (→ skipped), ぶっちゃけ (stays known).
    const ids = [byWord["引っ越し"], byWord["決算"], byWord["走行距離"]];
    const [a, b] = await Promise.all([call("POST", `/api/videos/${v.video.id}/save`, { body: { card_ids: ids } }), call("POST", `/api/videos/${v.video.id}/save`, { body: { card_ids: ids } })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const added = [...a.json.added, ...b.json.added];
    expect(added).toHaveLength(2);
    expect(added.map((x: Json) => x.videoCardId).sort()).toEqual([byWord["引っ越し"], byWord["決算"]].sort());
    expect([...a.json.updated, ...b.json.updated]).toEqual([{ videoCardId: byWord["走行距離"], noteId: "n_k", cardId: "c_k" }]);
    expect([...a.json.alreadyAdded, ...b.json.alreadyAdded]).toHaveLength(3);
    const again = await call("POST", `/api/videos/${v.video.id}/save`, { body: { card_ids: ids } });
    expect(again.json.added).toEqual([]);
    expect(again.json.updated).toEqual([]);
    expect(again.json.alreadyAdded.sort()).toEqual([...ids].sort());

    const newCards = await rows(
      `SELECT n.word_form AS w, c.new_position AS p, c.deck_id AS deck, n.tags_json AS tags, n.sentence AS s, n.picture_key AS pic FROM cards c JOIN notes n ON n.id = c.note_id WHERE c.queue = 'new' ORDER BY c.new_position`,
    );
    // Video order, before the old queue (5, 6); 走行距離 made no new card.
    expect(newCards.map((r: Json) => [r.w, r.p])).toEqual([
      ["決算", 3],
      ["引っ越し", 4],
      ["机", 5],
      ["椅子", 6],
    ]);
    expect(newCards.every((r: Json) => r.deck === "d_main")).toBe(true);
    expect(newCards[0].tags).toBe('["video::abc"]');
    expect(newCards[1].pic).toBe(pic);
    expect((await rows("SELECT COUNT(*) AS n FROM notes WHERE word_form = '決算'"))[0].n).toBe(1);

    // 走行距離: still one note, its content replaced once (version 3 → 4) and the old sentence archived, newest first.
    expect((await rows("SELECT COUNT(*) AS n FROM notes WHERE word_form = '走行距離'"))[0].n).toBe(1);
    const n = (await rows("SELECT * FROM notes WHERE id = 'n_k'"))[0];
    expect(n).toMatchObject({
      sentence: "<b>走行距離</b>が短い車は高い",
      explanation: "<b>走行距離</b>は車が走った長さだよ",
      english: "<p><b>走行距離</b> means mileage</p>",
      sentence_audio_key: audio,
      picture_key: pic,
      explanation_audio_key: null,
      source_url: "https://youtu.be/abcDEF12345?t=20",
      ai_instructions: "",
      version: 4,
    });
    expect(n.previous_versions).toMatch(/^<div class="sm-prev" data-archived="\d{4}-\d{2}-\d{2}">古い走行距離の文 二行目<\/div><div class="sm-prev" data-archived="2026-01-01">もっと古い文<\/div>$/);
    expect(JSON.parse(n.tags_json)).toEqual(["mine::old", "video::abc", "watch"]);
    // Scheduling untouched.
    expect((await rows("SELECT * FROM cards WHERE id = 'c_k'"))[0]).toEqual(cardBefore);
    // Media refs: the picture is now on two notes, the new audio on one more, the old audio on none.
    expect((await rows("SELECT key, ref_count FROM media WHERE key = ?", pic))[0].ref_count).toBe(2);
    expect((await rows("SELECT ref_count FROM media WHERE key = 'media/OLDAUDIO.mp3'"))[0].ref_count).toBe(0);
    const states = Object.fromEntries(again.json.cards.map((c: Json) => [c.wordForm, [c.state, c.noteId]]));
    expect(states["走行距離"]).toEqual(["added", "n_k"]);
    expect(Object.fromEntries(Object.entries(states).map(([w, [st]]) => [w, st]))).toEqual({ 決算: "added", 相場: "skipped", 走行距離: "added", 引っ越し: "added", ぶっちゃけ: "already_known" });
    // A later Save can still add a skipped card.
    const late = await call("POST", `/api/videos/${YT}/save`, { body: { card_ids: [byWord["相場"]] } });
    expect(late.json.added).toHaveLength(1);
    expect((await rows("SELECT c.new_position AS p FROM cards c JOIN notes n ON n.id = c.note_id WHERE n.word_form = '相場'"))[0].p).toBe(2);
    expect((await call("POST", `/api/videos/${YT}/save`, { body: { card_ids: ["nope"] } })).status).toBe(400);
  });

  it("a republish keeps added/skipped cards and answers, restages the rest", async () => {
    const r = await mcp("publish_video", pkg({ title: "改題" }));
    expect(r).toMatchObject({ replaced: true, cards: { kept_from_before: 4, left_out_as_already_decided: 4, already_known: 1 } });
    const d = (await call("GET", `/api/videos/${YT}`)).json;
    expect(d.video.title).toBe("改題");
    expect(d.cards).toHaveLength(5);
  });
});

describe("watch activity", () => {
  it("progress, mine requests, quiz answers, rating and fulfilment all reach list_watch_activity", async () => {
    const d = (await call("GET", `/api/videos/${YT}`)).json;
    const vid = d.video.id;
    expect((await call("POST", `/api/videos/${vid}/progress`, { body: { position_s: 12.5, watched_delta_s: 30 } })).status).toBe(200);
    await call("POST", `/api/videos/${vid}/progress`, { body: { position_s: 8, watched_delta_s: 9999 } });
    await call("POST", `/api/videos/${vid}/complete`);
    expect((await call("POST", `/api/videos/${vid}/rate`, { body: { rating: "too_hard" } })).status).toBe(200);
    expect((await call("POST", `/api/videos/${vid}/rate`, { body: { rating: "meh" } })).status).toBe(400);
    // Stars: 1–5 or null; anything else is a 400.
    expect((await call("POST", `/api/videos/${vid}/stars`, { body: { stars: 2 } })).status).toBe(200);
    expect((await call("GET", `/api/videos/${vid}`)).json.video.stars).toBe(2);
    expect((await call("POST", `/api/videos/${vid}/stars`, { body: { stars: null } })).status).toBe(200);
    expect((await call("GET", `/api/videos/${vid}`)).json.video.stars).toBe(null);
    for (const bad of [0, 6, 2.5, "3"]) expect((await call("POST", `/api/videos/${vid}/stars`, { body: { stars: bad } })).status).toBe(400);
    expect((await call("POST", `/api/videos/${vid}/stars`, { body: { stars: 4 }, noCookie: true })).status).toBe(401);
    expect((await call("POST", `/api/videos/${vid}/stars`, { body: { stars: 1 } })).status).toBe(200);
    expect((await call("POST", `/api/videos/${vid}/progress`, { body: { position_s: 1 }, noCookie: true })).status).toBe(401);

    // Mine: a line without a card; twice is one request; a line with a card is refused.
    const m1 = await call("POST", `/api/videos/${vid}/mine`, { body: { cue: 2 } });
    const m2 = await call("POST", `/api/videos/${vid}/mine`, { body: { cue: 2 } });
    expect(m1.json.request.id).toBe(m2.json.request.id);
    expect((await call("POST", `/api/videos/${vid}/mine`, { body: { cue: 1 } })).status).toBe(409);
    expect((await call("POST", `/api/videos/${vid}/mine`, { body: { cue: 50 } })).status).toBe(400);

    // Quiz: typed answer + self-rating, idempotent by client id.
    const item = d.quiz[0];
    const answerId = ulid();
    const body = { id: answerId, text: "毎年聞かれるから", self_rating: "partly" };
    expect((await call("POST", `/api/videos/${vid}/quiz/${item.id}/answer`, { body })).status).toBe(200);
    expect((await call("POST", `/api/videos/${vid}/quiz/${item.id}/answer`, { body })).status).toBe(200);
    expect((await rows("SELECT COUNT(*) AS n FROM quiz_answers"))[0].n).toBe(1);
    expect((await call("POST", `/api/videos/${vid}/quiz/${item.id}/answer`, { body: { ...body, self_rating: "great" } })).status).toBe(400);

    const act = await mcp("list_watch_activity", { since: "2020-01-01" });
    expect(act.videos[0]).toMatchObject({ youtube_id: YT, position_s: 8, max_position_s: 40, watched_s: 150, rating: "too_hard", stars: 1, cards: { added: 4, skipped: 0, already_known: 1 } });
    expect(act.videos[0].completed_at).toBeTruthy();
    expect(act.card_decisions.map((c: Json) => c.word_form).sort()).toEqual(["引っ越し", "決算", "相場", "走行距離"].sort());
    expect(act.quiz_answers).toEqual([
      expect.objectContaining({ answer_id: answerId, question: "なぜ笑った?", reference: "業者あるあるだから", key_points: ["毎年同じ質問"], answer_text: "毎年聞かれるから", self_rating: "partly", feedback_text: null }),
    ]);
    expect(act.mine_requests).toEqual([
      expect.objectContaining({ request_id: m1.json.request.id, cue: 2, text: "行2の文です。", start: 10, end: 14, context: { before: "行1の文です。", after: "行3の文です。" }, status: "pending" }),
    ]);
    // A later `since` leaves out what happened before it, but a pending mine request always shows.
    const later = await mcp("list_watch_activity", { since: new Date(Date.now() + 60_000).toISOString() });
    expect(later.videos).toEqual([]);
    expect(later.quiz_answers).toEqual([]);
    expect(later.mine_requests).toHaveLength(1);

    // The routine answers: feedback, and the mined card goes straight to the front of the queue.
    await mcp("set_quiz_feedback", { answer_id: answerId, text: "ほぼ正解。業者あるある。" });
    const f = await mcp("fulfil_mine_request", { request_id: m1.json.request.id, word_form: "狙い目", reading: "ねらいめ", sentence: "<b>狙い目</b>です" });
    expect(f).toMatchObject({ already_fulfilled: false, deck_id: "d_main", new_position: 1 });
    const again = await mcp("fulfil_mine_request", { request_id: m1.json.request.id, word_form: "狙い目", reading: "ねらいめ", sentence: "<b>狙い目</b>です" });
    expect(again).toMatchObject({ already_fulfilled: true, video_card_id: f.video_card_id, note_id: f.note_id });
    expect((await rows("SELECT COUNT(*) AS n FROM notes WHERE word_form = '狙い目'"))[0].n).toBe(1);
    const after = (await call("GET", `/api/videos/${vid}`)).json;
    expect(after.quiz[0].answer).toMatchObject({ id: answerId, feedbackText: "ほぼ正解。業者あるある。" });
    expect(after.cards.find((c: Json) => c.cue === 2)).toMatchObject({ wordForm: "狙い目", state: "added", noteId: f.note_id });
    expect(after.mine[0].status).toBe("fulfilled");
    const fulfilled = await mcp("list_watch_activity", { since: "2020-01-01" });
    expect(fulfilled.mine_requests[0]).toMatchObject({ status: "fulfilled", video_card_id: f.video_card_id });
  });

  it("list_videos, get_video, archive_video", async () => {
    const list = await mcp("list_videos", {});
    expect(list.results[0]).toMatchObject({ youtube_id: YT, cards_added: 5, rating: "too_hard", stars: 1 });
    const g = await mcp("get_video", { id: YT });
    expect(g.stars).toBe(1);
    expect(g.transcript).toEqual({ cue_count: 8, lines_done: 0 });
    expect(g.quiz[0].latest_answer.feedback_text).toBe("ほぼ正解。業者あるある。");
    expect((await mcp("get_video", { id: YT, include_transcript: true })).transcript.cues).toHaveLength(8);
    // YT is watched, so Home leaves it out already: History shows archiving.
    const histIds = async () => ((await call("GET", "/api/videos/history")).json.videos as Json[]).map((x) => x.youtubeId);
    expect(await histIds()).toContain(YT);
    await mcp("archive_video", { id: YT });
    expect(await histIds()).not.toContain(YT);
    expect((await mcp("list_videos", { status: "archived" })).count).toBe(1);
    await mcp("archive_video", { id: YT, archived: false });
    expect(await histIds()).toContain(YT);
  });

  it("History lists the completed video; Saved cards groups its added cards (not deleted notes) in video order", async () => {
    const hist = (await call("GET", "/api/videos/history")).json.videos;
    expect(hist.map((v: Json) => v.youtubeId)).toEqual([YT]);
    expect(hist[0].completedAt).not.toBeNull();
    const added = await rows("SELECT vc.word_form AS w, vc.note_id AS n FROM video_cards vc JOIN notes n ON n.id = vc.note_id WHERE vc.state = 'added' AND n.deleted_at IS NULL ORDER BY vc.position");
    const saved = (await call("GET", "/api/videos/saved")).json.groups;
    expect(saved).toHaveLength(1);
    expect(saved[0].video).toMatchObject({ title: expect.any(String), expired: false });
    expect(saved[0].cards.map((c: Json) => [c.wordForm, c.noteId])).toEqual(added.map((r: Json) => [r.w, r.n]));
    // A deleted note drops out; an archived video drops out of History.
    await mcp("delete_note", { id: added[0].n });
    expect((await call("GET", "/api/videos/saved")).json.groups[0].cards).toHaveLength(added.length - 1);
    await mcp("archive_video", { id: YT });
    expect((await call("GET", "/api/videos/history")).json.videos).toEqual([]);
    await mcp("archive_video", { id: YT, archived: false });
    expect((await call("GET", "/api/videos/saved", { noCookie: true })).status).toBe(401);
  });

  it("pages History and Saved cards with a cursor, each Saved group whole, nothing lost between pages", async () => {
    // A second completed video (a copy of YT, completed earlier) with copies of YT's added cards, saved earlier.
    const [v] = await rows("SELECT id, completed_at AS c FROM videos WHERE youtube_id = ?", YT);
    const copy = ulid();
    const cols = (await rows("SELECT name FROM pragma_table_info('videos')")).map((r: Json) => r.name).filter((n: string) => !["id", "youtube_id", "completed_at"].includes(n));
    await proxy.env.DB.prepare(`INSERT INTO videos (id, youtube_id, completed_at, ${cols.join(", ")}) SELECT ?, 'copyYT00001', ?, ${cols.join(", ")} FROM videos WHERE id = ?`).bind(copy, v.c - 60_000, v.id).run();
    const cards = await rows("SELECT * FROM video_cards vc JOIN notes n ON n.id = vc.note_id WHERE vc.video_id = ? AND vc.state = 'added' AND n.deleted_at IS NULL", v.id);
    for (const c of cards)
      await proxy.env.DB.prepare("INSERT INTO video_cards (id, video_id, position, cue, word_form, payload_json, state, source, note_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'added', 'publish', ?, ?, ?)")
        .bind(ulid(), copy, c.position, c.cue, c.word_form, c.payload_json, c.note_id, c.created_at, 1000 + c.position)
        .run();

    const h1 = (await call("GET", "/api/videos/history?limit=1")).json;
    expect(h1.videos.map((x: Json) => x.id)).toEqual([v.id]);
    expect(h1.next).toEqual(expect.any(String));
    const h2 = (await call("GET", `/api/videos/history?limit=1&cursor=${encodeURIComponent(h1.next)}`)).json;
    expect(h2.videos.map((x: Json) => x.id)).toEqual([copy]);
    expect(h2.next).toBeNull();
    expect((await call("GET", "/api/videos/history")).json).toMatchObject({ next: null });

    const s1 = (await call("GET", "/api/videos/saved?limit=1")).json;
    expect(s1.groups.map((g: Json) => [g.video.id, g.cards.length])).toEqual([[v.id, cards.length]]);
    const s2 = (await call("GET", `/api/videos/saved?limit=1&cursor=${encodeURIComponent(s1.next)}`)).json;
    expect(s2.groups.map((g: Json) => [g.video.id, g.cards.length])).toEqual([[copy, cards.length]]);
    expect(s2.groups[0].cards.map((c: Json) => c.position)).toEqual([...cards.map((c: Json) => c.position)].sort((a, b) => a - b));
    expect(s2.next).toBeNull();
    expect((await call("GET", "/api/videos/saved?cursor=nope")).status).toBe(400);

    await proxy.env.DB.prepare("DELETE FROM video_cards WHERE video_id = ?").bind(copy).run();
    await proxy.env.DB.prepare("DELETE FROM videos WHERE id = ?").bind(copy).run();
  });

  it("Home's filters and chip facets see every video, not only the newest page; watched videos leave Home", async () => {
    // 31 newer unwatched copies of YT, 2 newer watched ones (one in a domain of its own), then one older unwatched one
    // in a domain of its own.
    const [v] = await rows("SELECT id, created_at AS t FROM videos WHERE youtube_id = ?", YT);
    const cols = (await rows("SELECT name FROM pragma_table_info('videos')"))
      .map((r: Json) => r.name)
      .filter((n: string) => !["id", "youtube_id", "completed_at", "created_at", "domain"].includes(n));
    const copy = async (yt: string, created: number, completed: number | null, domain: string) => {
      const id = ulid();
      await proxy.env.DB.prepare(`INSERT INTO videos (id, youtube_id, created_at, completed_at, domain, ${cols.join(", ")}) SELECT ?, ?, ?, ?, ?, ${cols.join(", ")} FROM videos WHERE id = ?`)
        .bind(id, yt, created, completed, domain, v.id)
        .run();
      return id;
    };
    const old = await copy("filterOld01", 1_000, null, "レア");
    const fresh: string[] = [];
    for (let i = 0; i < 31; i++) fresh.push(await copy(`filterNew${String(i).padStart(2, "0")}`, Date.now() + 1_000 + i, null, "車・お金"));
    const watched = [await copy("filterSeen01", Date.now() + 5_000, Date.now(), "車・お金"), await copy("filterSeen02", Date.now() + 5_001, Date.now(), "見たやつ")];
    try {
      const feed = async (q: string) => (await call("GET", `/api/videos${q}`)).json;
      const first = await feed("");
      expect(first.videos).toHaveLength(30);
      expect(first.videos.map((x: Json) => x.id)).not.toContain(old);
      expect(first.next).toEqual(expect.any(String));
      // The facets count every unwatched video: the old one's domain is a chip, today's count includes all 31 copies,
      // and a domain only watched videos have is no chip.
      expect(first.facets.domains).toContain("レア");
      expect(first.facets.domains).not.toContain("見たやつ");
      expect(first.facets.domains[0]).toBe("車・お金");
      expect(first.facets.today).toBeGreaterThanOrEqual(31);
      // The domain chip finds the old video; Today leaves it out. "unwatched" is still accepted (older clients).
      const unwatched = await feed("?filter=unwatched&limit=200");
      expect(unwatched.videos.map((x: Json) => x.id)).toContain(old);
      expect(unwatched.videos.every((x: Json) => x.completedAt === null)).toBe(true);
      expect((await feed(`?filter=${encodeURIComponent("domain:レア")}`)).videos.map((x: Json) => x.id)).toEqual([old]);
      expect((await feed(`?filter=${encodeURIComponent("domain:見たやつ")}`)).videos).toEqual([]);
      expect((await feed("?filter=today&limit=200")).videos.map((x: Json) => x.id)).not.toContain(old);
      expect((await feed("?kind=summary")).videos.map((x: Json) => x.id)).not.toContain(old);
      // Paging the whole feed reaches the old video too, with nothing repeated and no watched video anywhere.
      const seen: string[] = [...first.videos.map((x: Json) => x.id)];
      for (let next = first.next; next; ) {
        const page = await feed(`?cursor=${encodeURIComponent(next)}`);
        expect(page.videos.every((x: Json) => x.completedAt === null)).toBe(true);
        seen.push(...page.videos.map((x: Json) => x.id));
        next = page.next;
      }
      expect(seen).toContain(old);
      expect(seen).toEqual(expect.arrayContaining(fresh));
      for (const id of watched) expect(seen).not.toContain(id);
      expect(new Set(seen).size).toBe(seen.length);
      // Watched ones are in History.
      const hist = (await call("GET", "/api/videos/history?limit=100")).json.videos.map((x: Json) => x.id);
      expect(hist).toEqual(expect.arrayContaining(watched));
      expect((await call("GET", "/api/videos?filter=nope")).status).toBe(400);
    } finally {
      for (const id of [old, ...fresh, ...watched]) await proxy.env.DB.prepare("DELETE FROM videos WHERE id = ?").bind(id).run();
    }
  });
});

describe("Watch hearts", () => {
  let vid = "";
  const text = ["甲乙甲", "新しくなる。", "未習語です。", "既習語です。", "曖昧語です。", "重複語です。", "空語です。", "競合語です。", "生物です。", "別語です。", "消失語です。", "再試行語です。"];
  const mine = (cue: number, word?: string) => call("POST", `/api/videos/${vid}/mine`, { body: { cue, ...(word ? { word } : {}) } });
  const note = async (id: string, word: string, reading: string, type: "new" | "review" = "new", deck = "d_main", queue: string = type) => {
    await proxy.env.DB.batch([
      proxy.env.DB.prepare("INSERT INTO notes (id, word_form, reading, sentence, explanation, tags_json, created_at, updated_at) VALUES (?, ?, ?, ?, 'original', '[\"keep\"]', 1, 1)").bind(id, word, reading, `Original ${word}`),
      proxy.env.DB.prepare("INSERT INTO cards (id, note_id, deck_id, type, queue, new_position, buried_until_day, updated_at) VALUES (?, ?, ?, ?, ?, 9, 100, 1)").bind(`c_${id}`, id, deck, type, queue),
    ]);
  };
  beforeAll(async () => {
    const yt = ulid().slice(-11);
    const key = `video/${yt}/${ulid()}.mp4`;
    await put(key, "video/mp4", BYTES);
    const published = await mcp("publish_video", pkg({ youtube_id: yt, video_key: key, duration_s: 60, cards: [], quiz: [], transcript: { cues: text.map((t, i) => ({ i, start: i * 5, end: i * 5 + 4, text: t, speaker: null })) } }));
    vid = published.id;
    await mcp("put_video_lines", { video_id: vid, lines: [{ index: 1, en: "It becomes new.", tokens: [{ surface: "新しく", base: "新しい", new: true }, { surface: "なる" }, { surface: "。" }] }, { index: 8, en: "Life.", tokens: [{ surface: "生物", reading: "せいぶつ" }, { surface: "です" }, { surface: "。" }] }] });
  });
  afterAll(async () => {
    await proxy.env.DB.batch([
      proxy.env.DB.prepare("DELETE FROM mine_requests WHERE video_id = ?").bind(vid),
      proxy.env.DB.prepare("DELETE FROM video_lines WHERE video_id = ?").bind(vid),
      proxy.env.DB.prepare("DELETE FROM video_cards WHERE video_id = ?").bind(vid),
      proxy.env.DB.prepare("DELETE FROM videos WHERE id = ?").bind(vid),
      proxy.env.DB.prepare("DELETE FROM cards WHERE note_id LIKE 'heart_%'"),
      proxy.env.DB.prepare("DELETE FROM notes WHERE id LIKE 'heart_%'"),
    ]);
  });

  it("replaces a pending word and removes it idempotently", async () => {
    const first = await requestMine(db(), vid, 0, 1_000, "甲");
    const second = await requestMine(db(), vid, 0, 2_000, "乙");
    expect(second).toMatchObject({ word: "乙", status: "pending", createdAt: 2_000 });
    expect(second.id).not.toBe(first.id);
    await expect(mcp("fulfil_mine_request", { request_id: first.id, word_form: "甲", reading: "こう", sentence: "甲" })).rejects.toThrow(/No mine request/);
    expect((await call("DELETE", `/api/videos/${vid}/mine/0`)).json).toEqual({ removed: true });
    expect((await call("DELETE", `/api/videos/${vid}/mine/0`)).json).toEqual({ removed: false });
    expect((await mine(0, "甲")).json.request.word).toBe("甲");
  });

  it("moves only the winner when two words claim one line at the same instant", async () => {
    await call("DELETE", `/api/videos/${vid}/mine/0`);
    const old = (await mine(0, "甲")).json.request;
    const last = (await mine(0, "乙")).json.request;
    expect(last.id).not.toBe(old.id);
    await note("heart_a", "甲", "こう");
    await note("heart_b", "乙", "おつ");
    await expect(mcp("fulfil_mine_request", { request_id: old.id, word_form: "甲", reading: "こう", sentence: "甲" })).rejects.toThrow(/No mine request/);
    expect(await mcp("fulfil_mine_request", { request_id: last.id, word_form: "乙", reading: "おつ", sentence: "乙" })).toMatchObject({ had_card: true, moved: true });
    expect((await rows("SELECT status, word FROM mine_requests WHERE id = ?", last.id))[0]).toMatchObject({ status: "have", word: "乙" });
    expect((await rows("SELECT version FROM cards WHERE id = 'c_heart_a'"))[0].version).toBe(1);
    expect((await rows("SELECT version FROM cards WHERE id = 'c_heart_b'"))[0].version).toBe(2);
  });

  it("picks the first new token for a wordless request", async () => {
    expect((await mine(1)).json.request).toMatchObject({ word: "新しい", status: "pending" });
    expect((await mine(6)).json.request.word).toBe(null);
    // A word they picked stays when the line is asked for again without one.
    expect((await mine(1, "別の語")).json.request.word).toBe("別の語");
    expect((await mine(1)).json.request.word).toBe("別の語");
  });

  it("moves one unstudied card once and leaves its note intact", async () => {
    await note("heart_new", "未習語", "みしゅうご", "new", "d_def", "buried");
    await proxy.env.DB.prepare("INSERT INTO cards (id, note_id, deck_id, type, queue, new_position, updated_at) VALUES ('c_heart_new_early', 'heart_new', 'd_def', 'new', 'new', 2, 1)").run();
    const before = (await rows("SELECT * FROM notes WHERE id = 'heart_new'"))[0];
    const [a, b] = await Promise.all([mine(2, "未習語"), mine(2, "未習語")]);
    expect([a.json.request.status, b.json.request.status]).toEqual(["have", "have"]);
    expect([a.json.request.moved, b.json.request.moved].filter(Boolean)).toHaveLength(1);
    expect((await rows("SELECT * FROM notes WHERE id = 'heart_new'"))[0]).toEqual(before);
    expect((await rows("SELECT deck_id, queue, buried_until_day, version FROM cards WHERE id = 'c_heart_new_early'"))[0]).toMatchObject({ deck_id: "d_main", queue: "new", buried_until_day: null, version: 2 });
    expect((await rows("SELECT deck_id, queue, version FROM cards WHERE id = 'c_heart_new'"))[0]).toMatchObject({ deck_id: "d_def", queue: "buried", version: 1 });
    expect((await mine(2, "別語")).json.request).toMatchObject({ status: "have", word: "未習語" });
    expect((await call("DELETE", `/api/videos/${vid}/mine/2`)).json.removed).toBe(false);
  });

  it("closes a studied word without moving it", async () => {
    await note("heart_studied", "既習語", "きしゅうご", "review");
    expect((await mine(3, "既習語")).json.request).toMatchObject({ status: "have", moved: false });
    expect((await rows("SELECT type, queue, version FROM cards WHERE id = 'c_heart_studied'"))[0]).toMatchObject({ type: "review", queue: "review", version: 1 });
  });

  it("keeps ambiguous words pending for the routine", async () => {
    await note("heart_amb1", "曖昧語", "あいまいご");
    await note("heart_amb2", "曖昧語", "あいまいご");
    expect((await mine(4, "曖昧語")).json.request.status).toBe("pending");
    const request = (await mine(4, "曖昧語")).json.request;
    expect(await mcp("fulfil_mine_request", { request_id: request.id, word_form: "曖昧語", reading: "あいまいご", sentence: "曖昧語" })).toMatchObject({ pending: true, ambiguous: true, note_ids: ["heart_amb1", "heart_amb2"] });
  });

  it("fulfilling a duplicate closes as have and preserves note content", async () => {
    await note("heart_dup", "重複語", "ちょうふくご");
    const before = (await rows("SELECT * FROM notes WHERE id = 'heart_dup'"))[0];
    const request = (await mine(5)).json.request;
    const out = await mcp("fulfil_mine_request", { request_id: request.id, word_form: "重複語", reading: "ちょうふくご", sentence: "Replacement" });
    expect(out).toMatchObject({ request_id: request.id, already_fulfilled: false, had_card: true, moved: true, note_id: "heart_dup", card_id: "c_heart_dup" });
    expect(await mcp("fulfil_mine_request", { request_id: request.id, word_form: "重複語", reading: "ちょうふくご", sentence: "Replacement" })).toMatchObject({ had_card: true, already_fulfilled: true, note_id: null, card_id: null });
    expect((await rows("SELECT * FROM notes WHERE id = 'heart_dup'"))[0]).toEqual(before);
    expect((await rows("SELECT status, word, video_card_id FROM mine_requests WHERE id = ?", request.id))[0]).toMatchObject({ status: "have", word: "重複語", video_card_id: null });
    expect(((await call("GET", `/api/videos/${vid}`)).json.mine as Json[]).find((m) => m.id === request.id).status).toBe("have");
    expect(((await mcp("list_watch_activity", { since: "2020-01-01" })).mine_requests as Json[]).find((m) => m.request_id === request.id).status).toBe("have");
    expect(((await mcp("list_watch_activity", { since: new Date(Date.now() + 60_000).toISOString() })).mine_requests as Json[]).some((m) => m.request_id === request.id)).toBe(false);
  });

  it("stores the made card's word on a wordless request", async () => {
    const request = (await mine(6)).json.request;
    const out = await mcp("fulfil_mine_request", { request_id: request.id, word_form: "空語", reading: "くうご", sentence: "<b>空語</b>" });
    expect(out.already_fulfilled).toBe(false);
    expect((await rows("SELECT status, word FROM mine_requests WHERE id = ?", request.id))[0]).toMatchObject({ status: "fulfilled", word: "空語" });
  });

  it("leaves a request pending when the card changes before its claim", async () => {
    await note("heart_race", "競合語", "きょうごうご");
    const real = db();
    const raced = new Proxy(real, {
      get(target, prop) {
        if (prop === "batch") return async (stmts: Parameters<typeof real.batch>[0]) => {
          await proxy.env.DB.prepare("UPDATE cards SET version = version + 1 WHERE id = 'c_heart_race'").run();
          return target.batch(stmts);
        };
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as typeof real;
    expect(await requestMine(raced, vid, 7, Date.now(), "競合語")).toMatchObject({ status: "pending", word: "競合語" });
    expect((await rows("SELECT version, queue FROM cards WHERE id = 'c_heart_race'"))[0]).toMatchObject({ version: 2, queue: "new" });
    expect((await mine(7, "競合語")).json.request).toMatchObject({ status: "have", moved: true });
  });

  it("leaves a different reading pending", async () => {
    await note("heart_reading", "生物", "なまもの");
    const request = (await mine(8, "生物")).json.request;
    expect(request).toMatchObject({ status: "pending", word: "生物" });
    expect((await rows("SELECT version FROM cards WHERE id = 'c_heart_reading'"))[0].version).toBe(1);
    const real = db();
    const raced = new Proxy(real, {
      get(target, prop) {
        if (prop === "batch") return async (stmts: Parameters<typeof real.batch>[0]) => {
          await proxy.env.DB.prepare("UPDATE cards SET version = version + 1 WHERE id = 'c_heart_reading'").run();
          return target.batch(stmts);
        };
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as typeof real;
    expect(await fulfilMineRequest(raced, request.id, { word_form: "生物", reading: "なまもの", sentence: "生物" })).toMatchObject({ pending: true, message: expect.stringContaining("Nothing was written") });
  });

  it("keeps a picked word when a different duplicate closes it", async () => {
    await note("heart_other", "別語", "べつご");
    const request = (await mine(9, "選んだ語")).json.request;
    expect(await mcp("fulfil_mine_request", { request_id: request.id, word_form: "別語", reading: "べつご", sentence: "別語" })).toMatchObject({ had_card: true, moved: true });
    expect((await rows("SELECT word FROM mine_requests WHERE id = ?", request.id))[0].word).toBe("選んだ語");
  });

  it("reports a request deleted after fulfil reads it", async () => {
    const request = (await mine(10, "消失語")).json.request;
    const real = db();
    const raced = new Proxy(real, {
      get(target, prop) {
        if (prop === "batch") return async (stmts: Parameters<typeof real.batch>[0]) => {
          await proxy.env.DB.prepare("DELETE FROM mine_requests WHERE id = ?").bind(request.id).run();
          return target.batch(stmts);
        };
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as typeof real;
    await expect(fulfilMineRequest(raced, request.id, { word_form: "消失語", reading: "しょうしつご", sentence: "消失語" })).rejects.toThrow(/No mine request/);
  });

  it("retries when a request disappears after its insert", async () => {
    const real = db();
    let first = true;
    const raced = new Proxy(real, {
      get(target, prop) {
        if (prop === "query") return { ...target.query, mineRequests: { ...target.query.mineRequests, findFirst: async (...args: Parameters<typeof real.query.mineRequests.findFirst>) => {
          if (first) {
            first = false;
            await proxy.env.DB.prepare("DELETE FROM mine_requests WHERE video_id = ? AND cue = 11").bind(vid).run();
          }
          return real.query.mineRequests.findFirst(...args);
        } } };
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as typeof real;
    expect(await requestMine(raced, vid, 11, Date.now(), "再試行語")).toMatchObject({ status: "pending", word: "再試行語" });
  });
});

describe("uploads", () => {
  // A developer's .dev.vars may turn local uploads on; these tests start from production behaviour.
  let saved: string | undefined;
  beforeAll(() => {
    const env = proxy.env as unknown as Record<string, string | undefined>;
    saved = env.LOCAL_UPLOADS;
    delete env.LOCAL_UPLOADS;
  });
  afterAll(() => {
    if (saved !== undefined) (proxy.env as unknown as Record<string, string | undefined>).LOCAL_UPLOADS = saved;
  });
  it("issues video/<youtube_id>/ keys for video/mp4 and needs the youtube_id", async () => {
    const r = await mcp("create_upload_urls", { files: [{ content_type: "video/mp4", youtube_id: YT }, { content_type: "audio/mpeg" }] });
    expect(r.uploads[0].key).toMatch(new RegExp(`^video/${YT}/[0-9A-Z]{26}\\.mp4$`));
    expect(r.uploads[0].upload_url).toMatch(/r2\.cloudflarestorage\.com/);
    expect(r.uploads[1].key).toMatch(/^media\//);
    await expect(mcp("create_upload_urls", { files: [{ content_type: "video/mp4" }] })).rejects.toThrow(/youtube_id/);
    // A video key is never a note's media.
    await expect(mcp("create_note", { word_form: "x", reading: "x", sentence: "x", picture_key: videoKey })).rejects.toThrow();
  });

  it("local dev (LOCAL_UPLOADS): upload URLs go to the Worker's signed PUT route, which is off otherwise", async () => {
    expect((await call("PUT", `/api/local-upload/media/${ulid()}.mp3?exp=1&sig=x`, { body: new Uint8Array([1]), headers: { "content-type": "audio/mpeg" } })).status).toBe(404);
    const env = proxy.env as unknown as Record<string, string>;
    env.LOCAL_UPLOADS = ORIGIN;
    try {
      const server = buildMcpServer(db);
      const c2 = new Client({ name: "t2", version: "0" });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(a), c2.connect(b)]);
      const r = await c2.callTool({ name: "create_upload_urls", arguments: { files: [{ content_type: "audio/mpeg" }] } });
      const up = JSON.parse((r.content as { text: string }[])[0].text).uploads[0];
      await c2.close();
      expect(up.upload_url.startsWith(`${ORIGIN}/api/local-upload/${up.key}?`)).toBe(true);
      const p = up.upload_url.slice(ORIGIN.length);
      // Signed over the content type: another type is refused; a tampered key too.
      expect((await call("PUT", p, { body: new Uint8Array([1, 2, 3]), headers: { "content-type": "image/png", "content-length": "3" }, noCookie: true })).status).toBe(403);
      expect((await call("PUT", p.replace(up.key, `media/${ulid()}.mp3`), { body: new Uint8Array([1, 2, 3]), headers: { "content-type": "audio/mpeg", "content-length": "3" }, noCookie: true })).status).toBe(403);
      expect((await call("PUT", p, { body: new Uint8Array([1, 2, 3]), headers: { "content-type": "audio/mpeg", "content-length": "3" }, noCookie: true })).status).toBe(200);
      const obj = await proxy.env.MEDIA.get(up.key);
      expect(obj?.httpMetadata?.contentType).toBe("audio/mpeg");
      expect([...new Uint8Array(await obj!.arrayBuffer())]).toEqual([1, 2, 3]);
    } finally {
      delete env.LOCAL_UPLOADS;
    }
  });
});

describe("republish order and retention", () => {
  const upload = async (yt: string, at = Date.now()) => {
    const key = `video/${yt}/${ulid(at)}.mp4`;
    await put(key, "video/mp4", BYTES);
    return key;
  };
  const other = (yt: string, key: string, cards: object[]) => pkg({ youtube_id: yt, video_key: key, quiz: [], cards });

  it("a republish numbers kept and new cards together in video order, so Save queues them by cue", async () => {
    const yt = "orderTest01";
    const key = await upload(yt);
    const late = { cue: 6, word_form: "後半語", reading: "こうはんご", sentence: "<b>後半語</b>" };
    const early = { cue: 2, word_form: "前半語", reading: "ぜんはんご", sentence: "<b>前半語</b>" };
    const first = await mcp("publish_video", other(yt, key, [late]));
    // Save with nothing ticked: the 30 s card is skipped (and kept by a republish).
    expect((await call("POST", `/api/videos/${first.id}/save`, { body: { card_ids: [] } })).status).toBe(200);
    await mcp("publish_video", other(yt, key, [late, early]));
    const d = (await call("GET", `/api/videos/${first.id}`)).json;
    expect(d.cards.map((c: Json) => [c.wordForm, c.state, c.position])).toEqual([
      ["前半語", "staged", 0],
      ["後半語", "skipped", 1],
    ]);
    // Selecting both now queues the 10 s card first.
    const saved = await call("POST", `/api/videos/${first.id}/save`, { body: { card_ids: d.cards.map((c: Json) => c.id) } });
    const pos = Object.fromEntries(saved.json.cards.map((c: Json) => [c.wordForm, c.noteId]));
    const q = await rows(`SELECT n.word_form AS w, c.new_position AS p FROM cards c JOIN notes n ON n.id = c.note_id WHERE n.id IN (?, ?)`, pos["前半語"], pos["後半語"]);
    const p = Object.fromEntries(q.map((r: Json) => [r.w, r.p]));
    expect(p["前半語"]).toBeLessThan(p["後半語"]);
  });

  it("hides a video from the feed once its mp4 is past the retention window, and list_videos marks it expired", async () => {
    const { VIDEO_RETENTION_DAYS } = await import("@/lib/contract");
    const yt = "expiryTest1";
    const old = await upload(yt, Date.now() - (VIDEO_RETENTION_DAYS - 1) * 86_400_000 - 60_000);
    const r = await mcp("publish_video", other(yt, old, []));
    const feed = (await call("GET", "/api/videos")).json.videos;
    expect(feed.some((v: Json) => v.id === r.id)).toBe(false);
    expect(feed.some((v: Json) => v.youtubeId === "orderTest01")).toBe(true); // a fresh one stays
    const listed = (await mcp("list_videos", {})).results.find((v: Json) => v.id === r.id);
    expect(listed).toMatchObject({ expired: true });
    expect(Date.parse(listed.expires_at)).toBeLessThan(Date.now());
    expect((await call("GET", `/api/videos/${r.id}`)).json.video.expired).toBe(true);
    // Publishing the package again uploads a fresh mp4: back in the feed.
    await mcp("publish_video", other(yt, await upload(yt), []));
    expect((await call("GET", "/api/videos")).json.videos.some((v: Json) => v.id === r.id)).toBe(true);
  });
});

describe("publish_video package_key", () => {
  const yt = "packageTst1";
  const upload = async (body: string) => {
    const r = await mcp("create_upload_urls", { files: [{ content_type: "application/json", youtube_id: yt }] });
    const key = r.uploads[0].key as string;
    expect(key).toMatch(new RegExp(`^packages/${yt}/[0-9A-Z]{26}\\.json$`));
    await put(key, "application/json", body);
    return key;
  };
  const args = async () => {
    const key = `video/${yt}/${ulid()}.mp4`;
    await put(key, "video/mp4", BYTES);
    return pkg({ youtube_id: yt, video_key: key, cards: [{ cue: 2, word_form: "包装", reading: "ほうそう", sentence: "<b>包装</b>" }] });
  };

  it("publishes from a JSON file in R2, validated like inline arguments, and deletes the file", async () => {
    const key = await upload(JSON.stringify(await args()));
    const r = await mcp("publish_video", { package_key: key });
    expect(r).toMatchObject({ youtube_id: yt, package_key: key, cards: { staged: 1 } });
    expect((await call("GET", `/api/videos/${r.id}`)).json.help.segments[0].body_html).toBe("これは<b>決算</b>の話。x");
    expect(await proxy.env.MEDIA.head(key)).toBeNull();
    // A retry after success finds nothing to publish.
    await expect(mcp("publish_video", { package_key: key })).rejects.toThrow(/not found/);
  });

  it("refuses a missing key, a bad key, invalid JSON, an invalid package, another video's key and mixed arguments", async () => {
    await expect(mcp("publish_video", { package_key: `packages/${yt}/${ulid()}.json` })).rejects.toThrow(/not found/);
    await expect(mcp("publish_video", { package_key: `batches/${ulid()}.json` })).rejects.toThrow(/Bad package_key/);
    const broken = await upload("{not json");
    await expect(mcp("publish_video", { package_key: broken })).rejects.toThrow(/not valid JSON/);
    expect(await proxy.env.MEDIA.head(broken)).not.toBeNull(); // kept: nothing was published
    const a = await args();
    await expect(mcp("publish_video", { package_key: await upload(JSON.stringify({ ...a, duration_s: 2701 })) })).rejects.toThrow(/duration_s: videos are at most 45 minutes/);
    await expect(mcp("publish_video", { package_key: await upload(JSON.stringify({ ...a, youtube_id: "someOther1" })) })).rejects.toThrow(/issued for youtube_id/);
    await expect(mcp("publish_video", { ...a, package_key: await upload(JSON.stringify(a)) })).rejects.toThrow(/either package_key/);
    // Any field beside package_key is refused, not silently ignored (here revised cards, or only a quiz).
    const good = await upload(JSON.stringify(a));
    await expect(mcp("publish_video", { package_key: good, cards: [] })).rejects.toThrow(/either package_key .*got cards/);
    await expect(mcp("publish_video", { package_key: good, quiz: [], channel: "x" })).rejects.toThrow(/got quiz, channel|got channel, quiz/);
    expect(await proxy.env.MEDIA.head(good)).not.toBeNull();
    await expect(mcp("publish_video", {})).rejects.toThrow(/Invalid publish_video/);
  });
});

describe("feed limit and expiry", () => {
  it("drops expired videos before the limit, so newer expired ones can't hide a playable one", async () => {
    const { VIDEO_SHOWN_MS } = await import("@/lib/contract");
    const publish = async (yt: string, at: number) => {
      const key = `video/${yt}/${ulid(at)}.mp4`;
      await put(key, "video/mp4", BYTES);
      return mcp("publish_video", pkg({ youtube_id: yt, video_key: key, quiz: [], cards: [] }));
    };
    const playable = await publish("feedLimit01", Date.now());
    const old = Date.now() - VIDEO_SHOWN_MS - 60_000;
    await publish("feedOld0001", old);
    await publish("feedOld0002", old);
    const feed = (await call("GET", "/api/videos?limit=1")).json.videos;
    expect(feed.map((v: Json) => v.id)).toEqual([playable.id]);
    // list_videos (the routine) still sees them, marked expired, to archive.
    const listed = (await mcp("list_videos", { limit: 3 })).results;
    expect(listed.map((v: Json) => [v.youtube_id, v.expired])).toEqual([
      ["feedOld0002", true],
      ["feedOld0001", true],
      ["feedLimit01", false],
    ]);
  });
});

describe("kinds: hybrid and summary", () => {
  const yt = "kindsTest01";
  const upload = async () => {
    const key = `video/${yt}/${ulid()}.mp4`;
    await put(key, "video/mp4", BYTES);
    return key;
  };
  const summary = async (o: Record<string, unknown> = {}) =>
    pkg({
      kind: "summary",
      youtube_id: yt,
      video_key: await upload(),
      title: "要約：中古車の話",
      channel: "Tango summary",
      source_lang: "en",
      source_title: "When to sell your used car",
      source_channel: "Car Talk",
      narrator: "gemini:Puck",
      help_track: { segments: [] },
      quiz: [{ start: 0, end: 10, question: "いつ売る?", reference: "三月", key_points: [] }],
      cards: [{ cue: 1, word_form: "要約語", reading: "ようやくご", sentence: "<b>要約語</b>" }],
      ...o,
    });
  let hybridId = "";
  let summaryId = "";

  it("old rows (published before kinds existed) read as hybrid from a Japanese source", async () => {
    await rows(
      `INSERT INTO videos (id, youtube_id, title, duration_s, difficulty, video_key, help_json, transcript_json, created_at, updated_at)
       VALUES ('v_legacy', 'legacyVid01', '昔の動画', 40, 'easy', ?, '{"segments":[]}', '{"cues":[]}', 1, 1)`,
      `video/legacyVid01/${ulid()}.mp4`,
    );
    const [r] = await rows("SELECT kind, source_lang, source_title, source_channel, narrator FROM videos WHERE id = 'v_legacy'");
    expect(r).toEqual({ kind: "hybrid", source_lang: "ja", source_title: null, source_channel: null, narrator: null });
    const v = (await call("GET", "/api/videos/v_legacy")).json.video;
    expect(v).toMatchObject({ kind: "hybrid", sourceLang: "ja", sourceTitle: null, sourceChannel: null, narrator: null });
    expect(await mcp("get_video", { id: "legacyVid01" })).toMatchObject({ kind: "hybrid", source_lang: "ja" });
    // The videos published above without a kind are hybrids too.
    expect((await mcp("get_video", { id: YT })).kind).toBe("hybrid");
  });

  it("a summary with an empty help track publishes beside a hybrid of the same youtube_id; each republishes on its own", async () => {
    const h = await mcp("publish_video", pkg({ youtube_id: yt, video_key: await upload(), quiz: [], cards: [] }));
    expect(h).toMatchObject({ kind: "hybrid", replaced: false });
    hybridId = h.id;
    const s = await mcp("publish_video", await summary());
    expect(s).toMatchObject({ kind: "summary", youtube_id: yt, replaced: false, help_segments: 0, cards: { staged: 1 }, quiz: { items: 1 } });
    expect(s.length_with_help_s).toEqual({ "3": 40, "2": 40 });
    summaryId = s.id;
    expect(summaryId).not.toBe(hybridId);

    const d = (await call("GET", `/api/videos/${summaryId}`)).json;
    expect(d.video).toMatchObject({
      kind: "summary",
      youtubeId: yt,
      title: "要約：中古車の話",
      sourceLang: "en",
      sourceTitle: "When to sell your used car",
      sourceChannel: "Car Talk",
      narrator: "gemini:Puck",
      helpS: { "3": 0, "2": 0 },
    });
    expect(d.help).toEqual({ segments: [] });
    expect(d.cards.map((c: Json) => [c.wordForm, c.state])).toEqual([["要約語", "staged"]]);

    // Republishing the summary replaces the summary only.
    const again = await mcp("publish_video", await summary({ title: "要約：中古車の話（改）", source_title: "When to sell (v2)" }));
    expect(again).toMatchObject({ id: summaryId, kind: "summary", replaced: true });
    expect((await call("GET", `/api/videos/${summaryId}`)).json.video).toMatchObject({ title: "要約：中古車の話（改）", sourceTitle: "When to sell (v2)" });
    expect((await call("GET", `/api/videos/${hybridId}`)).json.video).toMatchObject({ kind: "hybrid", title: "中古車が一番安くなるのは何月?", sourceTitle: null });
    // Republishing the hybrid replaces the hybrid only.
    expect(await mcp("publish_video", pkg({ youtube_id: yt, video_key: await upload(), quiz: [], cards: [] }))).toMatchObject({ id: hybridId, replaced: true });
    expect(await rows("SELECT kind FROM videos WHERE youtube_id = ? ORDER BY kind", yt)).toEqual([{ kind: "hybrid" }, { kind: "summary" }]);
    // The database holds one row per (kind, youtube_id).
    await expect(rows(`INSERT INTO videos (id, kind, youtube_id, title, duration_s, difficulty, video_key, help_json, transcript_json, created_at, updated_at) VALUES ('v_dup', 'summary', ?, 'x', 1, 'easy', 'k', '{}', '{}', 1, 1)`, yt)).rejects.toThrow(/UNIQUE/);
  });

  it("the feed and list_videos filter by kind; absent means both", async () => {
    const ids = async (q: string) => ((await call("GET", `/api/videos${q}`)).json.videos as Json[]).map((v) => v.id);
    const all = await ids("");
    expect(all).toEqual(expect.arrayContaining([hybridId, summaryId]));
    const s = await ids("?kind=summary");
    expect(s).toEqual([summaryId]);
    const h = await ids("?kind=hybrid");
    expect(h).toContain(hybridId);
    expect(h).not.toContain(summaryId);
    expect(h).toHaveLength(all.length - 1);
    expect((await call("GET", "/api/videos?kind=shorts")).status).toBe(400);

    const listed = (await mcp("list_videos", { kind: "summary", status: "all" })).results;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: summaryId, kind: "summary", source_lang: "en", source_title: "When to sell (v2)", source_channel: "Car Talk", narrator: "gemini:Puck" });
    expect((await mcp("list_videos", { kind: "hybrid", status: "all", limit: 200 })).results.every((v: Json) => v.kind === "hybrid")).toBe(true);
  });

  it("a youtube_id with both kinds needs the id or kind; list_watch_activity reports kind", async () => {
    await expect(mcp("get_video", { id: yt })).rejects.toThrow(/both a hybrid and a summary/);
    await expect(mcp("archive_video", { id: yt })).rejects.toThrow(/both a hybrid and a summary/);
    expect((await mcp("get_video", { id: yt, kind: "summary" })).id).toBe(summaryId);
    expect((await mcp("get_video", { id: yt, kind: "hybrid" })).id).toBe(hybridId);
    expect((await mcp("get_video", { id: summaryId })).kind).toBe("summary");
    await expect(mcp("get_video", { id: "legacyVid01", kind: "summary" })).rejects.toThrow(/No video legacyVid01 of kind summary/);

    expect(await mcp("archive_video", { id: yt, kind: "summary" })).toMatchObject({ id: summaryId, kind: "summary", status: "archived" });
    expect((await call("GET", "/api/videos?kind=summary")).json.videos).toEqual([]);
    expect((await call("GET", "/api/videos")).json.videos.some((v: Json) => v.id === hybridId)).toBe(true);
    await mcp("archive_video", { id: summaryId, archived: false });

    const act = await mcp("list_watch_activity", { since: new Date(Date.now() - 3_600_000).toISOString() });
    const mine = act.videos.filter((v: Json) => v.youtube_id === yt).map((v: Json) => [v.id, v.kind, v.source_lang]);
    expect(mine).toEqual(expect.arrayContaining([[hybridId, "hybrid", "ja"], [summaryId, "summary", "en"]]));
  });

  it("Mark watched then undo: a summary joins History (kind-filtered) and leaves it again; Saved cards filters by kind", async () => {
    const hist = async (q = "") => ((await call("GET", `/api/videos/history${q}`)).json.videos as Json[]).map((v) => v.id);
    const feedRow = async () => ((await call("GET", "/api/videos?kind=summary")).json.videos as Json[]).find((v) => v.id === summaryId);
    await call("POST", `/api/videos/${summaryId}/progress`, { body: { position_s: 12, watched_delta_s: 12 } });
    expect(await feedRow()).toMatchObject({ completedAt: null, maxPositionS: 12 });

    // Mark watched: the same completion as the end of the video.
    expect((await call("POST", `/api/videos/${summaryId}/complete`, { body: {} })).status).toBe(200);
    // A watched video leaves Home (History has it).
    expect(await feedRow()).toBeUndefined();
    expect((await call("GET", `/api/videos/${summaryId}`)).json.video).toMatchObject({ completedAt: expect.any(Number), maxPositionS: 40 });
    expect(await hist()).toContain(summaryId);
    expect(await hist("?kind=summary")).toEqual([summaryId]);
    expect(await hist("?kind=hybrid")).not.toContain(summaryId);
    expect((await call("GET", "/api/videos/history?kind=shorts")).status).toBe(400);

    // A card saved from the summary: its group carries the kind and source; ?kind= keeps one kind.
    const card = (await call("GET", `/api/videos/${summaryId}`)).json.cards[0];
    expect((await call("POST", `/api/videos/${summaryId}/save`, { body: { card_ids: [card.id] } })).status).toBe(200);
    const groups = async (q = "") => (await call("GET", `/api/videos/saved${q}`)).json.groups as Json[];
    expect((await groups("?kind=summary")).map((g) => g.video)).toEqual([expect.objectContaining({ id: summaryId, kind: "summary", sourceLang: "en", sourceTitle: "When to sell (v2)" })]);
    expect((await groups("?kind=hybrid")).some((g) => g.video.id === summaryId)).toBe(false);
    expect((await groups()).some((g) => g.video.id === summaryId)).toBe(true);

    // Undo (Mark unwatched): out of History, not completed, the furthest point back where it was.
    expect((await call("POST", `/api/videos/${summaryId}/uncomplete`, { body: { max_position_s: 12 } })).json).toEqual({ ok: true });
    expect(await feedRow()).toMatchObject({ completedAt: null, maxPositionS: 12 });
    expect(await hist()).not.toContain(summaryId);
    // Progress posted after marking (marked at 12 s, then played on to 25 s) is not lost by the undo.
    await call("POST", `/api/videos/${summaryId}/complete`, { body: {} });
    await call("POST", `/api/videos/${summaryId}/progress`, { body: { position_s: 25, watched_delta_s: 13 } });
    await call("POST", `/api/videos/${summaryId}/uncomplete`, { body: { max_position_s: 12 } });
    expect(await feedRow()).toMatchObject({ completedAt: null, maxPositionS: 25 });
    await call("POST", `/api/videos/${summaryId}/progress`, { body: { position_s: 12, watched_delta_s: 0 } });
    // The furthest point really played stays 25 s (going back to 12 s doesn't lower it); a bad body is a 400; no
    // session is a 401.
    await call("POST", `/api/videos/${summaryId}/complete`, { body: {} });
    await call("POST", `/api/videos/${summaryId}/uncomplete`, { body: {} });
    expect(await feedRow()).toMatchObject({ completedAt: null, maxPositionS: 25 });
    expect((await call("POST", `/api/videos/${summaryId}/uncomplete`, { body: { max_position_s: -1 } })).status).toBe(400);
    expect((await call("POST", `/api/videos/${summaryId}/uncomplete`, { body: {}, noCookie: true })).status).toBe(401);
    expect((await call("POST", "/api/videos/nope/uncomplete", { body: {} })).status).toBe(404);
  });

  it("#46: undo from a player opened after Mark watched restores the furthest point really played", async () => {
    const row = async () => ((await call("GET", "/api/videos?kind=hybrid")).json.videos as Json[]).find((v) => v.id === hybridId);
    const dur = (await row()).durationS as number;
    expect(dur).toBe(40);
    // Played to 12 s of 40 s, then Mark watched.
    await call("POST", `/api/videos/${hybridId}/progress`, { body: { position_s: 12, watched_delta_s: 12 } });
    expect((await call("POST", `/api/videos/${hybridId}/complete`, { body: {} })).status).toBe(200);
    // A new request (the player reopened later) reads it as completed, the whole length reported, as before.
    const reopened = (await call("GET", `/api/videos/${hybridId}`)).json.video;
    expect(reopened).toMatchObject({ completedAt: expect.any(Number), maxPositionS: 40 });
    expect((await mcp("get_video", { id: hybridId })).max_position_s).toBe(40);
    expect(((await mcp("list_watch_activity", { since: "2020-01-01" })).videos as Json[]).find((v) => v.id === hybridId)).toMatchObject({ max_position_s: 40 });
    // The column keeps the real furthest point.
    expect((await rows("SELECT max_position_s AS m FROM videos WHERE id = ?", hybridId))[0].m).toBe(12);
    // Undo from that player: even sending the stale 40 it read (as the deployed client did), it goes back to 12 s.
    expect((await call("POST", `/api/videos/${hybridId}/uncomplete`, { body: { max_position_s: reopened.maxPositionS } })).status).toBe(200);
    expect(await row()).toMatchObject({ completedAt: null, maxPositionS: 12 });
    // The player sends where it is now: time played since the last progress post counts (played to 15 s, not posted).
    await call("POST", `/api/videos/${hybridId}/complete`, { body: {} });
    await call("POST", `/api/videos/${hybridId}/uncomplete`, { body: { position_s: 15 } });
    expect(await row()).toMatchObject({ completedAt: null, maxPositionS: 15 });
    // A lower position (seeked back) never lowers it, and past the end it stops at the length.
    await call("POST", `/api/videos/${hybridId}/complete`, { body: {} });
    await call("POST", `/api/videos/${hybridId}/uncomplete`, { body: { position_s: 3 } });
    expect(await row()).toMatchObject({ completedAt: null, maxPositionS: 15 });
    await call("POST", `/api/videos/${hybridId}/uncomplete`, { body: { position_s: 99 } });
    expect(await row()).toMatchObject({ maxPositionS: 40 });
    expect((await call("POST", `/api/videos/${hybridId}/uncomplete`, { body: { position_s: -1 } })).status).toBe(400);

    // The web player's undo sends no position; its pending progress post may land after the undo and still counts.
    await rows("UPDATE videos SET max_position_s = 15 WHERE id = ?", hybridId);
    await call("POST", `/api/videos/${hybridId}/complete`, { body: {} });
    await call("POST", `/api/videos/${hybridId}/uncomplete`, { body: {} });
    await call("POST", `/api/videos/${hybridId}/progress`, { body: { position_s: 18, watched_delta_s: 3 } });
    expect(await row()).toMatchObject({ completedAt: null, maxPositionS: 18 });

    // Played to the end, then seeked back to 7 s: the undo keeps the real 40, it doesn't fall back to the position.
    await rows("UPDATE videos SET max_position_s = 12 WHERE id = ?", hybridId);
    await call("POST", `/api/videos/${hybridId}/progress`, { body: { position_s: 40, watched_delta_s: 28 } });
    await call("POST", `/api/videos/${hybridId}/progress`, { body: { position_s: 7, watched_delta_s: 0 } });
    await call("POST", `/api/videos/${hybridId}/complete`, { body: {} });
    await call("POST", `/api/videos/${hybridId}/uncomplete`, { body: { position_s: 7 } });
    expect(await row()).toMatchObject({ completedAt: null, maxPositionS: 40 });
    // A row completed before #46 (furthest point already overwritten with the length) keeps its full bar: it can't be
    // told from one really played to the end.
    await rows("UPDATE videos SET completed_at = 1, max_position_s = duration_s, position_s = 7 WHERE id = ?", hybridId);
    await call("POST", `/api/videos/${hybridId}/uncomplete`, { body: {} });
    expect(await row()).toMatchObject({ completedAt: null, maxPositionS: 40 });
  });

  it("refuses an unknown kind and a bad source_lang", async () => {
    await expect(mcp("publish_video", await summary({ kind: "shorts" }))).rejects.toThrow(/kind/);
    await expect(mcp("publish_video", await summary({ source_lang: "English" }))).rejects.toThrow(/source_lang/);
  });
});

describe("save: a ticked already_known card replaces the learner's existing note", () => {
  const YT2 = "repLACE_123";
  it("updates the most-reviewed live match in place; a note deleted since publish (or none) falls back to a new note; a re-save does nothing", async () => {
    const DB = proxy.env.DB;
    await DB.batch([
      // Two live notes for 落札: n_r2 has more reviews, so it is the one replaced; n_r1 is left alone.
      DB.prepare(
        `INSERT INTO notes (id, word_form, reading, sentence, version, created_at, updated_at) VALUES ('n_r1','落札','らくさつ','一つ目の<b>落札</b>',1,10,10), ('n_d','値引き','ねびき','<b>値引き</b>して',1,0,0)`,
      ),
      // n_r2 has an explanation, english, audio and a source the sentence-only video card does not: they must survive.
      DB.prepare(
        `INSERT INTO notes (id, word_form, reading, sentence, explanation, english, sentence_audio_key, source_url, version, created_at, updated_at)
         VALUES ('n_r2','落札','らくさつ','二つ目の<b>落札</b>','<b>落札</b>の説明','<p>winning bid</p>','media/OLDAUDIO.mp3','https://example.com/old',2,20,20)`,
      ),
      DB.prepare(
        `INSERT INTO cards (id, note_id, deck_id, type, queue, due_day, interval_days, reps, lapses, updated_at) VALUES ('c_r1','n_r1','d_main','review','review',50,3,1,0,0), ('c_r2','n_r2','d_main','review','review',90,40,5,1,0), ('c_d','n_d','d_main','review','review',70,10,3,0,0)`,
      ),
    ]);
    const key = `video/${YT2}/${ulid()}.mp4`;
    await put(key, "video/mp4", BYTES);
    const r = await mcp("publish_video", {
      ...pkg({ youtube_id: YT2, video_key: key, quiz: [] }),
      cards: [
        { cue: 1, word_form: "落札", reading: "らくさつ", sentence: "動画の<b>落札</b>", tags: ["video::rep"] },
        // The same word again later in the video: linked to n_r2, never a duplicate, and n_r2 keeps the first card's content.
        { cue: 4, word_form: "落札", reading: "らくさつ", sentence: "また<b>落札</b>", already_known: true },
        { cue: 2, word_form: "値引き", reading: "ねびき", sentence: "動画の<b>値引き</b>" },
        { cue: 3, word_form: "掘り出し物", reading: "ほりだしもの", sentence: "<b>掘り出し物</b>だ", already_known: true },
      ],
    });
    expect(r.cards).toMatchObject({ staged: 0, already_known: 4 });
    // Deleted after publish: the staged card still says already_known, but there is nothing live to replace.
    await DB.prepare("UPDATE notes SET deleted_at = 1, version = version + 1 WHERE id = 'n_d'").run();
    const v = (await call("GET", `/api/videos/${YT2}`)).json;
    const byWord = Object.fromEntries(v.cards.map((c: Json) => [c.wordForm, c.id]));
    const rakusatsu = v.cards.filter((c: Json) => c.wordForm === "落札").map((c: Json) => c.id);
    expect(rakusatsu).toHaveLength(2);
    const ids = v.cards.map((c: Json) => c.id);
    const before = (await rows("SELECT * FROM cards WHERE id IN ('c_r1','c_r2') ORDER BY id")).map((c: Json) => ({ ...c }));

    const s = await call("POST", `/api/videos/${YT2}/save`, { body: { card_ids: ids } });
    expect(s.status).toBe(200);
    expect(s.json.updated).toEqual(rakusatsu.map((id: string) => ({ videoCardId: id, noteId: "n_r2", cardId: "c_r2" })));
    expect(s.json.added.map((a: Json) => a.videoCardId).sort()).toEqual([byWord["値引き"], byWord["掘り出し物"]].sort());

    const [r1, r2] = await rows("SELECT * FROM notes WHERE id IN ('n_r1','n_r2') ORDER BY id").then((x) => x.map((n: Json) => ({ ...n, pv: n.previous_versions, tags: n.tags_json })));
    expect(r1).toMatchObject({ sentence: "一つ目の<b>落札</b>", version: 1, pv: "" });
    expect(r2).toMatchObject({ sentence: "動画の<b>落札</b>", version: 3, tags: '["video::rep"]' });
    // Fields the video card left empty keep the note's values.
    expect(r2).toMatchObject({ explanation: "<b>落札</b>の説明", english: "<p>winning bid</p>", sentence_audio_key: "media/OLDAUDIO.mp3", source_url: "https://example.com/old" });
    expect((await rows("SELECT COUNT(*) AS n FROM notes WHERE word_form = '落札'"))[0].n).toBe(2);
    expect(r2.pv).toMatch(/^<div class="sm-prev" data-archived="[\d-]{10}">二つ目の落札<\/div>$/);
    expect(await rows("SELECT * FROM cards WHERE id IN ('c_r1','c_r2') ORDER BY id")).toEqual(before);
    // 値引き: a new live note beside the deleted one, a new card at the front of the queue.
    const nebiki = await rows("SELECT n.id, n.deleted_at AS del, c.type, c.new_position AS p FROM notes n JOIN cards c ON c.note_id = n.id WHERE n.word_form = '値引き' ORDER BY n.deleted_at");
    expect(nebiki).toHaveLength(2);
    expect(nebiki[0]).toMatchObject({ del: null, type: "new" });
    expect(nebiki[1].id).toBe("n_d");
    expect((await rows("SELECT COUNT(*) AS n FROM notes WHERE word_form = '掘り出し物'"))[0].n).toBe(1);
    const states = Object.fromEntries(s.json.cards.map((c: Json) => [c.wordForm, [c.state, c.noteId]]));
    expect(s.json.cards.filter((c: Json) => c.wordForm === "落札").map((c: Json) => [c.state, c.noteId])).toEqual([["added", "n_r2"], ["added", "n_r2"]]);
    expect(states["値引き"]).toEqual(["added", nebiki[0].id]);

    // A second Save (and a double tap) changes nothing more.
    const [a, b] = await Promise.all([1, 2].map(() => call("POST", `/api/videos/${YT2}/save`, { body: { card_ids: ids } })));
    for (const x of [a, b]) expect(x.json).toMatchObject({ added: [], updated: [] });
    expect((await rows("SELECT version FROM notes WHERE id = 'n_r2'"))[0].version).toBe(3);
    expect((await rows("SELECT COUNT(*) AS n FROM notes WHERE word_form IN ('落札','値引き','掘り出し物')"))[0].n).toBe(5);
    expect((await rows("SELECT ref_count FROM media WHERE key = 'media/OLDAUDIO.mp3'"))[0].ref_count).toBe(0); // kept, not re-counted
  });
});

describe("save moves an existing new card", () => {
  const yt = "moveTest001";
  let key = "";
  let vid = "";
  // The learner's notes for the words of this video: unstudied new cards (main and deferred deck), a review card, a
  // suspended new card, a deleted note, and two new cards that change before Save.
  const card = (word: string, reading: string, cue: number | null) => ({ cue, word_form: word, reading, sentence: `<b>${word}</b>です` });
  const cards = [
    card("見積もり", "みつもり", 1),
    card("新語", "しんご", 2),
    card("保証", "ほしょう", 3),
    card("契約", "けいやく", 4),
    card("見積もり", "みつもり", 5), // the same word again: the first card moves the note
    card("解約", "かいやく", 6),
    card("更新", "こうしん", 0),
    card("下取り", "したどり", 7),
    card("手数料", "てすうりょう", null),
  ];
  const states = async () => {
    const d = (await call("GET", `/api/videos/${vid}`)).json;
    return d.cards.map((c: Json) => [c.wordForm, c.state, c.noteId]);
  };
  const cardRow = async (id: string) => (await rows("SELECT * FROM cards WHERE id = ?", id))[0];
  const front = async () => (await rows("SELECT MIN(new_position) AS p FROM cards WHERE deck_id = 'd_main' AND queue = 'new'"))[0].p as number;

  beforeAll(async () => {
    const DB = proxy.env.DB;
    const f = await front();
    await DB.batch([
      DB.prepare(
        `INSERT INTO notes (id, word_form, reading, sentence, created_at, updated_at, deleted_at) VALUES
          ('mv_1','見積もり','みつもり','s',0,0,NULL), ('mv_2','保証','ほしょう','s',0,0,NULL), ('mv_r','契約','けいやく','s',0,0,NULL),
          ('mv_s','解約','かいやく','s',0,0,NULL), ('mv_d','更新','こうしん','s',0,0,1), ('mv_3','下取り','したどり','s',0,0,NULL),
          ('mv_4','手数料','てすうりょう','s',0,0,NULL)`,
      ),
      // mv_1's card is already at the very front of the main deck's new queue.
      DB.prepare(
        `INSERT INTO cards (id, note_id, deck_id, type, queue, new_position, updated_at) VALUES
          ('cv_1','mv_1','d_main','new','new',?,0), ('cv_2','mv_2','d_def','new','new',3,0), ('cv_r','mv_r','d_main','review','review',NULL,0),
          ('cv_s','mv_s','d_main','new','suspended',50,0), ('cv_d','mv_d','d_main','new','new',51,0), ('cv_3','mv_3','d_main','new','new',52,0),
          ('cv_4','mv_4','d_main','new','new',53,0)`,
      ).bind(f - 1),
    ]);
    key = `video/${yt}/${ulid()}.mp4`;
    await put(key, "video/mp4", BYTES);
  });

  it("publish stages an unstudied new card (suspended too) ticked with its note; studied and repeated words stay already_known", async () => {
    const r = await mcp("publish_video", pkg({ youtube_id: yt, video_key: key, quiz: [], cards }));
    vid = r.id;
    expect(r.cards).toEqual({ staged: 7, in_deck: 5, already_known: 2, kept_from_before: 0, left_out_as_already_decided: 0 });
    expect(await states()).toEqual([
      ["更新", "staged", null], // its note is deleted: a new note on Save
      ["見積もり", "staged", "mv_1"],
      ["新語", "staged", null],
      ["保証", "staged", "mv_2"],
      ["契約", "already_known", null], // a review card
      ["見積もり", "already_known", null], // the first 見積もり card moves the note
      ["解約", "staged", "mv_s"], // a suspended new card: Save restores and moves it
      ["下取り", "staged", "mv_3"],
      ["手数料", "staged", "mv_4"],
    ]);
    const g = await mcp("get_video", { id: yt });
    expect(g.cards.find((c: Json) => c.word_form === "保証")).toMatchObject({ state: "staged", note_id: "mv_2" });
  });

  it("Save moves the existing cards into the video order at the front, once, and creates notes only for the rest", async () => {
    // 下取り gets studied between publish and Save: nothing moves for it.
    await rows("UPDATE cards SET type = 'learning', queue = 'learning', new_position = NULL WHERE id = 'cv_3'");
    const v = (await call("GET", `/api/videos/${vid}`)).json;
    const id = (w: string) => v.cards.find((c: Json) => c.wordForm === w).id;
    const edge = await front(); // cv_1's own position: it is the front card
    expect((await cardRow("cv_1")).new_position).toBe(edge);
    const ids = ["更新", "見積もり", "新語", "保証", "下取り"].map(id); // 手数料 left unticked
    const notesBefore = (await rows("SELECT COUNT(*) AS n FROM notes"))[0].n;
    const [a, b] = await Promise.all([call("POST", `/api/videos/${vid}/save`, { body: { card_ids: ids } }), call("POST", `/api/videos/${vid}/save`, { body: { card_ids: ids } })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const all = (k: string) => [...a.json[k], ...b.json[k]];
    expect(all("added")).toHaveLength(2);
    expect(all("moved").map((m: Json) => m.noteId).sort()).toEqual(["mv_1", "mv_2"]);
    expect((await rows("SELECT COUNT(*) AS n FROM notes"))[0].n).toBe(notesBefore + 2);
    // Moved once: one version bump, into the main deck; the note takes the video card's sentence, once.
    expect(await cardRow("cv_1")).toMatchObject({ version: 2, deck_id: "d_main", type: "new", queue: "new" });
    expect(await cardRow("cv_2")).toMatchObject({ version: 2, deck_id: "d_main" });
    expect((await rows("SELECT sentence, version FROM notes WHERE id = 'mv_1'"))[0]).toEqual({ sentence: "<b>見積もり</b>です", version: 2 });
    expect(await cardRow("cv_3")).toMatchObject({ type: "learning", version: 1 });

    // Video order at the front: 更新 (cue 0), 見積もり (1), 新語 (2), 保証 (3), all before the old front.
    const q = await rows(
      `SELECT n.word_form AS w, c.new_position AS p FROM cards c JOIN notes n ON n.id = c.note_id WHERE c.deck_id = 'd_main' AND c.queue = 'new' AND c.new_position < ? ORDER BY c.new_position`,
      edge,
    );
    expect(q.map((r: Json) => r.w)).toEqual(["更新", "見積もり", "新語", "保証"]);
    expect(await states()).toEqual([
      ["更新", "added", expect.any(String)],
      ["見積もり", "moved", "mv_1"],
      ["新語", "added", expect.any(String)],
      ["保証", "moved", "mv_2"],
      ["契約", "already_known", null],
      ["見積もり", "already_known", null],
      ["解約", "skipped", "mv_s"],
      ["下取り", "already_known", "mv_3"], // studied since publish
      ["手数料", "skipped", "mv_4"], // keeps its note: a later Save can still move it
    ]);
    expect([...a.json.known, ...b.json.known]).toContain(id("下取り"));

    // A retry of the same request moves and creates nothing.
    const again = await call("POST", `/api/videos/${vid}/save`, { body: { card_ids: ids } });
    expect(again.json).toMatchObject({ added: [], moved: [], known: [id("下取り")] });
    // A stale in-deck card (already_known, keeping its note_id) is never updated in place, even when ticked again.
    expect(again.json.updated).toEqual([]);
    expect((await rows("SELECT version, sentence FROM notes WHERE id = 'mv_3'"))[0]).toEqual({ version: 1, sentence: "s" });
    expect((await rows("SELECT COUNT(*) AS n FROM notes"))[0].n).toBe(notesBefore + 2);
    expect((await cardRow("cv_1")).version).toBe(2);

    // Counts: the done screen, list_videos and list_watch_activity count moved cards as saved.
    const d = (await call("GET", `/api/videos/${vid}`)).json;
    expect(d.video.cardsAdded).toBe(4);
    expect((await mcp("list_videos", {})).results.find((x: Json) => x.id === vid).cards_added).toBe(4);
    const act = await mcp("list_watch_activity", { since: "2020-01-01" });
    expect(act.videos.find((x: Json) => x.id === vid).cards).toEqual({ staged: 0, added: 2, moved: 2, skipped: 2, already_known: 3 });
    expect(act.card_decisions.filter((c: Json) => c.video_id === vid && c.state === "moved").map((c: Json) => c.note_id).sort()).toEqual(["mv_1", "mv_2"]);
    // The Saved cards tab lists moved cards with the added ones.
    const saved = (await call("GET", "/api/videos/saved")).json.groups.find((g: Json) => g.video.id === vid);
    expect(saved.cards.map((c: Json) => [c.wordForm, c.state])).toEqual([
      ["更新", "added"],
      ["見積もり", "moved"],
      ["新語", "added"],
      ["保証", "moved"],
    ]);

    // A later Save of the skipped in-deck card moves it to the (new) front.
    const late = await call("POST", `/api/videos/${vid}/save`, { body: { card_ids: [id("手数料")] } });
    expect(late.json.moved).toEqual([{ cardId: "cv_4", noteId: "mv_4", newPosition: edge - 6 }]);
  });

  it("republish keeps moved cards and re-classifies staged/already_known ones against the deck now (the fix for live videos)", async () => {
    const yt2 = "moveTest002";
    const key2 = `video/${yt2}/${ulid()}.mp4`;
    await put(key2, "video/mp4", BYTES);
    const DB = proxy.env.DB;
    await DB.batch([
      DB.prepare(`INSERT INTO notes (id, word_form, reading, sentence, created_at, updated_at) VALUES ('rp_1','物件','ぶっけん','s',0,0), ('rp_2','家賃','やちん','s',0,0)`),
      DB.prepare(`INSERT INTO cards (id, note_id, deck_id, type, queue, new_position, updated_at) VALUES ('cr_1','rp_1','d_main','new','new',900,0), ('cr_2','rp_2','d_main','new','new',901,0)`),
    ]);
    const words = [card("物件", "ぶっけん", 1), card("家賃", "やちん", 2), card("敷金", "しききん", 3)];
    const first = await mcp("publish_video", pkg({ youtube_id: yt2, video_key: key2, quiz: [], cards: words }));
    // As the code before this change published them: in-deck words already_known, no note.
    await rows(`UPDATE video_cards SET state = 'already_known', note_id = NULL WHERE video_id = ? AND word_form IN ('物件', '家賃')`, first.id);
    await call("POST", `/api/videos/${first.id}/progress`, { body: { position_s: 20, watched_delta_s: 20 } });
    // The learner saved what was ticked (敷金) before the fix.
    const before = (await call("GET", `/api/videos/${first.id}`)).json;
    await call("POST", `/api/videos/${first.id}/save`, { body: { card_ids: [before.cards.find((c: Json) => c.wordForm === "敷金").id] } });

    const r = await mcp("publish_video", pkg({ youtube_id: yt2, video_key: key2, quiz: [], cards: words }));
    expect(r).toMatchObject({ id: first.id, replaced: true, cards: { staged: 2, in_deck: 2, already_known: 0, kept_from_before: 1, left_out_as_already_decided: 1 } });
    const d = (await call("GET", `/api/videos/${first.id}`)).json;
    expect(d.video.positionS).toBe(20);
    expect(d.cards.map((c: Json) => [c.wordForm, c.state, c.noteId])).toEqual([
      ["物件", "staged", "rp_1"],
      ["家賃", "staged", "rp_2"],
      ["敷金", "added", expect.any(String)],
    ]);
    // Save the re-ticked ones; a republish after that keeps them as moved.
    const s = await call("POST", `/api/videos/${first.id}/save`, { body: { card_ids: d.cards.filter((c: Json) => c.state === "staged").map((c: Json) => c.id) } });
    expect(s.json.moved.map((m: Json) => m.cardId)).toEqual(["cr_1", "cr_2"]);
    expect(s.json.moved[0].newPosition).toBeLessThan(s.json.moved[1].newPosition);
    const r2 = await mcp("publish_video", pkg({ youtube_id: yt2, video_key: key2, quiz: [], cards: words }));
    expect(r2.cards).toMatchObject({ staged: 0, kept_from_before: 3, left_out_as_already_decided: 3 });
    expect((await call("GET", `/api/videos/${first.id}`)).json.cards.map((c: Json) => c.state)).toEqual(["moved", "moved", "added"]);
  });
});

describe("save: a note with two new cards", () => {
  it("moves the earliest one in the queue, whatever order the database returns them in", async () => {
    const yt = "twoCardNote";
    const key = `video/${yt}/${ulid()}.mp4`;
    await put(key, "video/mp4", BYTES);
    const DB = proxy.env.DB;
    // Inserted late-card first, with the smaller id, so neither rowid nor id order picks the right one by luck.
    await DB.batch([
      DB.prepare(`INSERT INTO notes (id, word_form, reading, sentence, created_at, updated_at) VALUES ('tc_n','名義','めいぎ','s',0,0)`),
      DB.prepare(`INSERT INTO cards (id, note_id, deck_id, type, queue, new_position, updated_at) VALUES ('tc_a','tc_n','d_main','new','new',100,0), ('tc_b','tc_n','d_main','new','new',5,0)`),
    ]);
    const r = await mcp("publish_video", pkg({ youtube_id: yt, video_key: key, quiz: [], cards: [{ cue: 1, word_form: "名義", reading: "めいぎ", sentence: "<b>名義</b>" }] }));
    const d = (await call("GET", `/api/videos/${r.id}`)).json;
    expect(d.cards[0]).toMatchObject({ state: "staged", noteId: "tc_n" });
    const s = await call("POST", `/api/videos/${r.id}/save`, { body: { card_ids: [d.cards[0].id] } });
    expect(s.json.moved).toEqual([expect.objectContaining({ cardId: "tc_b", noteId: "tc_n" })]);
    expect((await rows("SELECT new_position AS p, version AS v FROM cards WHERE id = 'tc_a'"))[0]).toEqual({ p: 100, v: 1 });
  });
});

describe("save: a buried new card", () => {
  it("is moved into queue new (unburied), so the study queue serves it at the front", async () => {
    const yt = "buriedCard1";
    const key = `video/${yt}/${ulid()}.mp4`;
    await put(key, "video/mp4", BYTES);
    const DB = proxy.env.DB;
    await DB.batch([
      DB.prepare(`INSERT INTO notes (id, word_form, reading, sentence, created_at, updated_at) VALUES ('bu_n','頭金','あたまきん','s',0,0)`),
      DB.prepare(`INSERT INTO cards (id, note_id, deck_id, type, queue, new_position, buried_until_day, updated_at) VALUES ('bu_c','bu_n','d_def','new','buried',40,99999,0)`),
    ]);
    const r = await mcp("publish_video", pkg({ youtube_id: yt, video_key: key, quiz: [], cards: [{ cue: 1, word_form: "頭金", reading: "あたまきん", sentence: "<b>頭金</b>" }] }));
    const d = (await call("GET", `/api/videos/${r.id}`)).json;
    expect(d.cards[0]).toMatchObject({ state: "staged", noteId: "bu_n" });
    const front = (await rows("SELECT MIN(new_position) AS p FROM cards WHERE deck_id = 'd_main' AND queue = 'new'"))[0].p as number;
    const s = await call("POST", `/api/videos/${r.id}/save`, { body: { card_ids: [d.cards[0].id] } });
    expect(s.json.moved).toEqual([{ cardId: "bu_c", noteId: "bu_n", newPosition: front - 1 }]);
    expect((await rows("SELECT deck_id, queue, buried_until_day, new_position FROM cards WHERE id = 'bu_c'"))[0]).toEqual({
      deck_id: "d_main",
      queue: "new",
      buried_until_day: null,
      new_position: front - 1,
    });
    // It is the first new card the main deck's study queue serves.
    const first = (await rows("SELECT id FROM cards WHERE deck_id = 'd_main' AND queue = 'new' ORDER BY new_position LIMIT 1"))[0].id;
    expect(first).toBe("bu_c");
  });
});

describe("quiz in English", () => {
  const yt = "quizEnglish";
  let key = "";
  const ja = [
    { start: 5, end: 12, question: "なぜ笑った?", reference: "業者あるあるだから", key_points: ["毎年同じ質問", "業者の本音"] },
    { start: 20, end: 30, question: "3月は?", reference: "高い", key_points: [] },
  ];
  const en = [
    { question_en: "Why did they laugh?", reference_en: "Because it's a classic dealer joke", key_points_en: ["The same question every year", "What dealers really think"] },
    { question_en: "What about March?", reference_en: "Expensive", key_points_en: [] },
  ];

  beforeAll(async () => {
    key = `video/${yt}/${ulid()}.mp4`;
    await put(key, "video/mp4", BYTES);
  });

  it("migration 0007 adds nullable English columns to quiz_items", async () => {
    const cols = Object.fromEntries((await rows("PRAGMA table_info(quiz_items)")).map((c: Json) => [c.name, c]));
    for (const c of ["question_en", "reference_en", "key_points_en_json"]) expect(cols[c]).toMatchObject({ type: "TEXT", notnull: 0, dflt_value: null });
    // Main's 0006 (card_coverage) is applied too, before it.
    expect(await rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'card_coverage'")).toHaveLength(1);
  });

  it("the schema takes optional English: null by default, an empty string is refused", async () => {
    const { QuizItemSchema } = await import("@/server/watch");
    expect(QuizItemSchema.parse(ja[0])).toMatchObject({ question_en: null, reference_en: null, key_points_en: null });
    expect(QuizItemSchema.parse({ ...ja[0], ...en[0] })).toMatchObject(en[0]);
    expect(QuizItemSchema.safeParse({ ...ja[0], question_en: "" }).success).toBe(false);
  });

  it("publish stores it; the web detail, get_video and list_watch_activity return it; items without English still read", async () => {
    // Item 0 with English, item 1 without (as every item published before this change).
    const r = await mcp("publish_video", pkg({ youtube_id: yt, video_key: key, cards: [], quiz: [{ ...ja[0], ...en[0] }, ja[1]] }));
    expect(r.quiz).toEqual({ items: 2, with_english: 1 });
    const d = (await call("GET", `/api/videos/${r.id}`)).json;
    expect(d.quiz[0]).toMatchObject({ questionEn: en[0].question_en, referenceEn: en[0].reference_en, keyPointsEn: en[0].key_points_en });
    expect(d.quiz[1]).toMatchObject({ questionEn: null, referenceEn: null, keyPointsEn: [] });
    const g = await mcp("get_video", { id: r.id });
    expect(g.quiz[0]).toMatchObject(en[0]);
    expect(g.quiz[1]).toMatchObject({ question_en: null, reference_en: null, key_points_en: null });
    await call("POST", `/api/videos/${r.id}/quiz/${d.quiz[0].id}/answer`, { body: { id: ulid(), text: "a classic joke", self_rating: "got_it" } });
    const act = await mcp("list_watch_activity", { since: "2020-01-01" });
    expect(act.quiz_answers.find((a: Json) => a.video_id === r.id)).toMatchObject({ ...en[0], answer_text: "a classic joke" });
  });

  it("a republish of an answered quiz keeps the items and answers but updates the English where the question is unchanged", async () => {
    const before = (await call("GET", `/api/videos/${yt}`)).json;
    const changed = { ...ja[1], question: "4月は?" }; // a different question at position 1: its English must not land on 3月は?
    const r = await mcp("publish_video", pkg({ youtube_id: yt, video_key: key, cards: [], quiz: [{ ...ja[0], ...en[0], reference_en: "A dealer in-joke" }, { ...changed, ...en[1] }] }));
    expect(r.quiz).toMatchObject({ items: 0, english_updated: 1 });
    const d = (await call("GET", `/api/videos/${yt}`)).json;
    expect(d.quiz.map((q: Json) => q.id)).toEqual(before.quiz.map((q: Json) => q.id));
    expect(d.quiz[0]).toMatchObject({ referenceEn: "A dealer in-joke", answer: { answerText: "a classic joke" } });
    expect(d.quiz[1]).toMatchObject({ question: "3月は?", questionEn: null });
  });

  it("a republish that leaves the English out keeps it; a changed reference keeps its old English", async () => {
    // An older package without English: nothing is overwritten.
    let r = await mcp("publish_video", pkg({ youtube_id: yt, video_key: key, cards: [], quiz: ja }));
    expect(r.quiz).toMatchObject({ items: 0, english_updated: 0 });
    let d = (await call("GET", `/api/videos/${yt}`)).json;
    expect(d.quiz[0]).toMatchObject({ questionEn: en[0].question_en, referenceEn: "A dealer in-joke", keyPointsEn: en[0].key_points_en });
    // Same question, new reference and key points: the question's English updates, the kept reference and key
    // points keep the English that translates them.
    r = await mcp("publish_video", pkg({
      youtube_id: yt,
      video_key: key,
      cards: [],
      quiz: [{ ...ja[0], reference: "違う答え", key_points: ["別"], question_en: "Why did everyone laugh?", reference_en: "A different answer", key_points_en: ["Other"] }],
    }));
    expect(r.quiz).toMatchObject({ english_updated: 1 });
    d = (await call("GET", `/api/videos/${yt}`)).json;
    expect(d.quiz[0]).toMatchObject({
      reference: ja[0].reference,
      questionEn: "Why did everyone laugh?",
      referenceEn: "A dealer in-joke",
      keyPointsEn: en[0].key_points_en,
    });
  });
});

describe("save: added, moved and updated in one Save", () => {
  it("a new word is added, an unstudied in-deck card moves, a studied known word updates its note in place; a re-save does nothing", async () => {
    const yt = "mixSave0001";
    const DB = proxy.env.DB;
    await DB.batch([
      DB.prepare(
        `INSERT INTO notes (id, word_form, reading, sentence, explanation, version, created_at, updated_at) VALUES
          ('mx_new','査定','さてい','古い<b>査定</b>','',1,0,0), ('mx_rev','車検','しゃけん','古い<b>車検</b>','車検の説明',1,0,0)`,
      ),
      DB.prepare(
        `INSERT INTO cards (id, note_id, deck_id, type, queue, due_day, new_position, interval_days, reps, updated_at) VALUES
          ('mxc_new','mx_new','d_main','new','new',NULL,900,0,0,0), ('mxc_rev','mx_rev','d_main','review','review',200,NULL,21,7,0)`,
      ),
    ]);
    const key = `video/${yt}/${ulid()}.mp4`;
    await put(key, "video/mp4", BYTES);
    const r = await mcp("publish_video", {
      ...pkg({ youtube_id: yt, video_key: key, quiz: [] }),
      cards: [
        { cue: 1, word_form: "名義変更", reading: "めいぎへんこう", sentence: "<b>名義変更</b>する" },
        { cue: 2, word_form: "査定", reading: "さてい", sentence: "動画の<b>査定</b>" },
        { cue: 3, word_form: "車検", reading: "しゃけん", sentence: "動画の<b>車検</b>", tags: ["video::mix"] },
      ],
    });
    expect(r.cards).toMatchObject({ staged: 2, in_deck: 1, already_known: 1 });
    const v = (await call("GET", `/api/videos/${r.id}`)).json;
    const id = (w: string) => v.cards.find((c: Json) => c.wordForm === w).id;
    expect(v.cards.find((c: Json) => c.wordForm === "車検")).toMatchObject({ state: "already_known", noteId: null });
    const ids = ["名義変更", "査定", "車検"].map(id);
    const revBefore = (await rows("SELECT * FROM cards WHERE id = 'mxc_rev'"))[0];

    const [a, b] = await Promise.all([1, 2].map(() => call("POST", `/api/videos/${r.id}/save`, { body: { card_ids: ids } })));
    expect([a.status, b.status]).toEqual([200, 200]);
    const all = (k: string) => [...a.json[k], ...b.json[k]];
    expect(all("added").map((x: Json) => x.videoCardId)).toEqual([id("名義変更")]);
    expect(all("moved").map((x: Json) => x.noteId)).toEqual(["mx_new"]);
    expect(all("updated")).toEqual([{ videoCardId: id("車検"), noteId: "mx_rev", cardId: "mxc_rev" }]);

    // Moved and updated: both notes take the video card's content once; explanation kept (the cards have none), schedule kept.
    expect((await rows("SELECT sentence, version FROM notes WHERE id = 'mx_new'"))[0]).toEqual({ sentence: "動画の<b>査定</b>", version: 2 });
    expect((await rows("SELECT sentence, explanation, version, tags_json AS t FROM notes WHERE id = 'mx_rev'"))[0]).toEqual({
      sentence: "動画の<b>車検</b>",
      explanation: "車検の説明",
      version: 2,
      t: '["video::mix"]',
    });
    expect((await rows("SELECT * FROM cards WHERE id = 'mxc_rev'"))[0]).toEqual(revBefore);
    expect((await rows("SELECT COUNT(*) AS n FROM notes WHERE word_form IN ('査定','車検')"))[0].n).toBe(2);
    // The added and the moved card sit together at the front, in video order.
    const q = await rows(
      "SELECT n.word_form AS w, c.new_position AS p FROM cards c JOIN notes n ON n.id = c.note_id WHERE n.word_form IN ('名義変更','査定') ORDER BY c.new_position",
    );
    expect(q.map((x: Json) => x.w)).toEqual(["名義変更", "査定"]);
    expect(q[1].p - q[0].p).toBe(1);
    const d = (await call("GET", `/api/videos/${r.id}`)).json;
    expect(d.cards.map((c: Json) => [c.wordForm, c.state])).toEqual([
      ["名義変更", "added"],
      ["査定", "moved"],
      ["車検", "added"],
    ]);
    expect(d.video.cardsAdded).toBe(3);

    const again = await call("POST", `/api/videos/${r.id}/save`, { body: { card_ids: ids } });
    expect(again.json).toMatchObject({ added: [], moved: [], updated: [] });
    expect((await rows("SELECT version FROM notes WHERE id = 'mx_rev'"))[0].version).toBe(2);
    expect((await rows("SELECT version FROM notes WHERE id = 'mx_new'"))[0].version).toBe(2);
  });
});

describe("update_video_cards", () => {
  const yt = "editCards01";
  let videoId = "";
  const card = async (word: string) => (await mcp("get_video", { id: videoId })).cards.find((c: Json) => c.word_form === word);
  const dbRow = async (id: string) => (await rows("SELECT state, payload_json, updated_at FROM video_cards WHERE id = ?", id))[0];

  beforeAll(async () => {
    const key = `video/${yt}/${ulid()}.mp4`;
    await put(key, "video/mp4", BYTES);
    const cardsIn = [
      { cue: 1, word_form: "編集語", reading: "へんしゅうご", sentence: "<b>編集語</b>", explanation: "古い説明", explanation_audio_key: audio, picture_key: pic },
      { cue: 2, word_form: "保存語", reading: "ほぞんご", sentence: "<b>保存語</b>", explanation: "保存する" },
    ];
    videoId = (await mcp("publish_video", pkg({ youtube_id: yt, video_key: key, quiz: [], cards: cardsIn }))).id;
  });

  it("swaps a staged card's fields (sanitised), keeps the rest of its payload and does not touch updated_at", async () => {
    const c = await card("編集語");
    expect(c.state).toBe("staged");
    const before = await dbRow(c.id);
    const fast = mediaKey("mp3");
    await put(fast, "audio/mpeg");
    const r = await mcp("update_video_cards", { cards: [{ id: c.id, explanation_audio_key: fast, explanation: "新しい<b>説明</b><script>alert(1)</script>", english: "<p>new</p>" }] });
    expect(r).toMatchObject({ updated: 1, failed: 0, results: [{ id: c.id, ok: true, state: "staged", updated_fields: ["explanation_audio_key", "explanation", "english"] }] });
    const after = await card("編集語");
    expect(after.payload).toMatchObject({ explanation_audio_key: fast, explanation: "新しい<b>説明</b>", english: "<p>new</p>", picture_key: pic, sentence: "<b>編集語</b>", word_form: "編集語" });
    expect(after.payload.explanation).not.toContain("script");
    const row = await dbRow(c.id);
    expect(row.updated_at).toBe(before.updated_at);
    expect(row.state).toBe("staged");
    expect((await rows("SELECT tool FROM mcp_log WHERE tool = 'update_video_cards'")).length).toBeGreaterThan(0);
  });

  it("refuses added cards, unknown ids and bad media keys per item; the good items still apply", async () => {
    const keep = await card("保存語");
    // Save only 保存語: it becomes a note (added) and the unticked 編集語 is skipped, still editable.
    expect((await call("POST", `/api/videos/${videoId}/save`, { body: { card_ids: [keep.id] } })).status).toBe(200);
    const added = await card("保存語");
    const skipped = await card("編集語");
    expect([added.state, skipped.state]).toEqual(["added", "skipped"]);
    const addedBefore = await dbRow(added.id);
    const skippedBefore = await dbRow(skipped.id);
    const wrongType = mediaKey("mp3");
    await put(wrongType, "image/jpeg");
    const pic2 = mediaKey("jpg");
    await put(pic2, "image/jpeg");

    const r = await mcp("update_video_cards", {
      cards: [
        { id: added.id, explanation: "x" },
        { id: "no_such_card", explanation: "x" },
        { id: skipped.id, sentence_audio_key: mediaKey("mp3") }, // never uploaded
        { id: skipped.id, picture_key: "not-a-key" },
        { id: skipped.id, explanation_audio_key: wrongType },
        { id: skipped.id },
        { id: skipped.id, picture_key: pic2 },
      ],
    });
    expect(r).toMatchObject({ updated: 1, failed: 6 });
    const [a, unknown, notUploaded, malformed, badType, empty, good] = r.results;
    expect(a).toMatchObject({ ok: false });
    expect(a.error).toMatch(/is added.*update_note/);
    expect(a.error).toContain(added.note_id);
    expect(unknown.error).toMatch(/No video card no_such_card/);
    expect(notUploaded.error).toMatch(/not been uploaded/);
    expect(malformed.error).toMatch(/Bad media key/);
    expect(badType.error).toMatch(/disallowed content type/);
    expect(empty.error).toMatch(/Nothing to change/);
    expect(good).toMatchObject({ id: skipped.id, ok: true, state: "skipped", updated_fields: ["picture_key"] });

    // The added card's payload is untouched; the skipped one has only the good change, and neither updated_at moved.
    expect(await dbRow(added.id)).toEqual(addedBefore);
    const s = await dbRow(skipped.id);
    expect(JSON.parse(s.payload_json)).toEqual({ ...JSON.parse(skippedBefore.payload_json), picture_key: pic2 });
    expect(s.updated_at).toBe(skippedBefore.updated_at);
  });

  it("takes 1 to 100 cards", async () => {
    await expect(mcp("update_video_cards", { cards: [] })).rejects.toThrow();
    await expect(mcp("update_video_cards", { cards: Array.from({ length: 101 }, () => ({ id: "x", explanation: "x" })) })).rejects.toThrow();
  });
});

describe("update_video_cards: HTML media refs and Save races", () => {
  const yt = "editRace001";
  let videoId = "";
  const card = async (word: string) => (await mcp("get_video", { id: videoId })).cards.find((c: Json) => c.word_form === word);

  beforeAll(async () => {
    // 既知語: a word the learner has studied (a review card), so its video card is already_known and a ticked Save updates the note.
    const DB = proxy.env.DB;
    await DB.batch([
      DB.prepare("INSERT INTO notes (id, word_form, reading, sentence, explanation, created_at, updated_at) VALUES ('n_race','既知語','きちご','古い文','古い説明',0,0)"),
      DB.prepare(
        `INSERT INTO cards (id, note_id, deck_id, type, queue, due_day, interval_days, stability, difficulty, last_review_at, reps, version, updated_at)
         VALUES ('c_race','n_race','d_main','review','review',120,30,25.5,6.1,1000,9,1,0)`,
      ),
    ]);
    const key = `video/${yt}/${ulid()}.mp4`;
    await put(key, "video/mp4", BYTES);
    const cardsIn = [
      { cue: 1, word_form: "競合語", reading: "きょうごうご", sentence: "<b>競合語</b>", explanation: "古い説明" },
      { cue: 2, word_form: "既知語", reading: "きちご", sentence: "<b>既知語</b>の新しい文", explanation: "古い説明" },
      { cue: 3, word_form: "画像語", reading: "がぞうご", sentence: "<b>画像語</b>" },
    ];
    videoId = (await mcp("publish_video", pkg({ youtube_id: yt, video_key: key, quiz: [], cards: cardsIn }))).id;
  });

  it("checks media referenced in the new explanation/english HTML, per card", async () => {
    const c = await card("画像語");
    const missing = mediaKey("jpg");
    const r = await mcp("update_video_cards", {
      cards: [
        { id: c.id, explanation: `<img src="/m/${missing}">` },
        { id: c.id, english: `listen [sound:${mediaKey("mp3")}]` },
        { id: c.id, explanation: `<img src="${pic}">`, english: `[sound:${audio}]` }, // bare key: sanitise makes it /m/<key>
      ],
    });
    expect(r).toMatchObject({ updated: 1, failed: 2 });
    expect(r.results[0].error).toMatch(new RegExp(`${missing}.*not been uploaded`));
    expect(r.results[1].error).toMatch(/not been uploaded/);
    expect((await card("画像語")).payload).toMatchObject({ explanation: `<img src="/m/${pic}" />`, english: `[sound:${audio}]` });
  });

  // update_video_cards lands after Save read the cards and before its batch: Save must not make a note from the old payload.
  const racingDb = (edit: () => Promise<unknown>) => {
    const real = db();
    return new Proxy(real, {
      get(t, p) {
        if (p === "batch")
          return async (stmts: Parameters<typeof real.batch>[0]) => {
            await edit();
            return t.batch(stmts);
          };
        const v = Reflect.get(t, p);
        return typeof v === "function" ? v.bind(t) : v;
      },
    }) as typeof real;
  };

  it("a new-note Save that loses the race writes nothing for that card (409) and a retry adds it with the new content", async () => {
    const c = await card("競合語");
    const d = racingDb(() => mcp("update_video_cards", { cards: [{ id: c.id, explanation: "新しい説明" }] }));
    await expect(saveCards(d, videoId, [c.id])).rejects.toThrow(/競合語 changed while saving/);
    expect(await card("競合語")).toMatchObject({ state: "staged", note_id: null, payload: { explanation: "新しい説明" } });
    expect(await rows("SELECT id FROM notes WHERE word_form = '競合語'")).toEqual([]);

    const saved = await call("POST", `/api/videos/${videoId}/save`, { body: { card_ids: [c.id] } });
    expect(saved.status).toBe(200);
    const after = await card("競合語");
    expect(after.state).toBe("added");
    expect((await rows("SELECT explanation FROM notes WHERE id = ?", after.note_id))[0].explanation).toBe("新しい説明");
  });

  it("an in-place update of a known note that loses the race leaves the note as it was, and a retry writes the new content", async () => {
    const c = await card("既知語");
    expect(c.state).toBe("already_known");
    const d = racingDb(() => mcp("update_video_cards", { cards: [{ id: c.id, explanation: "直した説明" }] }));
    await expect(saveCards(d, videoId, [c.id])).rejects.toThrow(/既知語 \(note n_race\) changed while saving/);
    expect((await card("既知語")).state).toBe("already_known");
    expect((await rows("SELECT explanation, version FROM notes WHERE id = 'n_race'"))[0]).toMatchObject({ explanation: "古い説明" });

    expect((await call("POST", `/api/videos/${videoId}/save`, { body: { card_ids: [c.id] } })).status).toBe(200);
    expect(await card("既知語")).toMatchObject({ state: "added", note_id: "n_race" });
    expect((await rows("SELECT explanation FROM notes WHERE id = 'n_race'"))[0].explanation).toBe("直した説明");
  });
});

describe("save: moved and restored cards take the video's content", () => {
  const yt = "restore0001";
  let vid = "";
  let ids: Record<string, string> = {};
  // 免許 and 燃費 are only for the race tests below.
  const words = [
    ["ローン", "ろーん"],
    ["保険", "ほけん"],
    ["車庫", "しゃこ"],
    ["税金", "ぜいきん"],
    ["免許", "めんきょ"],
    ["燃費", "ねんぴ"],
  ];
  const note = async (id: string) => (await rows("SELECT * FROM notes WHERE id = ?", id))[0];
  const card = async (id: string) => (await rows("SELECT * FROM cards WHERE id = ?", id))[0];
  const refCount = async (k: string) => ((await rows("SELECT ref_count FROM media WHERE key = ?", k))[0]?.ref_count ?? 0) as number;
  const racingDb = (edit: () => Promise<unknown>) => {
    const real = db();
    return new Proxy(real, {
      get(t, p) {
        if (p === "batch")
          return async (stmts: Parameters<typeof real.batch>[0]) => {
            await edit();
            return t.batch(stmts);
          };
        const v = Reflect.get(t, p);
        return typeof v === "function" ? v.bind(t) : v;
      },
    }) as typeof real;
  };

  beforeAll(async () => {
    const DB = proxy.env.DB;
    await DB.batch([
      DB.prepare(
        `INSERT INTO notes (id, word_form, reading, sentence, explanation, english, version, created_at, updated_at) VALUES
          ('ru_mv','ローン','ろーん','古い<b>ローン</b>','古い説明','old',1,0,0), ('ru_sn','保険','ほけん','古い<b>保険</b>','','',1,0,0),
          ('ru_ss','車庫','しゃこ','古い<b>車庫</b>','','',1,0,0), ('ru_rev','税金','ぜいきん','古い<b>税金</b>','','',1,0,0),
          ('ru_race','免許','めんきょ','古い<b>免許</b>','','',1,0,0), ('ru_ssr','燃費','ねんぴ','古い<b>燃費</b>','','',1,0,0)`,
      ),
      // Deferred-deck new cards (one suspended), a suspended review card, a plain review card, a main-deck new card, and
      // a second suspended review card.
      DB.prepare(
        `INSERT INTO cards (id, note_id, deck_id, type, queue, due_day, new_position, interval_days, stability, difficulty, last_review_at, reps, lapses, version, updated_at) VALUES
          ('ruc_mv','ru_mv','d_def','new','new',NULL,700,0,NULL,NULL,NULL,0,0,1,0), ('ruc_sn','ru_sn','d_def','new','suspended',NULL,701,0,NULL,NULL,NULL,0,0,1,0),
          ('ruc_ss','ru_ss','d_def','review','suspended',300,NULL,20,10.5,5.2,900,6,1,3,0), ('ruc_rev','ru_rev','d_main','review','review',310,NULL,15,8.5,5.0,900,4,0,2,0),
          ('ruc_race','ru_race','d_main','new','new',NULL,702,0,NULL,NULL,NULL,0,0,1,0), ('ruc_ssr','ru_ssr','d_main','review','suspended',320,NULL,12,7.5,5.1,900,3,0,1,0)`,
      ),
    ]);
    const key = `video/${yt}/${ulid()}.mp4`;
    await put(key, "video/mp4", BYTES);
    const cardsIn = words.map(([w, r], i) => ({
      cue: i + 1,
      word_form: w,
      reading: r,
      sentence: `動画の<b>${w}</b>`,
      explanation: `<b>${w}</b>の新しい説明`,
      english: `<p><b>${w}</b> new</p>`,
      ...(w === "ローン" ? { picture_key: pic, sentence_audio_key: audio, tags: ["video::restore"] } : {}),
    }));
    vid = (await mcp("publish_video", pkg({ youtube_id: yt, video_key: key, quiz: [], cards: cardsIn }))).id;
    const v = (await call("GET", `/api/videos/${vid}`)).json;
    ids = Object.fromEntries(v.cards.map((c: Json) => [c.wordForm, c.id]));
  });

  it("publish stages new cards (suspended or not, any deck) ticked; the view flags suspended studied ones", async () => {
    const v = (await call("GET", `/api/videos/${vid}`)).json;
    expect(v.cards.map((c: Json) => [c.wordForm, c.state, c.noteId, c.suspended])).toEqual([
      ["ローン", "staged", "ru_mv", false],
      ["保険", "staged", "ru_sn", false],
      ["車庫", "already_known", null, true], // tick to restore + update
      ["税金", "already_known", null, false],
      ["免許", "staged", "ru_race", false],
      ["燃費", "already_known", null, true],
    ]);
  });

  it("Save moves + updates the in-deck cards (restoring a suspended one), updates + restores a ticked suspended studied card, once", async () => {
    const front = (await rows("SELECT MIN(new_position) AS p FROM cards WHERE deck_id = 'd_main' AND queue = 'new'"))[0].p as number;
    const revBefore = { ...(await card("ruc_rev")) };
    const picRefs = await refCount(pic);
    const pick = ["ローン", "保険", "車庫", "税金"].map((w) => ids[w]);
    // A double tap: one request does the work, the other finds it done.
    const [a, b] = await Promise.all([1, 2].map(() => call("POST", `/api/videos/${vid}/save`, { body: { card_ids: pick } })));
    expect([a.status, b.status]).toEqual([200, 200]);
    const all = (k: string) => [...a.json[k], ...b.json[k]];
    expect(all("added")).toEqual([]);
    expect(all("moved").map((m: Json) => m.noteId)).toEqual(["ru_mv", "ru_sn"]);
    expect(all("updated").map((u: Json) => u.noteId)).toEqual(["ru_ss", "ru_rev"]);
    expect(all("restored")).toEqual([ids["保険"], ids["車庫"]]);

    // ローン: moved out of Deferred to the front of the main deck, and its note has the video card's content.
    expect(await card("ruc_mv")).toMatchObject({ deck_id: "d_main", queue: "new", type: "new", version: 2, new_position: front - 2 });
    const mv = await note("ru_mv");
    expect(mv).toMatchObject({
      sentence: "動画の<b>ローン</b>",
      explanation: "<b>ローン</b>の新しい説明",
      english: "<p><b>ローン</b> new</p>",
      picture_key: pic,
      sentence_audio_key: audio,
      tags_json: '["video::restore"]',
      version: 2,
    });
    expect(mv.previous_versions).toMatch(/^<div class="sm-prev" data-archived="[\d-]{10}">古いローン<\/div>$/);
    expect(await refCount(pic)).toBe(picRefs + 1); // counted once
    // 保険: suspended new card restored (queue new), moved and updated.
    expect(await card("ruc_sn")).toMatchObject({ deck_id: "d_main", queue: "new", version: 2, new_position: front - 1 });
    expect(await note("ru_sn")).toMatchObject({ sentence: "動画の<b>保険</b>", version: 2 });
    // 車庫: suspended review card back in queue review, scheduling and deck kept, one version bump; note updated.
    expect(await card("ruc_ss")).toMatchObject({ type: "review", queue: "review", deck_id: "d_def", due_day: 300, interval_days: 20, stability: 10.5, reps: 6, version: 4 });
    expect(await note("ru_ss")).toMatchObject({ sentence: "動画の<b>車庫</b>", version: 2 });
    // 税金: studied, not suspended: updated in place as before, card untouched.
    expect(await card("ruc_rev")).toEqual(revBefore);
    expect(await note("ru_rev")).toMatchObject({ sentence: "動画の<b>税金</b>", version: 2 });
    const done = a.json.moved.length ? a.json : b.json;
    expect(done.cards.find((c: Json) => c.wordForm === "車庫")).toMatchObject({ state: "added", noteId: "ru_ss", suspended: false });

    // A retry writes nothing more.
    const again = await call("POST", `/api/videos/${vid}/save`, { body: { card_ids: pick } });
    expect(again.json).toMatchObject({ added: [], moved: [], updated: [], restored: [] });
    for (const id of ["ru_mv", "ru_sn", "ru_ss", "ru_rev"]) expect((await note(id)).version).toBe(2);
    expect((await card("ruc_ss")).version).toBe(4);
    expect(await refCount(pic)).toBe(picRefs + 1);
  });

  it("a move whose note is edited in between writes nothing (409, the edit stays) and a retry moves and updates it", async () => {
    const d = racingDb(() => rows("UPDATE notes SET sentence = '手で直した', version = version + 1 WHERE id = 'ru_race'"));
    await expect(saveCards(d, vid, [ids["免許"]])).rejects.toThrow(/免許 \(note ru_race\) changed while saving/);
    expect(await note("ru_race")).toMatchObject({ sentence: "手で直した", version: 2 });
    expect(await card("ruc_race")).toMatchObject({ new_position: 702, version: 1 });
    expect((await rows("SELECT state, note_id FROM video_cards WHERE id = ?", ids["免許"]))[0]).toEqual({ state: "skipped", note_id: "ru_race" }); // unticked by the Save above

    const s = await call("POST", `/api/videos/${vid}/save`, { body: { card_ids: [ids["免許"]] } });
    expect(s.status).toBe(200);
    expect(s.json.moved).toEqual([expect.objectContaining({ cardId: "ruc_race", noteId: "ru_race" })]);
    expect(await note("ru_race")).toMatchObject({ sentence: "動画の<b>免許</b>", version: 3 });
    expect(await card("ruc_race")).toMatchObject({ version: 2, queue: "new" });
  });

  it("restoring a suspended studied card whose note is edited in between writes nothing (409): it stays suspended", async () => {
    const d = racingDb(() => rows("UPDATE notes SET sentence = '手で直した', version = version + 1 WHERE id = 'ru_ssr'"));
    await expect(saveCards(d, vid, [ids["燃費"]])).rejects.toThrow(/燃費 \(note ru_ssr\) changed while saving/);
    expect(await note("ru_ssr")).toMatchObject({ sentence: "手で直した", version: 2 });
    expect(await card("ruc_ssr")).toMatchObject({ queue: "suspended", version: 1 });

    const s = await call("POST", `/api/videos/${vid}/save`, { body: { card_ids: [ids["燃費"]] } });
    expect(s.json).toMatchObject({ updated: [{ videoCardId: ids["燃費"], noteId: "ru_ssr", cardId: "ruc_ssr" }], restored: [ids["燃費"]] });
    expect(await card("ruc_ssr")).toMatchObject({ queue: "review", due_day: 320, version: 2 });
    expect(await note("ru_ssr")).toMatchObject({ sentence: "動画の<b>燃費</b>", version: 3 });
  });
});

describe("save: Codex review round 1 (PR #104)", () => {
  const racingDb = (edit: () => Promise<unknown>) => {
    const real = db();
    return new Proxy(real, {
      get(t, p) {
        if (p === "batch")
          return async (stmts: Parameters<typeof real.batch>[0]) => {
            await edit();
            return t.batch(stmts);
          };
        const v = Reflect.get(t, p);
        return typeof v === "function" ? v.bind(t) : v;
      },
    }) as typeof real;
  };
  const publish = async (yt: string, cardsIn: Record<string, unknown>[]) => {
    const key = `video/${yt}/${ulid()}.mp4`;
    await put(key, "video/mp4", BYTES);
    const id = (await mcp("publish_video", pkg({ youtube_id: yt, video_key: key, quiz: [], cards: cardsIn }))).id as string;
    return { id, cards: (await call("GET", `/api/videos/${id}`)).json.cards as Json[] };
  };

  it("a later ticked card for a note another card moves is linked to it: no 409, the note written once", async () => {
    const DB = proxy.env.DB;
    await DB.batch([
      DB.prepare("INSERT INTO notes (id, word_form, reading, sentence, version, created_at, updated_at) VALUES ('cx_n','頭打ち','あたまうち','古い<b>頭打ち</b>',1,0,0)"),
      DB.prepare("INSERT INTO cards (id, note_id, deck_id, type, queue, new_position, version, updated_at) VALUES ('cx_c','cx_n','d_def','new','new',800,1,0)"),
    ]);
    const v = await publish("codexLink01", [
      { cue: 1, word_form: "頭打ち", reading: "あたまうち", sentence: "一つ目の<b>頭打ち</b>" },
      { cue: 5, word_form: "頭打ち", reading: "あたまうち", sentence: "二つ目の<b>頭打ち</b>" },
    ]);
    expect(v.cards.map((c: Json) => [c.state, c.noteId])).toEqual([
      ["staged", "cx_n"],
      ["already_known", null],
    ]);
    const s = await call("POST", `/api/videos/${v.id}/save`, { body: { card_ids: v.cards.map((c: Json) => c.id) } });
    expect(s.status).toBe(200);
    expect(s.json.moved).toEqual([expect.objectContaining({ cardId: "cx_c", noteId: "cx_n" })]);
    expect(s.json.updated).toEqual([{ videoCardId: v.cards[1].id, noteId: "cx_n", cardId: "cx_c" }]);
    expect(s.json.cards.map((c: Json) => [c.state, c.noteId])).toEqual([
      ["moved", "cx_n"],
      ["added", "cx_n"],
    ]);
    // The moving card's content, written once.
    expect((await rows("SELECT sentence, version FROM notes WHERE id = 'cx_n'"))[0]).toEqual({ sentence: "一つ目の<b>頭打ち</b>", version: 2 });
    expect((await rows("SELECT COUNT(*) AS n FROM notes WHERE word_form = '頭打ち'"))[0].n).toBe(1);
  });

  it("a suspend (or unsuspend) between Save's read and its batch: 409, nothing written, and a retry decides afresh", async () => {
    const DB = proxy.env.DB;
    await DB.batch([
      DB.prepare(
        "INSERT INTO notes (id, word_form, reading, sentence, version, created_at, updated_at) VALUES ('cx_k','下火','したび','古い<b>下火</b>',1,0,0), ('cx_s','底値','そこね','古い<b>底値</b>',1,0,0)",
      ),
      DB.prepare(
        `INSERT INTO cards (id, note_id, deck_id, type, queue, due_day, interval_days, reps, version, updated_at) VALUES
          ('cx_kc','cx_k','d_main','review','review',400,10,5,1,0), ('cx_sc','cx_s','d_main','review','suspended',410,10,5,1,0)`,
      ),
    ]);
    const v = await publish("codexRace01", [
      { cue: 1, word_form: "下火", reading: "したび", sentence: "動画の<b>下火</b>" },
      { cue: 2, word_form: "底値", reading: "そこね", sentence: "動画の<b>底値</b>" },
    ]);
    const [k, sus] = v.cards;
    expect([k.suspended, sus.suspended]).toEqual([false, true]);

    // Read unsuspended, suspended in between: no update that leaves it suspended behind the learner's back.
    const d1 = racingDb(() => rows("UPDATE cards SET queue = 'suspended', version = version + 1 WHERE id = 'cx_kc'"));
    await expect(saveCards(d1, v.id, [k.id])).rejects.toThrow(/下火 \(note cx_k\) changed while saving/);
    expect((await rows("SELECT sentence, version FROM notes WHERE id = 'cx_k'"))[0]).toEqual({ sentence: "古い<b>下火</b>", version: 1 });
    expect((await rows("SELECT state FROM video_cards WHERE id = ?", k.id))[0].state).toBe("already_known");
    // The retry sees it suspended: updates and restores it.
    const r1 = await call("POST", `/api/videos/${v.id}/save`, { body: { card_ids: [k.id] } });
    expect(r1.json).toMatchObject({ restored: [k.id], updated: [{ videoCardId: k.id, noteId: "cx_k" }] });
    expect((await rows("SELECT queue, due_day FROM cards WHERE id = 'cx_kc'"))[0]).toEqual({ queue: "review", due_day: 400 });

    // Read suspended, unsuspended in between: 409 too, nothing written.
    const d2 = racingDb(() => rows("UPDATE cards SET queue = 'review', version = version + 1 WHERE id = 'cx_sc'"));
    await expect(saveCards(d2, v.id, [sus.id])).rejects.toThrow(/底値 \(note cx_s\) changed while saving/);
    expect((await rows("SELECT version FROM notes WHERE id = 'cx_s'"))[0].version).toBe(1);
    expect((await rows("SELECT queue, version FROM cards WHERE id = 'cx_sc'"))[0]).toEqual({ queue: "review", version: 2 });
    const r2 = await call("POST", `/api/videos/${v.id}/save`, { body: { card_ids: [sus.id] } });
    expect(r2.json).toMatchObject({ restored: [], updated: [{ videoCardId: sus.id, noteId: "cx_s" }] });
  });
});
