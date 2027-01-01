import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CRT, startD1, type D1Proxy } from "./support/d1";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import worker from "@/worker/index";
import { db } from "@/server/env";
import { buildMcpServer } from "@/server/mcp";
import { deleteRecording, MAX_RECORDING_BYTES } from "@/server/recordings";
import { dayNumber } from "@/lib/time";

// Shadowing end to end on an in-memory D1 + R2: upload a take through the Worker route, read it back on the
// Recordings API and /m/, then list, get and annotate it over MCP. The shadow queue must never write.
const TODAY = dayNumber(Date.now(), CRT);
const ORIGIN = "https://tango.test";
const WEBM = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, ...new Array(60).fill(7)]);
const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, ...new Array(40).fill(1)]);

let proxy: D1Proxy;
let client: Client;
let cookie = "";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
async function call(method: string, p: string, init: { body?: BodyInit; headers?: Record<string, string>; env?: CloudflareEnv } = {}) {
  const res = await worker.fetch(
    new Request(ORIGIN + p, { method, headers: { cookie, ...(method !== "GET" ? { origin: ORIGIN } : {}), ...init.headers }, body: init.body }) as unknown as Parameters<typeof worker.fetch>[0],
    init.env ?? proxy.env,
    proxy.ctx as unknown as ExecutionContext,
  );
  return { status: res.status, headers: res.headers, json: (await res.clone().json().catch(() => null)) as Json, res };
}
const upload = (q: Record<string, string | number>, body: Uint8Array<ArrayBuffer> = WEBM, type = "audio/webm;codecs=opus", headers: Record<string, string> = {}) =>
  call("POST", `/api/recordings?${new URLSearchParams(Object.entries({ note_id: "n_1", duration_ms: 2300, take: 1, speed: 0.85, mode: "overlap", source: "due", ...q }).map(([k, v]) => [k, String(v)]))}`, {
    body,
    headers: { "content-type": type, ...headers },
  });
async function mcp<T = Json>(name: string, args: Record<string, unknown>): Promise<T> {
  const r = await client.callTool({ name, arguments: args });
  const text = (r.content as { text: string }[])[0].text;
  if (r.isError) throw new Error(text);
  return JSON.parse(text) as T;
}
const rows = (q: string, ...b: unknown[]) => proxy.env.DB.prepare(q).bind(...b).all<Json>().then((r) => r.results);

beforeAll(async () => {
  proxy = await startD1();
  const DB = proxy.env.DB;
  const params = JSON.stringify([0.2172, 1.1771, 3.2602, 16.1507, 7.0114, 0.57, 2.0966, 0.0069, 1.5261, 0.112, 1.0178, 1.849, 0.1133, 0.3127, 2.2934, 0.2191, 3.0004, 0.7536, 0.3332, 0.1437, 0.2]);
  const now = Date.now();
  const pitch = JSON.stringify({ reading: "しぎん", morae: ["し", "ぎ", "ん"], accents: [0], source: "kanjium" });
  await DB.batch([
    DB.prepare("INSERT INTO settings VALUES ('crt_ms', ?)").bind(String(CRT)),
    DB.prepare("INSERT INTO deck_configs VALUES ('dc_1','c',10,9999,'[1,10]','[10]',0.85,?,36500,5,0)").bind(params),
    DB.prepare("INSERT INTO decks (id, name, config_id, position) VALUES ('d_a','A','dc_1',0)"),
    // n_1 due today with audio; n_2 failed yesterday with audio (not due); n_3 due but no audio; n_4 due, held for the AI.
    DB.prepare(
      `INSERT INTO notes (id, word_form, reading, sentence, sentence_audio_key, pitch_json, ai_instructions, created_at, updated_at) VALUES
       ('n_1','詩吟','しぎん','<b>詩吟</b>を習う','media/a1.mp3',?,'',0,0), ('n_2','気迫','きはく','気迫がある','media/a2.mp3',NULL,'',0,0),
       ('n_3','机','つくえ','机の上','',NULL,'',0,0), ('n_4','学校','がっこう','学校へ','media/a4.mp3',NULL,'fix it',0,0)`,
    ).bind(pitch),
    DB.prepare("UPDATE notes SET sentence_audio_key = NULL WHERE id = 'n_3'"),
    DB.prepare(
      `INSERT INTO cards (id, note_id, deck_id, type, queue, due_day, interval_days, reps, updated_at) VALUES
       ('c_1','n_1','d_a','review','review',?1,5,3,0), ('c_2','n_2','d_a','review','review',?2,1,4,0),
       ('c_3','n_3','d_a','review','review',?1,5,3,0), ('c_4','n_4','d_a','review','review',?1,5,3,0)`,
    ).bind(TODAY, TODAY + 3),
    DB.prepare("INSERT INTO reviews (id, card_id, kind, rating, reviewed_at, source) VALUES ('r_1','c_2','review',1,?,'web')").bind(now - 86_400_000),
  ]);
  await proxy.env.MEDIA.put("media/a1.mp3", "ID3", { httpMetadata: { contentType: "audio/mpeg" } });
  const login = await call("POST", "/api/login", { body: JSON.stringify({ password: "local-dev-password" }), headers: { "content-type": "application/json" } });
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

describe("shadow queue", () => {
  it("serves one note's card for Shadow again (any deck, sentence audio only), and writes nothing", async () => {
    // The pools themselves are in shadow.db.test.ts.
    const before = await rows("SELECT (SELECT COUNT(*) FROM reviews) AS r, (SELECT group_concat(version) FROM cards) AS v");
    const one = await call("GET", "/api/shadow/queue?note=n_1");
    expect(one.status).toBe(200);
    expect(one.json.cards.map((x: Json) => x.card.id)).toEqual(["c_1"]);
    expect(one.json.cards[0]).toMatchObject({ deckName: "A", kind: "fresh", note: { id: "n_1", wordForm: "詩吟", sentenceAudioUrl: "/m/media/a1.mp3" } });
    expect((await call("GET", "/api/shadow/queue?deck=d_x&note=n_2")).json.cards.map((x: Json) => x.card.id)).toEqual(["c_2"]);
    expect((await call("GET", "/api/shadow/queue?note=n_3")).json.cards).toEqual([]); // no audio
    expect((await call("GET", "/api/shadow/queue?pool=nope")).status).toBe(400);
    expect((await call("GET", "/api/shadow/queue", { headers: { cookie: "" } })).status).toBe(401);
    expect(await rows("SELECT (SELECT COUNT(*) FROM reviews) AS r, (SELECT group_concat(version) FROM cards) AS v")).toEqual(before);
  });
});

describe("recordings", () => {
  let id = "";

  it("uploads a take to rec/<ULID>.webm and serves it back to a session", async () => {
    const r = await upload({});
    expect(r.status).toBe(200);
    id = r.json.recording.id;
    expect(r.json.recording).toMatchObject({ noteId: "n_1", contentType: "audio/webm", bytes: WEBM.length, durationMs: 2300, take: 1, speed: 0.85, mode: "overlap", source: "due", status: "not_reviewed", feedbackTags: [], drill: false });
    expect(r.json.recording.url).toBe(`/m/rec/${id}.webm`);
    const obj = await proxy.env.MEDIA.get(`rec/${id}.webm`);
    expect(obj?.httpMetadata?.contentType).toBe("audio/webm");
    expect(new Uint8Array(await obj!.arrayBuffer())).toEqual(WEBM);
    const served = await call("GET", r.json.recording.url);
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("audio/webm");
    expect((await call("GET", r.json.recording.url, { headers: { cookie: "" } })).status).toBe(401);

    const mp4 = await upload({ take: 2, mode: "repeat", speed: 1, source: "failed" }, MP4, "audio/mp4");
    expect(mp4.json.recording).toMatchObject({ contentType: "audio/mp4", take: 2, mode: "repeat", speed: 1 });
    expect(mp4.json.recording.url).toMatch(/^\/m\/rec\/[0-9A-Z]{26}\.m4a$/);
  });

  it("refuses the wrong origin, no session, bad types, fake audio, oversize bodies and unknown notes", async () => {
    const count = async () => (await rows("SELECT COUNT(*) AS n FROM recordings"))[0].n;
    const n = await count();
    expect((await upload({}, WEBM, "audio/webm", { origin: "https://evil.test" })).status).toBe(403);
    expect((await upload({}, WEBM, "audio/webm", { cookie: "" })).status).toBe(401);
    expect((await upload({}, WEBM, "text/html")).status).toBe(415);
    expect((await upload({}, MP4, "audio/webm")).status).toBe(415);
    expect((await upload({}, new Uint8Array(MAX_RECORDING_BYTES + 1).fill(0x1a))).status).toBe(413);
    expect((await upload({ note_id: "nope" })).status).toBe(404);
    expect((await upload({ speed: 2 })).json.error).toMatch(/speed/);
    expect((await upload({ mode: "loud" })).status).toBe(400);
    expect(await count()).toBe(n);
    const listed = await proxy.env.MEDIA.list({ prefix: "rec/" });
    expect(listed.objects.length).toBe(n);
  });

  it("lists and reads takes for the Recordings page", async () => {
    const list = await call("GET", "/api/recordings");
    expect(list.json.recordings).toHaveLength(2);
    expect(list.json.recordings[1]).toMatchObject({ id, note: { wordForm: "詩吟", reading: "しぎん", sentenceText: "詩吟を習う" } });
    expect((await call("GET", "/api/recordings?status=flagged")).json.recordings).toEqual([]);
    expect((await call("GET", "/api/recordings?status=bad")).status).toBe(400);
    const one = await call("GET", `/api/recordings/${id}`);
    expect(one.json).toMatchObject({ recording: { id }, note: { id: "n_1", sentenceAudioUrl: "/m/media/a1.mp3" }, card: { id: "c_1", deckId: "d_a" } });
    expect(one.json.takes).toHaveLength(2);
    expect((await call("GET", "/api/recordings/nope")).status).toBe(404);
  });

  it("MCP: list_recordings, get_recording with presigned URLs, save_recording_feedback", async () => {
    const all = await mcp("list_recordings", {});
    expect(all.count).toBe(2);
    expect(all.results[1]).toMatchObject({ id, note_id: "n_1", word_form: "詩吟", reading: "しぎん", sentence: "詩吟を習う", status: "not_reviewed", feedback: null, speed: 0.85, mode: "overlap" });
    expect((await mcp("list_recordings", { since: "2999-01-01" })).count).toBe(0);
    expect((await mcp("list_recordings", { since: new Date(Date.now() - 60_000).toISOString(), note_id: "n_1", status: "not_reviewed" })).count).toBe(2);

    const g = await mcp("get_recording", { id });
    expect(g.take_audio).toMatchObject({ key: `rec/${id}.webm`, content_type: "audio/webm", expires_in_secs: 900 });
    const url = new URL(g.take_audio.download_url);
    expect(url.pathname).toBe(`/tango-media/rec/${id}.webm`);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("900");
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    expect(g.native_audio.key).toBe("media/a1.mp3");
    expect(new URL(g.native_audio.download_url).pathname).toBe("/tango-media/media/a1.mp3");
    expect(g.note).toMatchObject({ id: "n_1", card_id: "c_1", reading: "しぎん", sentence_text: "詩吟を習う", pitch: { accents: [0], patterns: ["heiban"] } });
    expect(g.earlier_takes).toEqual([]);
    expect(g.later_takes).toHaveLength(1);

    const saved = await mcp("save_recording_feedback", { id, text: "Pitch drops too early on 詩吟; keep it flat.", tags: ["pitch", "timing", "pitch"], drill: true });
    expect(saved).toMatchObject({ id, status: "flagged", feedback: { tags: ["pitch", "timing"], drill: true } });
    expect((await mcp("list_recordings", { status: "flagged" })).results.map((r: Json) => r.id)).toEqual([id]);
    expect((await mcp("list_recordings", { status: "not_reviewed" })).count).toBe(1);
    expect((await call("GET", `/api/recordings/${id}`)).json.recording).toMatchObject({ status: "flagged", feedbackText: expect.stringContaining("flat"), feedbackTags: ["pitch", "timing"], drill: true });
    // A flagged take brings the sentence back on Revisit the next day.
    const [revisit] = (await call("GET", "/api/shadow/queue?note=n_1")).json.cards;
    expect(revisit).toMatchObject({ kind: "revisit", history: { times: 2, flagged: true, feedbackText: "" } });

    await expect(mcp("save_recording_feedback", { id, text: "x", tags: ["accent"], drill: false })).rejects.toThrow(/validation/i);
    await expect(mcp("save_recording_feedback", { id: "nope", text: "x", tags: [], drill: false })).rejects.toThrow(/No recording nope/);
    await expect(mcp("get_recording", { id: "nope" })).rejects.toThrow(/No recording nope/);
    // The take itself is untouched; both handled writes were logged (validation errors never reach the handler).
    const [row] = await rows("SELECT key, bytes, duration_ms, reviewed_at FROM recordings WHERE id = ?", id);
    expect(row).toMatchObject({ key: `rec/${id}.webm`, bytes: WEBM.length, duration_ms: 2300 });
    expect(row.reviewed_at).toBeGreaterThan(0);
    expect((await rows("SELECT COUNT(*) AS n FROM mcp_log WHERE tool = 'save_recording_feedback'"))[0].n).toBe(2);
  });
});

describe("deleting a take", () => {
  const keyOf = async (id: string) => (await rows("SELECT key FROM recordings WHERE id = ?", id))[0]?.key as string | undefined;
  const stored = async (key: string) => (await proxy.env.MEDIA.get(key)) !== null;
  // Everything on the card a take delete must leave alone: the card's scheduling, its review history, the note's mark.
  const cardState = () =>
    rows(
      `SELECT (SELECT json_group_array(json_object('id', id, 'type', type, 'queue', queue, 'due', due_day, 'ivl', interval_days, 'reps', reps, 'v', version)) FROM cards) AS cards,
              (SELECT json_group_array(json_object('id', id, 'card', card_id, 'rating', rating, 'at', reviewed_at)) FROM reviews) AS reviews,
              (SELECT json_group_array(json_object('note', note_id, 'kind', kind)) FROM shadow_marks) AS marks`,
    );
  const takesOf = async (noteId: string) => (await rows("SELECT id, take, key FROM recordings WHERE note_id = ? ORDER BY created_at", noteId)) as { id: string; take: number; key: string }[];

  beforeAll(async () => {
    await proxy.env.DB.prepare("INSERT INTO shadow_marks (note_id, kind, until_at, created_at) VALUES ('n_2', 'too_hard', NULL, 0)").run();
  });

  it("DELETE /api/recordings/:id: 401 signed out, 403 cross-origin, then removes only that take's row and audio; 404 after", async () => {
    const takes = [];
    for (const take of [1, 2, 3]) takes.push((await upload({ note_id: "n_2", take, mode: "repeat", speed: 1, source: "review" })).json.recording);
    const [t1, t2, t3] = takes;
    const key2 = (await keyOf(t2.id))!;
    const before = await cardState();
    const othersBefore = await rows("SELECT * FROM recordings WHERE id != ? ORDER BY id", t2.id);

    expect((await call("DELETE", `/api/recordings/${t2.id}`, { headers: { cookie: "" } })).status).toBe(401);
    expect((await call("DELETE", `/api/recordings/${t2.id}`, { headers: { origin: "https://evil.test" } })).status).toBe(403);
    expect((await call("DELETE", `/api/recordings/${t2.id}`, { headers: { origin: "" } })).status).toBe(403);
    expect(await keyOf(t2.id)).toBe(key2);
    expect(await stored(key2)).toBe(true);

    const del = await call("DELETE", `/api/recordings/${t2.id}`);
    expect(del.status).toBe(200);
    expect(del.json).toEqual({ ok: true, id: t2.id });
    expect(await keyOf(t2.id)).toBeUndefined();
    expect(await stored(key2)).toBe(false);
    expect((await call("GET", `/m/${key2}`)).status).toBe(404);
    expect((await call("GET", `/api/recordings/${t2.id}`)).status).toBe(404);

    // The other takes (this note's and every other note's) are as they were, numbers included (1 and 3: a gap), with audio.
    expect(await rows("SELECT * FROM recordings ORDER BY id")).toEqual(othersBefore);
    expect((await takesOf("n_2")).map((t) => [t.id, t.take])).toEqual([
      [t1.id, 1],
      [t3.id, 3],
    ]);
    for (const t of await takesOf("n_2")) expect(await stored(t.key)).toBe(true);
    expect((await call("GET", `/api/recordings/${t1.id}`)).json.takes.map((t: Json) => t.id)).toEqual([t3.id, t1.id]);
    // Nothing else on the card: scheduling, review history, shadow mark.
    expect(await cardState()).toEqual(before);

    const again = await call("DELETE", `/api/recordings/${t2.id}`);
    expect(again.status).toBe(404);
    expect(again.json.error).toMatch(/No recording/);
    expect((await call("DELETE", "/api/recordings/01NOSUCHTAKE")).status).toBe(404);
  });

  it("a failed audio delete keeps the whole take (503, logged) and a retry by id then deletes it", async () => {
    const t = (await upload({ note_id: "n_2", take: 5, mode: "repeat", speed: 1, source: "review" })).json.recording;
    const key = (await keyOf(t.id))!;
    const media = proxy.env.MEDIA;
    const broken = { ...proxy.env, MEDIA: { get: (k: string) => media.get(k), delete: () => Promise.reject(new Error("R2 down")) } } as unknown as CloudflareEnv;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const del = await call("DELETE", `/api/recordings/${t.id}`, { env: broken });
      expect(del.status).toBe(503);
      expect(del.json.error).toMatch(/take is kept, try again/);
      expect(errors).toHaveBeenCalledWith("recording audio not deleted, take kept", key, expect.any(Error));
    } finally {
      errors.mockRestore();
    }
    // Nothing half-done: the row and its audio are both still there.
    expect(await keyOf(t.id)).toBe(key);
    expect(await stored(key)).toBe(true);

    // Retry by id once R2 is back: row and audio go.
    const retry = await call("DELETE", `/api/recordings/${t.id}`);
    expect(retry.status).toBe(200);
    expect(await keyOf(t.id)).toBeUndefined();
    expect(await stored(key)).toBe(false);
  });

  it("a retry after a half-done delete (audio already gone, row left) completes", async () => {
    const t = (await upload({ note_id: "n_2", take: 8, mode: "repeat", speed: 1, source: "review" })).json.recording;
    const key = (await keyOf(t.id))!;
    await proxy.env.MEDIA.delete(key);
    const del = await call("DELETE", `/api/recordings/${t.id}`);
    expect(del.status).toBe(200);
    expect(await keyOf(t.id)).toBeUndefined();
  });

  it("deleteRecording returns the row, or null for an unknown id", async () => {
    const t = (await upload({ note_id: "n_2", take: 6, mode: "repeat", speed: 1, source: "review" })).json.recording;
    expect(await deleteRecording(db(), "nope")).toBeNull();
    expect((await deleteRecording(db(), t.id))?.id).toBe(t.id);
    expect(await deleteRecording(db(), t.id)).toBeNull();
  });

  it("MCP delete_recording: deletes the row and audio, leaves the rest, logs the call; unknown id is an error", async () => {
    const t = (await upload({ note_id: "n_1", take: 7, mode: "repeat", speed: 1, source: "review" })).json.recording;
    const key = (await keyOf(t.id))!;
    const before = await cardState();
    const others = await rows("SELECT * FROM recordings WHERE id != ? ORDER BY id", t.id);
    const r = await mcp("delete_recording", { id: t.id });
    expect(r).toMatchObject({ deleted: true, id: t.id, note_id: "n_1", take: 7, audio_key: key });
    expect(await keyOf(t.id)).toBeUndefined();
    expect(await stored(key)).toBe(false);
    expect(await rows("SELECT * FROM recordings ORDER BY id")).toEqual(others);
    expect(await cardState()).toEqual(before);
    await expect(mcp("delete_recording", { id: t.id })).rejects.toThrow(/No recording/);
    const logged = (await rows("SELECT result_summary FROM mcp_log WHERE tool = 'delete_recording'")).map((x: Json) => x.result_summary as string);
    expect(logged).toHaveLength(2);
    expect(logged).toEqual(expect.arrayContaining([expect.stringContaining(t.id), expect.stringMatching(/^error: No recording/)]));
    const { tools } = await client.listTools();
    expect(tools.find((x) => x.name === "delete_recording")?.annotations).toMatchObject({ destructiveHint: true, readOnlyHint: false });
  });
});
