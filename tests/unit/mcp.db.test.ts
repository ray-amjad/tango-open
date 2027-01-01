import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CRT, startD1, type D1Proxy } from "./support/d1";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ulid } from "ulid";
import { db } from "@/server/env";
import { buildMcpServer } from "@/server/mcp";
import { applyManual } from "@/server/cards";
import { answerCard, buildQueue, loadSettings } from "@/server/study";
import { rated } from "@/server/sql";
import { cards } from "@/db/schema";
import { eq } from "drizzle-orm";

// Tools against an in-memory D1 + R2 (wrangler's platform proxy, nothing persisted).
const today = Math.floor((Date.now() - CRT) / 86_400_000);

let proxy: D1Proxy;
let client: Client;

async function call<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
  const r = await client.callTool({ name, arguments: args });
  const text = (r.content as { text: string }[])[0].text;
  if (r.isError) throw new Error(text);
  return JSON.parse(text) as T;
}
const sql = <T = Record<string, unknown>>(q: string, ...binds: unknown[]) =>
  proxy.env.DB.prepare(q).bind(...binds).all<T>().then((r) => r.results);

beforeAll(async () => {
  proxy = await startD1();
  const DB = proxy.env.DB;
  const now = Date.now();
  const params = JSON.stringify([0.2172, 1.1771, 3.2602, 16.1507, 7.0114, 0.57, 2.0966, 0.0069, 1.5261, 0.112, 1.0178, 1.849, 0.1133, 0.3127, 2.2934, 0.2191, 3.0004, 0.7536, 0.3332, 0.1437, 0.2]);
  await DB.batch([
    DB.prepare("INSERT INTO settings VALUES ('crt_ms', ?)").bind(String(CRT)),
    DB.prepare("INSERT INTO deck_configs VALUES ('dc_1','c',10,9999,'[1,10]','[10]',0.85,?,36500,5,?)").bind(params, now),
    DB.prepare("INSERT INTO decks (id, name, config_id, position) VALUES ('d_main','Main','dc_1',0), ('d_def','Deferred','dc_1',1)"),
    DB.prepare("INSERT INTO pitch_dict VALUES ('詩吟','しぎん','[0]','kanjium')"),
    DB.prepare("INSERT INTO notes (id, word_form, reading, sentence, created_at, updated_at) VALUES ('n_old','気迫','きはく','あなたに必要なのは<b>気迫</b>なの',?,?)").bind(now, now),
    DB.prepare(
      "INSERT INTO cards (id, note_id, deck_id, type, queue, due_day, interval_days, stability, difficulty, last_review_at, reps, lapses, updated_at) VALUES ('c_old','n_old','d_main','review','review',?,30,40.5,5.1,?,6,1,?)",
    ).bind(today, now - 30 * 86_400_000, now),
    DB.prepare("INSERT INTO reviews (id, card_id, kind, rating, reviewed_at, source) VALUES ('r_1','c_old','review',3,?,'anki'), ('r_2','c_old','review',1,?,'anki')").bind(now - 60 * 86_400_000, now - 30 * 86_400_000),
  ]);
  const server = buildMcpServer(db);
  client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
}, 60_000);

afterAll(async () => {
  await client?.close();
  await proxy?.dispose();
});

describe("mcp tools on D1", () => {
  const audio = `media/${ulid()}.mp3`;
  const image = `media/${ulid()}.png`;
  let noteId = "";
  let cardId = "";

  it("creates a note with uploaded media, sanitised HTML and auto pitch", async () => {
    await proxy.env.MEDIA.put(audio, "ID3", { httpMetadata: { contentType: "audio/mpeg" } });
    await proxy.env.MEDIA.put(image, "PNG", { httpMetadata: { contentType: "image/png" } });
    const r = await call<{ note_id: string; card_id: string; deck_id: string; pitch: { accents: number[] } }>("create_note", {
      word_form: "詩吟",
      reading: "しぎん",
      sentence: "<b>詩吟</b>を習う<script>x()</script>",
      explanation: `<ol><li><in>midsummer</li></ol><img src="${image}">`,
      sentence_audio_key: audio,
      tags: ["mcp"],
    });
    noteId = r.note_id;
    cardId = r.card_id;
    expect(r.deck_id).toBe("d_main");
    expect(r.pitch.accents).toEqual([0]);
    const note = await call<{ version: number; sentence: string; explanation: string; definition?: string; card: { queue: string; new_position: number } }>("get_note", { id: noteId });
    expect(note.version).toBe(1);
    expect(note.sentence).toBe("<b>詩吟</b>を習う");
    expect(note.explanation).toBe(`<ol><li>midsummer</li></ol><img src="/m/${image}" />`);
    expect(note.definition).toBeUndefined();
    expect(note.card).toMatchObject({ queue: "new", new_position: 1 });
    expect(await sql("SELECT key, ref_count FROM media ORDER BY key")).toEqual(
      [{ key: audio, ref_count: 1 }, { key: image, ref_count: 1 }].sort((a, b) => a.key.localeCompare(b.key)),
    );
  });

  it("rejects duplicates and media we did not issue or that is missing", async () => {
    await expect(call("create_note", { word_form: "詩吟", reading: "しぎん", sentence: "x" })).rejects.toThrow(/Duplicate of note/);
    const base = { word_form: "別", reading: "べつ", sentence: "x" };
    await expect(call("create_note", { ...base, picture_key: "media/abc.png" })).rejects.toThrow(/Unknown media/);
    await expect(call("create_note", { ...base, picture_key: `media/${ulid()}.png` })).rejects.toThrow(/not been uploaded/);
    const wrong = `media/${ulid()}.png`;
    await proxy.env.MEDIA.put(wrong, "<html>", { httpMetadata: { contentType: "text/html" } });
    await expect(call("create_note", { ...base, picture_key: wrong })).rejects.toThrow(/disallowed content type/);
    expect(await proxy.env.MEDIA.head(wrong)).toBeNull();
    expect(await sql("SELECT id FROM notes WHERE word_form = '別'")).toEqual([]);
  });

  it("searches and updates with optimistic versions", async () => {
    const s = await call<{ results: { id: string }[] }>("search_notes", { query: "詩吟" });
    expect(s.results.map((x) => x.id)).toEqual([noteId]);
    const u = await call<{ version: number }>("update_note", { id: noteId, version: 1, sentence_audio_key: null, explanation: "<to fly>explained" });
    expect(u.version).toBe(2);
    await expect(call("update_note", { id: noteId, version: 1, explanation: "x" })).rejects.toThrow(/version 2/);
    expect(await sql("SELECT ref_count FROM media WHERE key = ?", audio)).toEqual([{ ref_count: 0 }]);
    const note = await call<{ explanation: string }>("get_note", { id: noteId });
    expect(note.explanation).toBe("explained");
    // A note left for the AI while reviewing is found by has_ai_instructions, then cleared.
    expect((await call<{ results: unknown[] }>("search_notes", { has_ai_instructions: true })).results).toEqual([]);
    await call("update_note", { id: noteId, version: 2, ai_instructions: "Audio too slow." });
    const flagged = await call<{ results: { id: string; ai_instructions?: string }[] }>("search_notes", { has_ai_instructions: true });
    expect(flagged.results).toMatchObject([{ id: noteId, ai_instructions: "Audio too slow." }]);
    expect((await call<{ results: unknown[] }>("search_notes", { query: "詩吟", has_ai_instructions: false })).results).toEqual([]);
    await call("update_note", { id: noteId, version: 3, ai_instructions: "" });
  });

  it("holds a card with a note for the AI out of the due counts until a content update_note clears it", async () => {
    type Stats = { decks: { id: string; due_today: { new: number; learning: number; review: number } }[] };
    const due = async () => (await call<Stats>("get_stats", {})).decks.find((x) => x.id === "d_main")!.due_today;
    type U = { version: number; ai_instructions: string };
    const before = await due();
    expect(before.new).toBeGreaterThan(0);
    const v = (await call<U>("update_note", { id: noteId, version: 4, ai_instructions: "Audio too slow." })).version;
    expect(await due()).toEqual({ ...before, new: before.new - 1 });
    // Tags, previous_versions, frequency and source_url are bookkeeping, and an explicit ai_instructions wins: all keep the hold.
    let u = await call<U>("update_note", { id: noteId, version: v, tags: ["mcp"] });
    expect(u.ai_instructions).toBe("Audio too slow.");
    u = await call<U>("update_note", { id: noteId, version: u.version, previous_versions: "<div>old</div>", frequency: "1200", source_url: "https://example.com" });
    expect(u.ai_instructions).toBe("Audio too slow.");
    u = await call<U>("update_note", { id: noteId, version: u.version, explanation: "better", ai_instructions: "Still: audio too slow." });
    expect(u.ai_instructions).toBe("Still: audio too slow.");
    expect(await due()).toEqual({ ...before, new: before.new - 1 });
    // A content change with no ai_instructions clears it, and the card is counted again.
    u = await call<U>("update_note", { id: noteId, version: u.version, explanation: "explained" });
    expect(u.ai_instructions).toBe("");
    expect(await due()).toEqual(before);
    expect((await call<{ results: unknown[] }>("search_notes", { has_ai_instructions: true })).results).toEqual([]);
  });

  it("re-checks duplicates and pitch when word_form/reading change; searches decks by name", async () => {
    await sql("INSERT INTO pitch_dict VALUES ('学校','がっこう','[0]','kanjium')");
    const b = await call<{ note_id: string; pitch: { accents: number[]; morae: string[] } }>("create_note", {
      word_form: "学校", reading: "がく", sentence: "<b>学校</b>", pitch_accents: [1], deck: "Deferred",
    });
    expect(b.pitch).toMatchObject({ accents: [1], morae: ["が", "く"] });
    const fixed = await call<{ pitch: { accents: number[]; morae: string[]; source: string } }>("update_note", { id: b.note_id, version: 1, reading: "がっこう" });
    expect(fixed.pitch).toEqual({ reading: "がっこう", accents: [0], morae: ["が", "っ", "こ", "う"], source: "kanjium" });
    const kept = await call<{ pitch: { accents: number[]; source: string } }>("update_note", { id: b.note_id, version: 2, reading: "まなびや" });
    expect(kept.pitch).toMatchObject({ accents: [0], source: "manual" });
    await expect(call("update_note", { id: b.note_id, version: 3, word_form: "詩吟", reading: "しぎん" })).rejects.toThrow(`Duplicate of note ${noteId}`);
    const byName = await call<{ results: { id: string }[] }>("search_notes", { deck: "Deferred" });
    expect(byName.results.map((x) => x.id)).toEqual([b.note_id]);
    await expect(call("search_notes", { deck: "nope" })).rejects.toThrow(/No deck nope/);
    await call("delete_note", { id: b.note_id });
  });

  it("moves, suspends and unsuspends", async () => {
    expect(await call("move_cards", { note_ids: [noteId], deck: "Deferred" })).toMatchObject({ moved: 1 });
    expect(await call("suspend_cards", { card_ids: [cardId, "c_old"] })).toMatchObject({ suspended: 2 });
    expect(await call("unsuspend_cards", { card_ids: [cardId, "c_old"] })).toMatchObject({ unsuspended: 2 });
    expect(await sql("SELECT id, deck_id, queue FROM cards WHERE id IN (?, 'c_old') ORDER BY id", cardId)).toEqual(
      [{ id: "c_old", deck_id: "d_main", queue: "review" }, { id: cardId, deck_id: "d_def", queue: "new" }].sort((a, b) => a.id.localeCompare(b.id)),
    );
    await expect(call("suspend_cards", { card_ids: ["nope"] })).rejects.toThrow(/Unknown ids/);
  });

  it("creates a deck idempotently and moves cards into it by name", async () => {
    const made = await call<{ deck_id: string; name: string; existed: boolean }>("create_deck", { name: "Conversation Phrases" });
    expect(made).toMatchObject({ name: "Conversation Phrases", existed: false });
    expect(await sql("SELECT config_id, position FROM decks WHERE id = ?", made.deck_id)).toEqual([{ config_id: "dc_1", position: 2 }]);
    expect(await call("create_deck", { name: "Conversation Phrases", config_from: "Deferred" })).toEqual({ ...made, existed: true });
    await expect(call("create_deck", { name: "Other", config_from: "nope" })).rejects.toThrow(/No deck nope/);
    expect(await call("move_cards", { note_ids: [noteId], deck: "Conversation Phrases" })).toMatchObject({ moved: 1 });
    expect(await sql("SELECT deck_id FROM cards WHERE note_id = ?", noteId)).toEqual([{ deck_id: made.deck_id }]);
    expect(await call("move_cards", { note_ids: [noteId], deck: "Deferred" })).toMatchObject({ moved: 1 });
    await sql("DELETE FROM decks WHERE id = ?", made.deck_id);
  });

  it("sets due dates on review cards only, appending history", async () => {
    const r = await call<{ due_in_days: number; updated: number; skipped_not_review: unknown[] }>("set_due", { card_ids: ["c_old", cardId], days: 3 });
    expect(r).toMatchObject({ due_in_days: 3, updated: 1, skipped_not_review: [{ card_id: cardId, type: "new" }] });
    expect(await sql("SELECT due_day, interval_days FROM cards WHERE id = 'c_old'")).toEqual([{ due_day: today + 3, interval_days: 30 }]);
  });

  it("forgets cards to the end of the new queue, keeping history", async () => {
    const r = await call<{ forgotten: { new_position: number }[] }>("forget_cards", { card_ids: ["c_old"] });
    expect(r.forgotten[0].new_position).toBe(1); // the other new card moved to Deferred
    const [card] = await sql("SELECT type, queue, stability, difficulty, due_day, reps, lapses FROM cards WHERE id = 'c_old'");
    expect(card).toEqual({ type: "new", queue: "new", stability: null, difficulty: null, due_day: null, reps: 6, lapses: 1 });
    const revs = await sql<{ id: string; kind: string; rating: number; source: string; state_before_json: string; state_after_json: string }>(
      "SELECT * FROM reviews WHERE card_id = 'c_old' ORDER BY reviewed_at",
    );
    expect(revs.map((x) => [x.kind, x.rating, x.source])).toEqual([["review", 3, "anki"], ["review", 1, "anki"], ["manual", 0, "mcp"], ["manual", 0, "mcp"]]);
    expect(JSON.parse(revs[3].state_before_json).card).toMatchObject({ type: "review", stability: 40.5 });
    expect(JSON.parse(revs[3].state_after_json).card).toMatchObject({ type: "new", stability: null });
  });

  it("skips the history row when a card changed after it was read", async () => {
    const d = db();
    const stale = (await d.query.cards.findFirst({ where: eq(cards.id, "c_old") }))!;
    const before = { ...stale, version: stale.version - 1 };
    expect(await applyManual(d, [[before, { ...before, dueDay: 1, version: stale.version }]], Date.now())).toEqual(["c_old"]);
    expect(await sql("SELECT COUNT(*) AS n FROM reviews WHERE card_id = 'c_old'")).toEqual([{ n: 4 }]);
    expect((await d.query.cards.findFirst({ where: eq(cards.id, "c_old") }))!.dueDay).toBeNull();
  });

  it("reports stats and pitch", async () => {
    const s = await call<{ decks: { id: string; cards: { total: number; new: number } }[] }>("get_stats", { days: 7 });
    expect(s.decks.map((d) => [d.id, d.cards.total, d.cards.new])).toEqual([["d_main", 1, 1], ["d_def", 1, 1]]);
    const long = await call<{ reviews_per_day: { reviews: number }[] }>("get_stats", { days: 90 });
    expect(long.reviews_per_day.map((r) => r.reviews)).toEqual([1, 1]);
    expect(await call("lookup_pitch", { word: "詩吟", reading: "シギン" })).toMatchObject({ accents: [0], patterns: ["heiban"] });
    expect(await call("lookup_pitch", { word: "詩吟", reading: "うた" })).toMatchObject({ found: false });
    // Several sources: kanjium, then NHK, then Wadoku, whatever order the rows come back in.
    await sql("INSERT INTO pitch_dict VALUES ('手番','てばん','[1]','wadoku'), ('手番','てばん','[0]','nhk'), ('品出し','しなだし','[0]','wadoku')");
    expect(await call("lookup_pitch", { word: "手番", reading: "てばん" })).toMatchObject({ accents: [0], source: "nhk" });
    expect(await call("lookup_pitch", { word: "品出し", reading: "しなだし" })).toMatchObject({ accents: [0], source: "wadoku" });
  });

  it("soft-deletes and logs every write", async () => {
    await call("delete_note", { id: noteId });
    await expect(call("get_note", { id: noteId })).rejects.toThrow(/No note/);
    await expect(call("delete_note", { id: noteId })).rejects.toThrow(/No note/);
    expect(await sql("SELECT queue FROM cards WHERE note_id = ?", noteId)).toEqual([{ queue: "suspended" }]);
    await expect(call("unsuspend_cards", { note_ids: [noteId] })).rejects.toThrow(/deleted notes/);
    const log = await sql<{ tool: string; result_summary: string }>("SELECT tool, result_summary FROM mcp_log ORDER BY id");
    const tools = log.map((l) => l.tool);
    expect(tools).not.toContain("get_note");
    expect(tools.filter((t) => t === "create_note")).toHaveLength(6);
    expect(log.some((l) => l.tool === "update_note" && l.result_summary.startsWith("error:"))).toBe(true);
    expect(tools).toEqual(expect.arrayContaining(["create_deck", "move_cards", "suspend_cards", "unsuspend_cards", "set_due", "forget_cards", "delete_note"]));
    expect(await sql("SELECT COUNT(*) AS n FROM reviews")).toEqual([{ n: 4 }]);
  });
});

describe("reposition_new_cards", () => {
  type Pos = { card_id: string; deck_id: string; new_position: number };
  const pos = (id: string) => sql<{ new_position: number }>("SELECT new_position FROM cards WHERE id = ?", id).then((r) => r[0].new_position);

  beforeAll(async () => {
    const now = Date.now();
    await sql("INSERT INTO decks (id, name, config_id, position) VALUES ('d_rep','Repos','dc_1',2)");
    for (let i = 1; i <= 4; i++) {
      await sql("INSERT INTO notes (id, word_form, reading, sentence, created_at, updated_at) VALUES (?, ?, '', 'x', ?, ?)", `n_r${i}`, `語${i}`, now, now);
      await sql("INSERT INTO cards (id, note_id, deck_id, type, queue, new_position, updated_at) VALUES (?, ?, 'd_rep', 'new', 'new', ?, ?)", `c_r${i}`, `n_r${i}`, 9 + i, now);
    }
    await sql("INSERT INTO notes (id, word_form, reading, sentence, created_at, updated_at) VALUES ('n_rv','復習','','x',?,?)", now, now);
    await sql("INSERT INTO cards (id, note_id, deck_id, type, queue, due_day, interval_days, updated_at) VALUES ('c_rv','n_rv','d_rep','review','review',?,5,?)", today, now);
  });

  it("create_note queue_next puts the card before every other new card; the default appends", async () => {
    const next = await call<{ card_id: string }>("create_note", { word_form: "先頭", reading: "せんとう", sentence: "x", deck: "d_rep", queue_next: true });
    expect(await pos(next.card_id)).toBe(9);
    const last = await call<{ card_id: string }>("create_note", { word_form: "末尾", reading: "まつび", sentence: "x", deck: "d_rep" });
    expect(await pos(last.card_id)).toBe(14);
  });

  it("moves new cards to the front in the order given, skips non-new cards, writes no history", async () => {
    const reviewsBefore = await sql("SELECT COUNT(*) AS n FROM reviews");
    const [{ version }] = await sql<{ version: number }>("SELECT version FROM cards WHERE id = 'c_r4'");
    const r = await call<{ repositioned: Pos[]; skipped: unknown[] }>("reposition_new_cards", { card_ids: ["c_r4", "c_rv"], note_ids: ["n_r2"] });
    expect(r).toEqual({
      repositioned: [
        { card_id: "c_r4", deck_id: "d_rep", new_position: 7 },
        { card_id: "c_r2", deck_id: "d_rep", new_position: 8 },
      ],
      skipped: [{ card_id: "c_rv", type: "review" }],
    });
    const order = await sql<{ id: string }>("SELECT id FROM cards WHERE deck_id = 'd_rep' AND queue = 'new' ORDER BY new_position, id LIMIT 3");
    expect(order.slice(0, 2).map((x) => x.id)).toEqual(["c_r4", "c_r2"]);
    expect(await sql("SELECT version FROM cards WHERE id = 'c_r4'")).toEqual([{ version: version + 1 }]);
    expect(await sql("SELECT type, queue, due_day FROM cards WHERE id = 'c_rv'")).toEqual([{ type: "review", queue: "review", due_day: today }]);
    expect(await sql("SELECT COUNT(*) AS n FROM reviews")).toEqual(reviewsBefore);
    const log = await sql<{ tool: string }>("SELECT tool FROM mcp_log WHERE tool = 'reposition_new_cards'");
    expect(log).toHaveLength(1);
  });

  it("moves cards to the end, and ignores new cards in other decks when finding the front", async () => {
    const r = await call<{ repositioned: Pos[] }>("reposition_new_cards", { card_ids: ["c_r4"], position: "end" });
    expect(r.repositioned).toEqual([{ card_id: "c_r4", deck_id: "d_rep", new_position: 15 }]);
    const front = await call<{ repositioned: Pos[] }>("reposition_new_cards", { card_ids: ["c_r3", "c_r1"] });
    expect(front.repositioned.map((x) => [x.card_id, x.new_position])).toEqual([["c_r3", 6], ["c_r1", 7]]);
  });

  it("starts below zero in a deck with no other new cards and rejects unknown ids", async () => {
    await sql("INSERT INTO decks (id, name, config_id, position) VALUES ('d_empty','Empty','dc_1',3)");
    const c = await call<{ card_id: string }>("create_note", { word_form: "空", reading: "そら", sentence: "x", deck: "d_empty", queue_next: true });
    expect(await pos(c.card_id)).toBe(-1);
    await expect(call("reposition_new_cards", { card_ids: ["nope"] })).rejects.toThrow(/Unknown ids/);
    await expect(call("reposition_new_cards", {})).rejects.toThrow(/card_ids and\/or note_ids/);
  });
});

describe("bulk: set_flag, export_snapshot, apply_batch", () => {
  const put = (key: string, v: unknown) => proxy.env.MEDIA.put(key, JSON.stringify(v), { httpMetadata: { contentType: "application/json" } });
  const batchKey = () => `batches/${ulid()}.json`;

  beforeAll(async () => {
    const now = Date.now();
    await proxy.env.DB.batch([
      proxy.env.DB.prepare("INSERT INTO notes (id, word_form, reading, sentence, explanation, created_at, updated_at) VALUES ('n_bulk','覚悟','かくご','<b>覚悟</b>はある','説明',?,?)").bind(now, now),
      proxy.env.DB.prepare(
        "INSERT INTO cards (id, note_id, deck_id, type, queue, due_day, interval_days, reps, lapses, updated_at) VALUES ('c_bulk','n_bulk','d_main','review','review',?,45,8,2,?)",
      ).bind(today + 5, now),
    ]);
  });

  it("flags cards, filters search by flag and shows the flag", async () => {
    expect(await call("set_flag", { note_ids: ["n_bulk"], flag: 1 })).toMatchObject({ flagged: 1, flag: 1 });
    const hit = await call<{ results: { id: string; card: { flag: number; interval_days: number } }[] }>("search_notes", { flag: 1 });
    expect(hit.results.map((r) => r.id)).toEqual(["n_bulk"]);
    expect(hit.results[0].card).toMatchObject({ flag: 1, interval_days: 45 });
    expect((await call<{ card: { flag: number } }>("get_note", { id: "n_bulk" })).card.flag).toBe(1);
    await call("set_flag", { note_ids: ["n_bulk"], flag: 0 });
    expect((await call<{ results: unknown[] }>("search_notes", { flag: 1 })).results).toEqual([]);
  });

  it("exports every live note with card state to R2 and returns a presigned GET", async () => {
    const r = await call<{ key: string; notes: number; download_url: string }>("export_snapshot", { lean: true });
    expect(r.key).toMatch(/^exports\/[0-9A-Z]{26}\.json$/);
    expect(new URL(r.download_url).searchParams.get("X-Amz-Signature")).toBeTruthy();
    const body = JSON.parse(await (await proxy.env.MEDIA.get(r.key))!.text());
    expect(body.notes.length).toBe(r.notes);
    expect(body.today_day).toBe(today);
    const old = body.notes.find((n: { id: string }) => n.id === "n_bulk");
    expect(old).toMatchObject({ word_form: "覚悟", card: { interval_days: 45, deck: "Main", flag: 0, lapses: 2 } });
    expect(old).not.toHaveProperty("explanation");
    const full = JSON.parse(await (await proxy.env.MEDIA.get((await call<{ key: string }>("export_snapshot", {})).key))!.text());
    expect(full.notes.find((n: { id: string }) => n.id === "n_bulk")).toHaveProperty("explanation");
  });

  it("issues batches/ keys for JSON uploads that no media field accepts", async () => {
    const { uploads } = await call<{ uploads: { key: string }[] }>("create_upload_urls", { files: [{ content_type: "application/json" }] });
    expect(uploads[0].key).toMatch(/^batches\/[0-9A-Z]{26}\.json$/);
    await expect(call("create_note", { word_form: "x", reading: "x", sentence: "x", picture_key: uploads[0].key })).rejects.toThrow(/validation/i);
  });

  it("dry-runs and refuses a batch with any invalid op, applying nothing", async () => {
    const key = batchKey();
    await put(key, { ops: [{ op: "create_note", args: { word_form: "一括", reading: "いっかつ", sentence: "<b>一括</b>で" } }, { op: "drop_table", args: {} }, { op: "set_due", args: { note_ids: ["n_bulk"], days: -3 } }] });
    const r = await call<{ applied: boolean; invalid: { i: number }[] }>("apply_batch", { key });
    expect(r.applied).toBe(false);
    expect(r.invalid.map((x) => x.i)).toEqual([1, 2]);
    expect(await sql("SELECT id FROM notes WHERE word_form = '一括'")).toEqual([]);
    expect(await proxy.env.MEDIA.head(key)).not.toBeNull();
  });

  it("applies ops in order, resolves $N refs, continues past failures, logs each op and can't be replayed", async () => {
    const key = batchKey();
    await put(key, {
      ops: [
        { op: "create_note", args: { word_form: "一括", reading: "いっかつ", sentence: "<b>一括</b>で", tags: ["batch"] } },
        { op: "create_note", args: { word_form: "一括", reading: "いっかつ", sentence: "dup" } },
        { op: "create_note", args: { word_form: "二括", reading: "にかつ", sentence: "<b>二括</b>", deck: "Deferred" } },
        { op: "reposition_new_cards", args: { note_ids: ["$2", "$0"], position: "front" } },
        { op: "set_flag", args: { card_ids: ["$0"], flag: 2 } },
        { op: "update_note", args: { id: "$1", version: 1, sentence: "x" } },
      ],
    });
    expect((await call<{ invalid: unknown[] }>("apply_batch", { key, dry_run: true })).invalid).toEqual([]);
    const r = await call<{ applied: boolean; succeeded: number; failed: { i: number; error: string }[]; created: { i: number; note_id: string }[]; results_key: string }>("apply_batch", { key });
    expect(r).toMatchObject({ applied: true, succeeded: 4 });
    expect(r.failed.map((f) => f.i)).toEqual([1, 5]);
    expect(r.failed[0].error).toMatch(/Duplicate/);
    expect(r.failed[1].error).toMatch(/op 1, which failed/);
    expect(r.created.map((c) => c.i)).toEqual([0, 2]);
    const [n0, n2] = r.created.map((c) => c.note_id);
    const cardsOf = await sql<{ note_id: string; deck_id: string; flag: number; new_position: number }>(
      "SELECT note_id, deck_id, flag, new_position FROM cards WHERE note_id IN (?, ?)", n0, n2);
    expect(cardsOf.find((c) => c.note_id === n0)).toMatchObject({ flag: 2, deck_id: "d_main" });
    expect(cardsOf.find((c) => c.note_id === n2)).toMatchObject({ deck_id: "d_def" });
    expect(await proxy.env.MEDIA.head(key)).toBeNull();
    expect(JSON.parse(await (await proxy.env.MEDIA.get(r.results_key))!.text()).results).toHaveLength(6);
    expect((await sql<{ tool: string }>("SELECT tool FROM mcp_log WHERE tool LIKE 'apply_batch:%'")).length).toBe(6);
    await expect(call("apply_batch", { key })).rejects.toThrow(/already applied/);
  });

  it("update_note ops clear a note for the AI on a content change, as the tool does", async () => {
    const key = batchKey();
    await put(key, {
      ops: [
        { op: "create_note", args: { word_form: "保留", reading: "ほりゅう", sentence: "<b>保留</b>", ai_instructions: "Explain better." } },
        { op: "update_note", args: { id: "$0", version: 1, english: "<b>on hold</b>" } },
        { op: "create_note", args: { word_form: "据置", reading: "すえおき", sentence: "<b>据置</b>", ai_instructions: "Explain better." } },
        { op: "update_note", args: { id: "$2", version: 1, tags: ["batch"] } },
        { op: "update_note", args: { id: "$2", version: 2, previous_versions: "<div>old</div>", frequency: "900" } },
      ],
    });
    const r = await call<{ succeeded: number; created: { note_id: string }[] }>("apply_batch", { key });
    expect(r.succeeded).toBe(5);
    const [fixed, tagged] = r.created.map((c) => c.note_id);
    expect(await sql("SELECT id, ai_instructions FROM notes WHERE id IN (?, ?) ORDER BY id", fixed, tagged)).toEqual(
      [{ id: fixed, ai_instructions: "" }, { id: tagged, ai_instructions: "Explain better." }].sort((a, b) => a.id.localeCompare(b.id)),
    );
  });

  it("uploads inline media and resolves @name in media key fields; rejects unknown names and bad types up front", async () => {
    const bad = batchKey();
    await put(bad, { media: { x: { content_type: "text/html", data_base64: "PGI+" } }, ops: [{ op: "create_note", args: { word_form: "音", reading: "おと", sentence: "s", sentence_audio_key: "@nope" } }] });
    const r0 = await call<{ applied: boolean; invalid: { op: string; error: string }[] }>("apply_batch", { key: bad });
    expect(r0.applied).toBe(false);
    expect(r0.invalid.map((x) => x.op)).toEqual(["media", "create_note"]);

    const key = batchKey();
    const mp3 = Buffer.from([0xff, 0xfb, 0x90, 0x00, 1, 2, 3, 4]).toString("base64");
    await put(key, {
      media: { a1: { content_type: "audio/mpeg", data_base64: mp3 } },
      ops: [{ op: "create_note", args: { word_form: "音", reading: "おと", sentence: "<b>音</b>", sentence_audio_key: "@a1" } }],
    });
    const r = await call<{ succeeded: number; media_uploaded: number; created: { note_id: string }[] }>("apply_batch", { key });
    expect(r).toMatchObject({ succeeded: 1, media_uploaded: 1 });
    const note = await call<{ sentence_audio_key: string }>("get_note", { id: r.created[0].note_id });
    expect(note.sentence_audio_key).toMatch(/^media\/[0-9A-Z]{26}\.mp3$/);
    const obj = await proxy.env.MEDIA.get(note.sentence_audio_key);
    expect(new Uint8Array(await obj!.arrayBuffer())).toEqual(new Uint8Array([0xff, 0xfb, 0x90, 0x00, 1, 2, 3, 4]));
    expect(await sql("SELECT ref_count FROM media WHERE key = ?", note.sentence_audio_key)).toEqual([{ ref_count: 1 }]);
  });

  it("writes previous_versions through update_note (sanitised)", async () => {
    const { version } = await call<{ version: number }>("get_note", { id: "n_bulk" });
    await call("update_note", { id: "n_bulk", version, previous_versions: "<p>old <b>覚悟</b></p><script>x</script>" });
    expect((await call<{ previous_versions: string }>("get_note", { id: "n_bulk" })).previous_versions).toBe("<p>old <b>覚悟</b></p>");
  });
});

describe("fail_cards", () => {
  type Failed = { card_id: string; deck_id: string; was: string; type: string; queue: string; due_at: number; lapses: number };
  type R = { failed: Failed[]; skipped: { card_id: string; reason: string }[]; leech?: string[]; held_for_ai?: string[] };
  const card = (id: string) => db().query.cards.findFirst({ where: eq(cards.id, id) }).then((c) => c!);
  const lastReviewAt = Date.now() - 20 * 86_400_000;

  beforeAll(async () => {
    const now = Date.now();
    await sql("INSERT INTO decks (id, name, config_id, position) VALUES ('d_fail','Fail','dc_1',4)");
    const note = (id: string, tags = "[]", ai = "") =>
      sql("INSERT INTO notes (id, word_form, reading, sentence, tags_json, ai_instructions, created_at, updated_at) VALUES (?, ?, '', 'x', ?, ?, ?, ?)", id, `失${id}`, tags, ai, now, now);
    for (const i of [1, 2, 5, 7]) await note(`n_f${i}`, "[]", i === 7 ? "Fix the audio." : "");
    for (const i of [3, 3.1, 4, 6]) await note(`n_f${i}`, i === 6 ? '["mined"]' : "[]");
    // New cards, one suspended and one whose note is held for the AI.
    for (const [i, queue] of [[1, "new"], [2, "new"], [5, "suspended"], [7, "new"]] as const)
      await sql("INSERT INTO cards (id, note_id, deck_id, type, queue, new_position, updated_at) VALUES (?, ?, 'd_fail', 'new', ?, ?, ?)", `c_f${i}`, `n_f${i}`, queue, i, now);
    // Review cards: c_f3 and its twin c_f3.1 (answered Again for real, to compare), c_f6 one lapse short of the leech threshold (5).
    for (const [i, lapses] of [[3, 1], [3.1, 1], [6, 4]] as const)
      await sql(
        "INSERT INTO cards (id, note_id, deck_id, type, queue, due_day, interval_days, stability, difficulty, last_review_at, reps, lapses, updated_at) VALUES (?, ?, 'd_fail', 'review', 'review', ?, 20, 25.5, 6.2, ?, 9, ?, ?)",
        `c_f${i}`, `n_f${i}`, today, lastReviewAt, lapses, now,
      );
    // A learning card that has been due for an hour: failed cards still come before it.
    await sql("INSERT INTO cards (id, note_id, deck_id, type, queue, step, due_at, stability, difficulty, last_review_at, reps, updated_at) VALUES ('c_f4','n_f4','d_fail','learning','learning',1,?,1.2,5,?,1,?)", now - 3_600_000, now - 4_000_000, now);
  });

  it("fails new and review cards like Again, due at once in the order given, ahead of every due learning card", async () => {
    const s = await loadSettings(db());
    const twin = await card("c_f3.1");
    const real = await answerCard(db(), s, { cardId: twin.id, grade: 1, reviewId: ulid(), durationMs: 1000, version: twin.version });
    const learningBefore = await card("c_f4");
    const t0 = Date.now();
    const r = await call<R>("fail_cards", { card_ids: ["c_f3", "c_f1", "c_f5"], note_ids: ["n_f2"] });
    expect(r.failed.map((f) => [f.card_id, f.was, f.type, f.queue, f.lapses])).toEqual([
      ["c_f3", "review", "relearning", "learning", 2],
      ["c_f1", "new", "learning", "learning", 0],
      ["c_f2", "new", "learning", "learning", 0],
    ]);
    expect(r.skipped).toEqual([{ card_id: "c_f5", reason: "suspended" }]);
    const due = r.failed.map((f) => f.due_at);
    expect(due).toEqual([...due].sort((a, b) => a - b));
    expect(new Set(due).size).toBe(3);
    expect(Math.max(...due)).toBeLessThan(learningBefore.dueAt!);
    expect(Math.max(...due)).toBeLessThanOrEqual(t0);

    // The review card matches a real Again on its twin: relearning, lapse counted, same FSRS memory and interval.
    const f3 = await card("c_f3");
    expect(real.duplicate).toBe(false);
    const again = (real as { card: typeof f3 }).card;
    expect(f3).toMatchObject({ type: again.type, step: again.step, lapses: again.lapses, reps: again.reps, intervalDays: again.intervalDays, buriedUntilDay: null });
    expect(f3.stability).toBeCloseTo(again.stability!, 6);
    expect(f3.difficulty).toBeCloseTo(again.difficulty!, 6);
    expect(f3.lastReviewAt).toBeGreaterThanOrEqual(t0);
    // A new card enters learning at step 0 with a first FSRS memory state.
    const f1 = await card("c_f1");
    expect(f1).toMatchObject({ type: "learning", queue: "learning", step: 0, reps: 1, lapses: 0, dueDay: null, newPosition: 1 });
    expect(f1.stability).toBeGreaterThan(0);

    // The reviewer's queue serves them first, in the order given, then the learning card that was already due.
    const q = await buildQueue(db(), "d_fail", s, { n: 8 });
    expect(q.cards.slice(0, 4).map((c) => c.card.id)).toEqual(["c_f3", "c_f1", "c_f2", "c_f4"]);
    expect(q.counts.learning).toBeGreaterThanOrEqual(4);
  });

  it("writes one manual history row per card that stats and daily limits leave out", async () => {
    const revs = await sql<{ card_id: string; kind: string; rating: number; source: string; state_before_json: string; state_after_json: string }>(
      "SELECT * FROM reviews WHERE card_id IN ('c_f1', 'c_f2', 'c_f3', 'c_f5') ORDER BY card_id",
    );
    expect(revs.map((x) => [x.card_id, x.kind, x.rating, x.source])).toEqual([
      ["c_f1", "manual", 0, "mcp"],
      ["c_f2", "manual", 0, "mcp"],
      ["c_f3", "manual", 0, "mcp"],
    ]);
    expect(JSON.parse(revs[0].state_before_json).card).toMatchObject({ type: "new", queue: "new" });
    expect(JSON.parse(revs[0].state_after_json)).toMatchObject({ op: "fail", card: { type: "learning", queue: "learning" } });
    // Not a rated review, so stats, retention and the daily limits (introduced/reviewed) leave them out.
    expect(await sql(`SELECT COUNT(*) AS n FROM reviews r WHERE r.card_id IN ('c_f1', 'c_f2', 'c_f3') AND ${rated("r")}`)).toEqual([{ n: 0 }]);
    const log = await sql<{ tool: string }>("SELECT tool FROM mcp_log WHERE tool = 'fail_cards'");
    expect(log).toHaveLength(1);
  });

  it("re-fails a learning card to step 0, tags a leech at the threshold, and reports held cards", async () => {
    const r = await call<R>("fail_cards", { card_ids: ["c_f4", "c_f6", "c_f7"] });
    expect(r.failed.map((f) => [f.card_id, f.type, f.lapses])).toEqual([["c_f4", "learning", 0], ["c_f6", "relearning", 5], ["c_f7", "learning", 0]]);
    expect(r.leech).toEqual(["c_f6"]);
    expect(r.held_for_ai).toEqual(["c_f7"]);
    expect(await card("c_f4")).toMatchObject({ step: 0, reps: 2 });
    expect(await sql("SELECT tags_json FROM notes WHERE id = 'n_f6'")).toEqual([{ tags_json: '["mined","leech"]' }]);
    // These now come before the first batch: a later fail_cards call goes to the very top.
    const q = await buildQueue(db(), "d_fail", await loadSettings(db()), { n: 3 });
    expect(q.cards.map((c) => c.card.id)).toEqual(["c_f4", "c_f6", "c_f3"]);
  });

  it("refuses unknown ids and an empty selector", async () => {
    await expect(call("fail_cards", { card_ids: ["nope"] })).rejects.toThrow(/Unknown ids/);
    await expect(call("fail_cards", {})).rejects.toThrow(/card_ids and\/or note_ids/);
  });

  it("runs as an apply_batch op on the cards a batch just created", async () => {
    const key = `batches/${ulid()}.json`;
    await proxy.env.MEDIA.put(
      key,
      JSON.stringify({
        ops: [
          { op: "create_note", args: { word_form: "落第", reading: "らくだい", sentence: "<b>落第</b>", deck: "d_fail" } },
          { op: "create_note", args: { word_form: "失敗", reading: "しっぱい", sentence: "<b>失敗</b>", deck: "d_fail" } },
          { op: "fail_cards", args: { note_ids: ["$1"], card_ids: ["$0"] } },
        ],
      }),
      { httpMetadata: { contentType: "application/json" } },
    );
    const r = await call<{ succeeded: number; created: { note_id: string; card_id?: string }[] }>("apply_batch", { key });
    expect(r.succeeded).toBe(3);
    const [n0, n1] = r.created.map((c) => c.note_id);
    const rows = await sql<{ note_id: string; type: string; queue: string; due_at: number }>(
      "SELECT note_id, type, queue, due_at FROM cards WHERE note_id IN (?, ?)", n0, n1);
    const c0 = rows.find((x) => x.note_id === n0)!, c1 = rows.find((x) => x.note_id === n1)!;
    expect([c0.type, c0.queue, c1.type, c1.queue]).toEqual(["learning", "learning", "learning", "learning"]);
    expect(c0.due_at).toBeLessThan(c1.due_at); // card_ids come before note_ids
    const q = await buildQueue(db(), "d_fail", await loadSettings(db()), { n: 2 });
    const ids = (await sql<{ id: string }>("SELECT id FROM cards WHERE note_id IN (?, ?) ORDER BY due_at", n0, n1)).map((x) => x.id);
    expect(q.cards.map((c) => c.card.id)).toEqual(ids);
  });
});

describe("fail_cards: batches and the new-card limit", () => {
  beforeAll(async () => {
    const now = Date.now();
    const params = JSON.stringify([0.2172, 1.1771, 3.2602, 16.1507, 7.0114, 0.57, 2.0966, 0.0069, 1.5261, 0.112, 1.0178, 1.849, 0.1133, 0.3127, 2.2934, 0.2191, 3.0004, 0.7536, 0.3332, 0.1437, 0.2]);
    // One new card a day.
    await sql("INSERT INTO deck_configs VALUES ('dc_one','one',1,9999,'[1,10]','[10]',0.85,?,36500,5,?)", params, now);
    await sql("INSERT INTO decks (id, name, config_id, position) VALUES ('d_lim','Limit','dc_one',5), ('d_ord','Order','dc_1',6)");
    for (const i of [1, 2]) {
      await sql("INSERT INTO notes (id, word_form, reading, sentence, created_at, updated_at) VALUES (?, ?, '', 'x', ?, ?)", `n_l${i}`, `限${i}`, now, now);
      await sql("INSERT INTO cards (id, note_id, deck_id, type, queue, new_position, updated_at) VALUES (?, ?, 'd_lim', 'new', 'new', ?, ?)", `c_l${i}`, `n_l${i}`, i, now);
    }
    // A learning card already due in d_ord: everything one batch fails must come before it.
    await sql("INSERT INTO notes (id, word_form, reading, sentence, created_at, updated_at) VALUES ('n_o0','順','','x',?,?)", now, now);
    await sql("INSERT INTO cards (id, note_id, deck_id, type, queue, step, due_at, last_review_at, reps, updated_at) VALUES ('c_o0','n_o0','d_ord','learning','learning',0,?,?,1,?)", now - 60_000, now - 120_000, now);
  });

  it("serves a failed new card after the deck's new cards for today are used up", async () => {
    const s = await loadSettings(db());
    const ids = async () => (await buildQueue(db(), "d_lim", s, { n: 8 })).cards.map((c) => c.card.id);
    expect(await ids()).toEqual(["c_l1"]);
    const [{ version }] = await sql<{ version: number }>("SELECT version FROM cards WHERE id = 'c_l1'");
    await answerCard(db(), s, { cardId: "c_l1", grade: 3, reviewId: ulid(), durationMs: 1000, version });
    const q0 = await buildQueue(db(), "d_lim", s, { n: 8 });
    expect(q0.counts.new).toBe(0); // the limit is used up: c_l2 waits for tomorrow
    expect(q0.cards.map((c) => c.card.id)).not.toContain("c_l2");
    await call("fail_cards", { card_ids: ["c_l2"] });
    const q1 = await buildQueue(db(), "d_lim", s, { n: 8 });
    expect(q1.cards[0].card.id).toBe("c_l2");
    expect(q1.counts).toMatchObject({ new: 0 });
    expect(q1.counts.learning).toBeGreaterThanOrEqual(1);
  });

  it("keeps the order given across several fail_cards ops in one apply_batch", async () => {
    const key = `batches/${ulid()}.json`;
    await proxy.env.MEDIA.put(
      key,
      JSON.stringify({
        ops: [
          { op: "create_note", args: { word_form: "順一", reading: "じゅんいち", sentence: "<b>順一</b>", deck: "d_ord" } },
          { op: "fail_cards", args: { note_ids: ["$0"] } },
          { op: "create_note", args: { word_form: "順二", reading: "じゅんに", sentence: "<b>順二</b>", deck: "d_ord" } },
          { op: "create_note", args: { word_form: "順三", reading: "じゅんさん", sentence: "<b>順三</b>", deck: "d_ord" } },
          { op: "fail_cards", args: { note_ids: ["$2", "$3"] } },
        ],
      }),
      { httpMetadata: { contentType: "application/json" } },
    );
    const r = await call<{ succeeded: number; created: { note_id: string }[] }>("apply_batch", { key });
    expect(r.succeeded).toBe(5);
    const byNote = new Map((await sql<{ id: string; note_id: string }>("SELECT id, note_id FROM cards WHERE deck_id = 'd_ord'")).map((c) => [c.note_id, c.id]));
    const want = [...r.created.map((c) => byNote.get(c.note_id)), "c_o0"];
    const q = await buildQueue(db(), "d_ord", await loadSettings(db()), { n: 4 });
    expect(q.cards.map((c) => c.card.id)).toEqual(want);
  });
});
