import { createECDH, createHash, webcrypto } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import worker from "@/worker/index";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { HeardSpan } from "@/lib/heard";
import { retireHeardBook, saveHeard } from "@/server/heard";
import { db } from "@/server/env";
import { buildMcpServer } from "@/server/mcp";
import { reminderView, sendDueReminder, setReminder } from "@/server/reminder";
import { saveProgress } from "@/server/listen/books";
import { CRT, startD1, type D1Proxy } from "./support/d1";

// Listening heartbeats in and out (POST /api/heard, MCP list_heard), a place saved without signal, and the daily reminder.
let proxy: D1Proxy;
let client: Client;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const heard = async (args: Record<string, unknown>): Promise<Json> => {
  const r = await client.callTool({ name: "list_heard", arguments: args });
  const text = (r.content as { text: string }[])[0].text;
  if (r.isError) throw new Error(text);
  return JSON.parse(text);
};
const T0 = Date.parse("2026-12-27T09:00:00Z");
const span = (id: string, fromMs: number, toMs: number, at: number, o: Partial<HeardSpan> = {}): HeardSpan => ({
  id: id.padEnd(12, "_"), kind: "book", item: "1", part: "1", fromMs, toMs, rate: 1, startedAt: T0 + at, endedAt: T0 + at + (toMs - fromMs), ...o,
});
const rows = async () => (await proxy.env.DB.prepare("SELECT * FROM heard_spans ORDER BY started_at, id").all<Json>()).results;

beforeAll(async () => {
  proxy = await startD1();
  const AB = proxy.env.DB;
  await proxy.env.DB.prepare("INSERT INTO settings VALUES ('crt_ms', ?)").bind(String(CRT)).run();
  await AB.batch([
    AB.prepare("INSERT INTO books (id, slug, title, audio_path, shelf, created_at) VALUES (1, 'b', '本', 'x', 'listening', '2026-01-01 00:00:00')"),
    ...[1, 2].map((n) => AB.prepare("INSERT INTO tracks (id, book_id, sort_index, filename, title, duration_ms, audio_key, file_rel_path, uploaded, is_available, status, word_count, segmentation_version) VALUES (?, 1, ?, ?, ?, 60000, ?, 'x', 1, 1, 'completed', 0, 4)").bind(n, n - 1, `${n}.mp3`, `第${n}章`, `k${n}`)),
    // Chapter 1: six 5-second sentences.
    ...Array.from({ length: 6 }, (_, i) => AB.prepare("INSERT INTO sentences (track_id, sentence_index, text, start_ms, end_ms) VALUES (1, ?, ?, ?, ?)").bind(i, `文${i}`, i * 5000, i * 5000 + 5000)),
  ]);
  await proxy.env.DB.prepare("INSERT INTO listen_translations (track_id, sentence_index, en, ja, updated_at) VALUES (1, 1, 'Sentence one', '文1', 0)").run();
  client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([buildMcpServer(db).connect(a), client.connect(b)]);
}, 60_000);
afterAll(async () => {
  await client?.close();
  await proxy?.dispose();
});

describe("what was heard", () => {
  it("needs a session", async () => {
    const res = await worker.fetch(new Request("https://t.test/api/heard", { method: "POST", headers: { origin: "https://t.test" }, body: "{}" }) as Parameters<typeof worker.fetch>[0], proxy.env, proxy.ctx as unknown as ExecutionContext);
    expect(res.status).toBe(401);
  });

  it("keeps one row per span through retries, growth and late arrivals", async () => {
    const d = db();
    await saveHeard(d, [span("a", 0, 5000, 0)], T0 + 6_000);
    await saveHeard(d, [span("a", 0, 10_000, 0)], T0 + 11_000);
    await saveHeard(d, [span("a", 0, 10_000, 0), span("a", 0, 5000, 0)], T0 + 20_000); // a retry and an old copy
    expect(await rows()).toMatchObject([{ from_ms: 0, to_ms: 10_000, synced_at: T0 + 11_000 }]);
  });

  it("refuses a broken span by itself", async () => {
    expect(await saveHeard(db(), [{ id: "nonsense" }, span("bad", 10, 5, 0), span("b", 5000, 10_000, 60_000)], T0 + 70_000)).toEqual({ saved: 1, refused: 2 });
  });

  it("returns plays, portions and the sentences inside them", async () => {
    const r = await heard({ since: "2026-12-27T08:00:00Z", until: "2026-12-27T10:00:00Z" });
    expect(r.listened_ms).toBe(15_000);
    expect(r.heard).toHaveLength(1);
    const [h] = r.heard;
    expect(h).toMatchObject({ kind: "book", item: "1", part: "1", title: "本", part_title: "第1章", listened_ms: 15_000, covered_ms: 10_000, portions: [{ from_ms: 0, to_ms: 10_000 }] });
    expect(h.plays.map((p: Json) => [p.from_ms, p.to_ms])).toEqual([[0, 10_000], [5000, 10_000]]);
    expect(h.sentences.map((s: Json) => [s.text, s.en, s.times_heard, s.heard_share])).toEqual([["文0", null, 1, 1], ["文1", "Sentence one", 2, 1]]);
    expect(h.sentences[1].first_heard_at).toBe("2026-12-27T09:00:05.000Z");
  });

  it("leaves out what was skipped and barely touched, and pages", async () => {
    await saveHeard(db(), [span("c", 14_000, 26_000, 7_200_000)], T0 + 7_300_000);
    const q = { since: "2026-12-27T10:30:00Z", until: "2026-12-27T12:00:00Z" };
    const r = await heard(q);
    expect(r.heard[0].sentences.map((s: Json) => s.index)).toEqual([3, 4]); // 2 and 5 were heard for a second each
    expect((await heard({ ...q, min_share: 0 })).heard[0].sentences.map((s: Json) => s.index)).toEqual([2, 3, 4, 5]);
    const p1 = await heard({ ...q, limit: 1 });
    expect([p1.total_sentences, p1.next_offset, p1.heard[0].sentences.map((s: Json) => s.index)]).toEqual([2, 1, [3]]);
    const p2 = await heard({ ...q, limit: 1, offset: 1 });
    expect([p2.next_offset, p2.heard[0].sentences.map((s: Json) => s.index)]).toEqual([null, [4]]);
  });

  it("synced_since finds a walk that arrived hours later", async () => {
    const mark = (await heard({ synced_since: "2026-01-01" })).synced_through;
    await saveHeard(db(), [span("late", 0, 4000, -86_400_000)], Date.parse(mark) + 60_000);
    const r = await heard({ synced_since: new Date(Date.parse(mark) + 10_000).toISOString() });
    expect(r.heard.map((h: Json) => h.plays.length)).toEqual([1]);
    expect(r.heard[0].plays[0].started_at).toBe("2026-12-26T09:00:00.000Z");
  });

  it("a deleted book's listening does not move to a new book with its id", async () => {
    await retireHeardBook(db(), 1);
    const r = await heard({ since: "2026-12-27T08:00:00Z", until: "2026-12-27T10:00:00Z" });
    expect(r.heard[0]).toMatchObject({ item: "deleted-1", title: null, sentences: [] });
    // Listening from before this book 1 was made belongs to the book 1 before it.
    await saveHeard(db(), [span("old", 0, 1000, 0, { startedAt: Date.parse("2025-06-01"), endedAt: Date.parse("2025-06-01") + 1000 }), span("gone", 0, 1000, 0, { item: "77" })]);
    // A phone clock two minutes slow is still listening to the new book; a right one was on the book before it.
    const [{ at: made }] = (await proxy.env.DB.prepare("SELECT created_at AS at FROM books WHERE id = 1").all<{ at: string }>()).results;
    const slow = Date.parse(`${made.replace(" ", "T")}Z`) - 120_000;
    const when = { startedAt: slow, endedAt: slow + 1000 };
    await saveHeard(db(), [span("slow", 0, 1000, 0, when)], T0, T0 - 121_000);
    await saveHeard(db(), [span("right", 0, 1000, 0, when)], T0, T0);
    expect((await rows()).filter((x: Json) => /^(slow|right)/.test(x.id)).map((x: Json) => [x.id.slice(0, 4), x.item]).sort()).toEqual([["righ", "deleted-1"], ["slow", "1"]]);
    expect((await rows()).filter((x: Json) => /^(old|gone)/.test(x.id)).map((x: Json) => x.item)).toEqual(["deleted-1", "deleted-77"]);
  });
});

describe("a place saved without signal", () => {
  const save = (positionMs: number, at?: number) => saveProgress({ bookId: 1, trackId: 1, positionMs, playbackRate: 1, at });
  it("lands with the time it happened and never replaces a newer one", async () => {
    const now = Date.now();
    expect((await save(5000, now - 60_000)).positionMs).toBe(5000);
    expect((await save(9000)).positionMs).toBe(9000);
    expect((await save(6000, now - 30_000)).positionMs).toBe(9000);
    expect((await save(7000, now + 86_400_000)).positionMs).toBe(7000); // a phone clock in the future is held to now
    expect((await save(8000, Date.now() + 2000)).positionMs).toBe(8000);
  });
});

describe("daily reminder", () => {
  const ENDPOINT = "https://web.push.apple.com/abc";
  const env = () => proxy.env as unknown as Record<string, string | undefined>;
  const at = (jst: string) => Date.parse(`${jst}:00+09:00`);
  const posts: { url: string; init: RequestInit }[] = [];
  const post = (status: number) => (async (url: string, init: RequestInit) => (posts.push({ url, init }), new Response(null, { status }))) as unknown as typeof fetch;

  it("stays off until the server has its key and the learner turns it on", async () => {
    env().VAPID_SECRET = undefined;
    expect(await reminderView(db())).toMatchObject({ on: false, publicKey: null });
    await expect(setReminder(db(), { on: true, time: "20:00", endpoint: ENDPOINT })).rejects.toThrow("isn't set up");
    env().VAPID_SECRET = "test-only";
    expect(await sendDueReminder(db(), at("2026-12-27T20:01"), post(201))).toEqual({ sent: 0 });
  });
  it("refuses an address that is not a browser's push service", async () => {
    for (const endpoint of ["https://evil.test/x", "http://web.push.apple.com/x", "https://push.apple.com.evil.test/x"]) await expect(setReminder(db(), { on: true, time: "20:00", endpoint })).rejects.toThrow("push address");
  });
  it("sends once a day at the set time, signed for Apple", async () => {
    await setReminder(db(), { on: true, time: "20:00", endpoint: ENDPOINT }, at("2026-12-27T12:00"));
    expect(await sendDueReminder(db(), at("2026-12-27T19:55"), post(201))).toEqual({ sent: 0 });
    const both = await Promise.all([sendDueReminder(db(), at("2026-12-27T20:00"), post(201)), sendDueReminder(db(), at("2026-12-27T20:00"), post(201))]);
    expect(both.map((r) => r.sent).sort()).toEqual([0, 1]);
    expect(await sendDueReminder(db(), at("2026-12-27T20:05"), post(201))).toEqual({ sent: 0 });
    expect(await sendDueReminder(db(), at("2026-12-28T20:00"), post(201))).toEqual({ sent: 1 });
    expect(posts).toHaveLength(2);
    // The signature checks out against the public key the phone subscribed with.
    const [, t, k] = /^vapid t=(.+), k=(.+)$/.exec((posts[0].init.headers as Record<string, string>).authorization)!;
    expect(k).toBe((await reminderView(db())).publicKey);
    const [h, c, sig] = t.split(".");
    expect(JSON.parse(Buffer.from(c, "base64url").toString())).toMatchObject({ aud: "https://web.push.apple.com" });
    const key = await webcrypto.subtle.importKey("raw", Buffer.from(k, "base64url"), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    expect(await webcrypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, Buffer.from(sig, "base64url"), Buffer.from(`${h}.${c}`))).toBe(true);
    const e = createECDH("prime256v1");
    e.setPrivateKey(createHash("sha256").update("tango-vapid:test-only").digest());
    expect(k).toBe(e.getPublicKey().toString("base64url"));
  });
  it("tries again after a push service fault, but not hours late", async () => {
    expect(await sendDueReminder(db(), at("2026-12-29T20:00"), post(503))).toEqual({ sent: 0 });
    expect(await sendDueReminder(db(), at("2026-12-29T20:05"), post(201))).toEqual({ sent: 1 });
    expect(await sendDueReminder(db(), at("2026-12-30T23:00"), post(201))).toEqual({ sent: 0 });
  });
  it("moving the time after today's came does not send a second one", async () => {
    await setReminder(db(), { on: true, time: "22:00" }, at("2026-12-29T21:00"));
    expect(await sendDueReminder(db(), at("2026-12-29T22:00"), post(201))).toEqual({ sent: 0 });
    await setReminder(db(), { on: true, time: "20:00" }, at("2026-12-29T22:30"));
  });
  it("treats two phones apart: a fault on one, off on one", async () => {
    const two = "https://web.push.apple.com/two";
    await setReminder(db(), { on: true, time: "20:00", endpoint: two }, at("2026-12-30T10:00"));
    const got: string[] = [];
    const flaky = (fail: boolean) => (async (u: string) => (got.push(u.split("/").pop()!), new Response(null, { status: fail && u === two ? 503 : 201 }))) as unknown as typeof fetch;
    expect(await sendDueReminder(db(), at("2026-12-30T20:00"), flaky(true))).toEqual({ sent: 1 });
    expect(await sendDueReminder(db(), at("2026-12-30T20:05"), flaky(false))).toEqual({ sent: 1 });
    expect(got.sort()).toEqual(["abc", "two", "two"]);
    // Turned off with an old time on its screen: the other phone's time stays as it was.
    expect(await setReminder(db(), { on: false, time: "18:00", endpoint: two })).toMatchObject({ on: true, time: "20:00" });
  });
  it("a time already past starts tomorrow; one moved later today still comes today", async () => {
    await setReminder(db(), { on: true, time: "09:00" }, at("2026-12-31T09:10"));
    expect(await sendDueReminder(db(), at("2026-12-31T09:15"), post(201))).toEqual({ sent: 0 });
    await setReminder(db(), { on: true, time: "09:30" }, at("2026-12-31T09:20"));
    expect(await sendDueReminder(db(), at("2026-12-31T09:30"), post(201))).toEqual({ sent: 1 });
  });
  it("off and on again the same day does not bring a second one, even at a new address", async () => {
    await setReminder(db(), { on: false, time: "09:30", endpoint: ENDPOINT }, at("2026-12-31T10:00"));
    await setReminder(db(), { on: true, time: "11:00", endpoint: `${ENDPOINT}2` }, at("2026-12-31T10:01"));
    expect(await sendDueReminder(db(), at("2026-12-31T11:00"), post(201))).toEqual({ sent: 0 });
    await setReminder(db(), { on: true, time: "09:30" }, at("2026-12-31T12:00"));
  });
  it("forgets a phone that removed the app, and off means off", async () => {
    expect(await sendDueReminder(db(), at("2027-01-01T09:30"), post(410))).toEqual({ sent: 0 });
    await expect(setReminder(db(), { on: true, time: "09:30" })).rejects.toThrow("from the phone");
    await setReminder(db(), { on: true, time: "09:30", endpoint: ENDPOINT }, at("2027-01-01T10:00"));
    await setReminder(db(), { on: false, time: "09:30" }, at("2027-01-01T10:01"));
    expect(await reminderView(db())).toMatchObject({ on: false });
    expect(await sendDueReminder(db(), at("2027-01-02T09:30"), post(201))).toEqual({ sent: 0 });
  });
});
