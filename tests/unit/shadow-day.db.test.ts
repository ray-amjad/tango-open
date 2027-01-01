import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import worker from "@/worker/index";
import { db } from "@/server/env";
import { buildMcpServer } from "@/server/mcp";
import { hashPassword } from "@/server/crypto";
import { getDay, markDone, setDay, today } from "@/server/shadowDay";
import { listTakes } from "@/server/takes";
import { loadSettings } from "@/server/study";
import { DAY_MS, dayNumber, dayStartMs } from "@/lib/time";
import { CRT, startD1, type D1Proxy } from "./support/d1";

const ORIGIN = "https://tango.test";
const PASSWORD = ["local", "dev", "password"].join("-");
const now = dayStartMs(dayNumber(Date.now(), CRT), CRT) + 60_000;
const day = dayNumber(now, CRT);
let proxy: D1Proxy;
let cookie: string;
let client: Client;
const D = () => proxy.env.DB;
const rows = (q: string, ...args: unknown[]) => D().prepare(q).bind(...args).all<Record<string, unknown>>().then((r) => r.results);
const card = (noteId: string, why: "new" | "again" = "new", reason = "Try this sentence.") => ({ kind: "card" as const, noteId, why, reason });

async function call(method: string, path: string, body?: unknown) {
  const res = await worker.fetch(new Request(ORIGIN + path, { method, headers: { cookie, ...(method === "GET" ? {} : { origin: ORIGIN }), ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) }) as unknown as Parameters<typeof worker.fetch>[0], proxy.env, proxy.ctx as unknown as ExecutionContext);
  return { status: res.status, json: await res.json() as { [key: string]: unknown }, cookie: res.headers.get("set-cookie") };
}

beforeAll(async () => {
  proxy = await startD1();
  (proxy.env as { APP_PASSWORD_HASH: string; SESSION_SECRET: string }).APP_PASSWORD_HASH = await hashPassword(PASSWORD, 1000);
  (proxy.env as { SESSION_SECRET: string }).SESSION_SECRET = "shadow-day-unit-secret";
  const q = D();
  const params = JSON.stringify([0.2172, 1.1771, 3.2602, 16.1507, 7.0114, 0.57, 2.0966, 0.0069, 1.5261, 0.112, 1.0178, 1.849, 0.1133, 0.3127, 2.2934, 0.2191, 3.0004, 0.7536, 0.3332, 0.1437, 0.2]);
  await q.batch([
    q.prepare("INSERT INTO settings VALUES ('crt_ms', ?)").bind(String(CRT)),
    q.prepare("INSERT INTO deck_configs VALUES ('dc','c',10,9999,'[1,10]','[10]',0.85,?,36500,5,0)").bind(params),
    q.prepare("INSERT INTO decks (id,name,config_id,position) VALUES ('deck','Core','dc',0)"),
    ...Array.from({ length: 14 }, (_, i) => [
      q.prepare("INSERT INTO notes (id,word_form,reading,sentence,sentence_audio_key,created_at,updated_at) VALUES (?,?,?,?,?,0,0)").bind(`n${i}`, `語${i}`, "ご", `<b>文${i}</b>です`, `media/n${i}.mp3`),
      q.prepare("INSERT INTO cards (id,note_id,deck_id,type,queue,due_day,interval_days,reps,updated_at) VALUES (?,?, 'deck','review','review',?,10,3,0)").bind(`c${i}`, `n${i}`, day + 1),
    ]).flat(),
    q.prepare("INSERT INTO books (id,slug,title,audio_path) VALUES (1,'book','Book title','books/book')"),
    q.prepare("INSERT INTO tracks (id,book_id,sort_index,filename,title,duration_ms,audio_key,file_rel_path) VALUES (2,1,0,'a.mp3','A',3000,'book.mp3','a.mp3')"),
    q.prepare("INSERT INTO sentences (id,track_id,sentence_index,text,start_ms,end_ms) VALUES (3,2,0,'本の文',100,900)"),
    q.prepare("INSERT INTO videos (id,youtube_id,title,duration_s,difficulty,video_key,help_json,transcript_json,created_at,updated_at) VALUES ('v1','12345678901','Video title',10,'easy','video/v1/test.mp4','{}',?,0,0)").bind(JSON.stringify({ cues: [{ i: 0, start: 1, end: 2, text: "映像の文", speaker: null }] })),
  ]);
  const login = await call("POST", "/api/login", { password: PASSWORD });
  cookie = login.cookie!.split(";")[0];
  const server = buildMcpServer(db, ORIGIN);
  client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
}, 60_000);
afterAll(async () => { await client?.close(); await proxy?.dispose(); });

async function clear() { await D().batch([D().prepare("DELETE FROM shadow_days"), D().prepare("DELETE FROM shadow_day_notes"), D().prepare("DELETE FROM recordings"), D().prepare("DELETE FROM shadowing_recordings")]); }
const sqlTime = (at: number) => new Date(at).toISOString().slice(0, 19).replace("T", " ");
const mcpResult = (r: Awaited<ReturnType<Client["callTool"]>>) => JSON.parse((r.content as { text: string }[])[0].text);

// These DB cases exercise behavior that did not exist before shadow_days and shadowDaily.
describe("daily shadowing", () => {
  it("accepts a note alone after done, but refuses note plus locked items without writing", async () => {
    await clear();
    const s = await loadSettings(db());
    const first = await setDay(db(), s, { items: [{ ...card("n0"), focus: "  vowels  " }] }, now);
    expect(first.items[0].focus).toBe("vowels");
    await markDone(db(), first.items[0].id, true, now);
    await expect(setDay(db(), s, { items: [card("n1")], note: "Should not save" }, now)).rejects.toThrow(/after a sentence is done/);
    expect((await getDay(db(), s, day)).note).toBeNull();
    expect((await setDay(db(), s, { note: "  Slow down.  " }, now)).note).toBe("Slow down.");
    expect((await getDay(db(), s, day)).items[0].id).toBe(first.items[0].id);
    await expect(setDay(db(), s, { note: "   " }, now)).rejects.toThrow(/note must/);
    await expect(setDay(db(), s, { items: [{ ...card("n1"), focus: " " }] }, now)).rejects.toThrow(/focus must/);
  });

  it("carries focus forward", async () => {
    await clear();
    const s = await loadSettings(db());
    await setDay(db(), s, { items: [{ ...card("n2", "again"), focus: "  rhythm " }] }, now);
    expect((await today(db(), s, now + DAY_MS)).items.find((x) => x.noteId === "n2")?.focus).toBe("rhythm");
  });

  it("a take of a book sentence says it is done, without a tick: shown, not carried, and the day is locked", async () => {
    await clear();
    const s = await loadSettings(db());
    const [b] = await rows("SELECT id, track_id, start_ms, end_ms FROM sentences LIMIT 1") as { id: number; track_id: number; start_ms: number; end_ms: number }[];
    await setDay(db(), s, { items: [{ kind: "book", trackId: b.track_id, sentenceId: b.id, why: "new", reason: "Long" }, card("n1")] }, now);
    expect((await getDay(db(), s, day)).items.map((x) => x.done)).toEqual([false, false]);
    await D().prepare("INSERT INTO shadowing_recordings (id,track_id,sentence_start_ms,sentence_end_ms,sentence_text,take_number,r2_key,mime_type,size_bytes,duration_ms,created_at) VALUES ('b1',?,?,?,'本の文',1,'shadowing/b1.webm','audio/webm',1,100,?)")
      .bind(b.track_id, b.start_ms, b.end_ms, sqlTime(now)).run();
    expect((await getDay(db(), s, day)).items.map((x) => x.done)).toEqual([true, false]);
    await expect(setDay(db(), s, { items: [card("n2")] }, now)).rejects.toThrow(/after a sentence is done/);
    const next = (await today(db(), s, now + DAY_MS)).items;
    expect(next.some((x) => x.kind === "book")).toBe(false);
    expect(next.some((x) => x.noteId === "n1")).toBe(true);
  });

  it("still reads video rows saved before video was removed from the setter", async () => {
    await clear();
    const s = await loadSettings(db());
    await D().prepare("INSERT INTO shadow_days (day,position,kind,video_id,cue,why,reason,picked_by,created_at) VALUES (?,0,'video','v1',0,'new','Hear','agent',?)").bind(day, now).run();
    expect((await getDay(db(), s, day)).items[0]).toMatchObject({ kind: "video", text: "映像の文", focus: null });
    expect((await client.callTool({ name: "set_shadow_day", arguments: { items: [{ kind: "video", videoId: "v1", cue: 0, why: "new", reason: "Hear" }] } })).isError).toBe(true);
  });

  it("chooses the latest prior Tango day across 04:00 and mixes card and book takes", async () => {
    await clear();
    const s = await loadSettings(db());
    const boundary = dayStartMs(day, CRT);
    const cardAt = boundary - 1_000;
    const bookAt = boundary - 2_000;
    await D().batch([
      D().prepare("INSERT INTO recordings (id,note_id,key,content_type,bytes,duration_ms,take,speed,mode,source,created_at) VALUES ('last-card','n0','rec/last-card.webm','audio/webm',1,100,1,1,'repeat','review',?)").bind(cardAt),
      D().prepare("INSERT INTO shadowing_recordings (id,track_id,sentence_start_ms,sentence_end_ms,sentence_text,take_number,r2_key,mime_type,size_bytes,duration_ms,created_at) VALUES ('last-book',2,100,900,'本の文',1,'shadowing/last-book.webm','audio/webm',1,100,?)").bind(sqlTime(bookAt)),
    ]);
    const last = (await getDay(db(), s, day)).last;
    expect(last).toMatchObject({ daysAgo: 1, takes: [{ kind: "book", id: "last-book", native: { url: "/api/listen/audio/2", startMs: 100, endMs: 900 } }, { kind: "card", id: "last-card", native: { url: "/m/media/n0.mp3" } }] });
    expect((await getDay(db(), s, day + 7)).last).toBeNull();
  });

  it("saves book feedback and shows it in the daily answer, MCP list, and takes", async () => {
    await clear();
    const s = await loadSettings(db());
    const at = dayStartMs(day, CRT) - 1_000;
    await D().prepare("INSERT INTO shadowing_recordings (id,track_id,sentence_start_ms,sentence_end_ms,sentence_text,take_number,r2_key,mime_type,size_bytes,duration_ms,created_at) VALUES ('feedback-book',2,100,900,'本の文',1,'shadowing/feedback-book.webm','audio/webm',1,100,?)").bind(sqlTime(at)).run();
    const saved = await client.callTool({ name: "save_recording_feedback", arguments: { id: "feedback-book", text: "Better timing", tags: ["timing"], drill: true } });
    expect(mcpResult(saved)).toMatchObject({ status: "flagged", feedback: { text: "Better timing", tags: ["timing"] } });
    expect((await today(db(), s, now)).last?.takes[0]).toMatchObject({ status: "flagged", feedback: "Better timing" });
    const listed = mcpResult(await client.callTool({ name: "list_recordings", arguments: { kind: "book", status: "flagged", limit: 10 } }));
    expect(listed.results[0]).toMatchObject({ id: "feedback-book", book_title: "Book title", take_audio: { bucket: "tango-audiobooks", key: "shadowing/feedback-book.webm" }, native_audio: { bucket: "tango-audiobooks", key: "book.mp3" } });
    expect(mcpResult(await client.callTool({ name: "list_recordings", arguments: { kind: "book", since: new Date(at + 1_000).toISOString(), limit: 1 } })).count).toBe(0);
    expect((await listTakes({ show: "flagged", limit: 10 })).takes[0]).toMatchObject({ id: "feedback-book", status: "flagged" });
    expect((await client.callTool({ name: "list_recordings", arguments: { kind: "book", note_id: "n0" } })).isError).toBe(true);
  });
  it("is off by default, while MCP can prepare a day unseen", async () => {
    await clear();
    expect((await loadSettings(db())).shadowDaily).toBe(false);
    expect((await call("GET", "/api/shadow/today")).status).toBe(404);
    expect((await call("PUT", "/api/shadow/today/1", { done: true })).status).toBe(404);
    const r = await client.callTool({ name: "set_shadow_day", arguments: { items: [card("n0")] } });
    expect(r.isError).toBeFalsy();
    const read = await client.callTool({ name: "get_shadow_day", arguments: {} });
    expect(JSON.parse((read.content as { text: string }[])[0].text).items).toHaveLength(1);
    expect((await call("GET", "/api/shadow/today")).status).toBe(404);
  });

  it("fills ten once, returns the same ids, and excludes duplicate notes", async () => {
    await clear();
    const s = await loadSettings(db());
    const [a, b] = await Promise.all([today(db(), s, now), today(db(), s, now)]);
    expect(a.items).toHaveLength(10);
    expect(b.items.map((x) => x.id)).toEqual(a.items.map((x) => x.id));
    expect(new Set(a.items.map((x) => x.noteId)).size).toBe(10);
    expect(await rows("SELECT COUNT(*) AS n FROM shadow_days WHERE day = ?", day)).toMatchObject([{ n: 10 }]);
    expect(a.items[0]).toMatchObject({ kind: "card", source: "Core" });
    expect(a.items[0].nativeAudioUrl).toMatch(/^\/m\/media\/n\d+\.mp3$/);
  });

  it("validates sources and reasons, replaces atomically, and preserves a done day", async () => {
    await clear();
    const s = await loadSettings(db());
    const initial = await setDay(db(), s, { items: [card("n0")] }, now);
    await expect(setDay(db(), s, { items: [card("n1"), card("missing")] }, now)).rejects.toThrow();
    expect((await getDay(db(), s, day)).items.map((x) => x.noteId)).toEqual(["n0"]);
    for (const bad of [
      [card("n0"), card("n0")],
      [card("n0", "new", "   ")],
      [{ kind: "book" as const, trackId: 2, sentenceId: 999, why: "new" as const, reason: "x" }],
    ]) await expect(setDay(db(), s, { items: bad }, now)).rejects.toThrow();
    await D().prepare("UPDATE notes SET sentence_audio_key = NULL WHERE id = 'n13'").run();
    await expect(setDay(db(), s, { items: [card("n13")] }, now)).rejects.toThrow(/No shadowable card/);
    await D().prepare("UPDATE notes SET sentence_audio_key = 'media/n13.mp3' WHERE id = 'n13'").run();
    await D().prepare("UPDATE cards SET queue = 'suspended' WHERE id = 'c13'").run();
    await expect(setDay(db(), s, { items: [card("n13")] }, now)).rejects.toThrow(/No shadowable card/);
    await D().prepare("UPDATE cards SET queue = 'review' WHERE id = 'c13'").run();
    await expect(setDay(db(), s, { day: day - 1, items: [card("n0")] }, now)).rejects.toThrow();
    await expect(setDay(db(), s, { day: day + 2, items: [card("n0")] }, now)).rejects.toThrow();
    const mixed = await setDay(db(), s, { items: [card("n1"), { kind: "book", trackId: 2, sentenceId: 3, why: "new", reason: "Read" }] }, now);
    expect(mixed.items).toHaveLength(2);
    expect(mixed.items[1]).toMatchObject({ text: "本の文", audioUrl: "/api/listen/audio/2", startMs: 100 });
    await markDone(db(), mixed.items[0].id, true, now);
    await expect(setDay(db(), s, { items: [card("n2")] }, now)).rejects.toThrow(/after a sentence is done/);
    expect((await getDay(db(), s, day)).items).toHaveLength(2);
    expect(initial.items[0].id).not.toBe(mixed.items[0].id);
  });

  it("treats a take on that day as done and uses the collection day boundary", async () => {
    await clear();
    const s = await loadSettings(db());
    await setDay(db(), s, { items: [card("n0")] }, now);
    const take = (id: string, at: number) => D().prepare("INSERT INTO recordings (id,note_id,key,content_type,bytes,duration_ms,take,speed,mode,source,created_at) VALUES (?,'n0',?,'audio/webm',1,100,1,1,'repeat','review',?)").bind(id, `rec/${id}.webm`, at).run();
    await take("before", dayStartMs(day, CRT) - 1);
    expect((await getDay(db(), s, day)).items[0].done).toBe(false);
    await take("at", dayStartMs(day, CRT));
    expect((await getDay(db(), s, day)).items[0].done).toBe(true);
    await expect(setDay(db(), s, { items: [card("n1")] }, now)).rejects.toThrow(/after a sentence is done/);
    expect(dayNumber(dayStartMs(day + 1, CRT) - 1, CRT)).toBe(day);
    expect(dayNumber(dayStartMs(day + 1, CRT), CRT)).toBe(day + 1);
    const tomorrow = await setDay(db(), s, { day: day + 1, items: [card("n0")] }, now);
    expect(tomorrow.items[0].done).toBe(false);
    expect((await today(db(), s, dayStartMs(day + 1, CRT) - 1)).day).toBe(day);
    expect((await today(db(), s, dayStartMs(day + 1, CRT))).day).toBe(day + 1);
    await D().prepare("DELETE FROM shadow_days WHERE day = ?").bind(day + 1).run();
    const carried = await today(db(), s, dayStartMs(day + 1, CRT));
    expect(carried.items.find((x) => x.noteId === "n0")?.carried ?? 0).toBe(0);
  });

  it("carries unfinished entries in order and drops new ones after three carries", async () => {
    await clear();
    const s = await loadSettings(db());
    const old = await setDay(db(), s, { items: [card("n3", "new"), card("n4", "again"), card("n5", "new")] }, now);
    await markDone(db(), old.items[2].id, true, now);
    for (let n = 1; n <= 4; n++) {
      const result = await today(db(), s, now + n * DAY_MS);
      expect(result.items.some((x) => x.noteId === "n4")).toBe(true);
      expect(result.items.some((x) => x.noteId === "n3")).toBe(n <= 3);
      expect(new Set(result.items.map((x) => `${x.kind}:${x.noteId ?? x.sentenceId ?? x.cue}`)).size).toBe(result.items.length);
    }
  });

  it("counts days they did not open Tango as skipped", async () => {
    await clear();
    const s = await loadSettings(db());
    await setDay(db(), s, { items: [card("n3", "new"), card("n4", "again")] }, now);
    const later = await today(db(), s, now + 4 * DAY_MS);
    expect(later.items[0]).toMatchObject({ noteId: "n4", carried: 4 });
    expect(later.items.some((x) => x.noteId === "n3")).toBe(false);
  });

  it("does not carry a sentence they marked, or recorded after its day", async () => {
    await clear();
    const s = await loadSettings(db());
    await setDay(db(), s, { items: [card("n6", "again"), card("n7", "again"), card("n8", "again")] }, now);
    await D().prepare("INSERT INTO shadow_marks (note_id,kind,until_at,created_at) VALUES ('n6','never',NULL,?)").bind(now).run();
    await D().prepare("INSERT INTO recordings (id,note_id,key,content_type,bytes,duration_ms,take,speed,mode,source,created_at) VALUES ('later','n7','later','audio/webm',1,100,1,1,'repeat','review',?)").bind(now + DAY_MS).run();
    const next = await today(db(), s, now + 2 * DAY_MS);
    await D().batch([D().prepare("DELETE FROM shadow_marks"), D().prepare("DELETE FROM recordings WHERE id = 'later'")]);
    expect(next.items[0]).toMatchObject({ noteId: "n8", carried: 2 });
    expect(next.items.some((x) => x.noteId === "n6" || (x.noteId === "n7" && x.carried > 0))).toBe(false);
  });

  it("keeps the count when an agent sends an open sentence again, and a list can be finished just after the rollover", async () => {
    await clear();
    const s = await loadSettings(db());
    const first = await setDay(db(), s, { items: [card("n6"), card("n7")] }, now);
    const next = await setDay(db(), s, { day: day + 1, items: [card("n6"), card("n8")] }, now);
    expect(next.items.map((x) => x.carried)).toEqual([1, 0]);
    await markDone(db(), first.items[0].id, true, now); // tomorrow's prepared list stays untouched
    expect((await getDay(db(), s, day + 1)).items.map((x) => x.done)).toEqual([false, false]);
    await markDone(db(), first.items[1].id, true, dayStartMs(day + 1, CRT) + 1000);
    expect((await getDay(db(), s, day)).items[1].done).toBe(true);
    await markDone(db(), first.items[0].id, true, dayStartMs(day + 1, CRT) + 1000);
    expect((await getDay(db(), s, day + 1)).items.map((x) => x.done)).toEqual([true, false]);
    await expect(markDone(db(), first.items[0].id, true, dayStartMs(day + 2, CRT))).rejects.toThrow(/No shadow day item/);
  });

  it("a book sentence stays the same one when its transcript is put again under other ids", async () => {
    await clear();
    const s = await loadSettings(db());
    await setDay(db(), s, { items: [{ kind: "book", trackId: 2, sentenceId: 3, why: "new", reason: "Read" }] }, now);
    await D().batch([D().prepare("DELETE FROM sentences"), D().prepare("INSERT INTO sentences (id,track_id,sentence_index,text,start_ms,end_ms) VALUES (3,2,0,'はじめ',0,90),(4,2,1,'本の文',100,900)")]);
    const read = await getDay(db(), s, day);
    await D().batch([D().prepare("DELETE FROM sentences"), D().prepare("INSERT INTO sentences (id,track_id,sentence_index,text,start_ms,end_ms) VALUES (3,2,0,'本の文',100,900)")]);
    expect(read.items[0]).toMatchObject({ text: "本の文", sentenceId: 4 });
  });

  it("two first reads never mix, also when there are fewer than ten sentences", async () => {
    await clear();
    const s = await loadSettings(db());
    await D().prepare("UPDATE cards SET queue = 'suspended' WHERE id NOT IN ('c1','c2','c3','c4')").run();
    const [a, b] = await Promise.all([today(db(), s, now), today(db(), s, now)]);
    await D().prepare("UPDATE cards SET queue = 'review'").run();
    expect(a.items.map((x) => x.id)).toEqual(b.items.map((x) => x.id));
    expect(new Set(a.items.map((x) => x.noteId)).size).toBe(4);
    expect(a.items).toHaveLength(4);
  });

  it("omits sources removed after the day was picked", async () => {
    await clear();
    const s = await loadSettings(db());
    await setDay(db(), s, { items: [card("n0"), { kind: "book", trackId: 2, sentenceId: 3, why: "new", reason: "Read" }] }, now);
    await D().batch([
      D().prepare("UPDATE notes SET deleted_at = ? WHERE id = 'n0'").bind(now),
      D().prepare("DELETE FROM sentences WHERE id = 3"),
      D().prepare("DELETE FROM videos WHERE id = 'v1'"),
    ]);
    expect((await getDay(db(), s, day)).items).toEqual([]);
    await D().batch([
      D().prepare("UPDATE notes SET deleted_at = NULL WHERE id = 'n0'"),
      D().prepare("INSERT INTO sentences (id,track_id,sentence_index,text,start_ms,end_ms) VALUES (3,2,0,'本の文',100,900)"),
      D().prepare("INSERT INTO videos (id,youtube_id,title,duration_s,difficulty,video_key,help_json,transcript_json,created_at,updated_at) VALUES ('v1','12345678901','Video title',10,'easy','video/v1/test.mp4','{}',?,0,0)").bind(JSON.stringify({ cues: [{ i: 0, start: 1, end: 2, text: "映像の文", speaker: null }] })),
    ]);
  });

  it("returns 200 through the route when enabled and can mark and clear done", async () => {
    await clear();
    expect((await call("PATCH", "/api/settings", { shadowDaily: true })).status).toBe(200);
    expect((await call("GET", "/api/me")).json.settings).toMatchObject({ shadowDaily: true });
    const list = await call("GET", "/api/shadow/today");
    expect(list.status).toBe(200);
    const first = (list.json.items as { id: number }[])[0];
    expect((await call("PUT", `/api/shadow/today/${first.id}`, { done: true })).status).toBe(200);
    expect(((await call("GET", "/api/shadow/today")).json.items as { done: boolean }[])[0].done).toBe(true);
    expect((await call("PUT", `/api/shadow/today/${first.id}`, { done: false })).json).toMatchObject({ done: false });
    expect((await call("PATCH", "/api/settings", { shadowDaily: false })).status).toBe(200);
  });
});
