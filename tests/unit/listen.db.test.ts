import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import worker from "@/worker/index";
import { db } from "@/server/env";
import { buildMcpServer } from "@/server/mcp";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "@/db/schema";
import { BOOKS_DECK_NAME } from "@/lib/listen";
import { makeCardFromHighlight } from "@/server/listen/cards";
import { CRT, ROOT, startD1, type D1Proxy } from "./support/d1";

// 聴く end to end on an in-memory D1 + R2: the fixture book
// in the second D1 and bucket, read over /api/listen and the MCP tools; translations, covers, highlights and Make card.
const ORIGIN = "https://tango.test";
const PASSWORD = ["local", "dev", "password"].join("-");
const FIX = path.join(ROOT, "tests/fixtures/listen");
const fixture = JSON.parse(readFileSync(path.join(FIX, "book.json"), "utf8"));
const MP3 = new Uint8Array(readFileSync(path.join(FIX, "chapter-01.mp3")));
// A 1×1 PNG.
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

let proxy: D1Proxy;
let client: Client;
let cookie = "";
let bookId = 0;
let trackId = 0;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
async function call(method: string, p: string, body?: object) {
  const res = await worker.fetch(
    new Request(ORIGIN + p, {
      method,
      headers: { cookie, ...(method !== "GET" ? { origin: ORIGIN } : {}), ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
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
/** A D1 whose statements matching `pattern` wait for `gate` before running (calling `onHold` when the first one does).
 *  Statements run in a batch are not held. */
function gated(real: D1Database, pattern: RegExp, gate: Promise<void>, onHold: () => void): D1Database {
  const hold = (st: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(st, {
      get(t, k) {
        if (k === "bind") return (...v: unknown[]) => hold(t.bind(...v));
        if (k === "run" || k === "all" || k === "raw" || k === "first")
          return async (...v: unknown[]) => {
            onHold();
            await gate;
            return (t[k] as (...x: unknown[]) => unknown).apply(t, v);
          };
        const v = Reflect.get(t, k, t);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
  return new Proxy(real, {
    get(t, k) {
      if (k === "prepare") return (q: string) => (pattern.test(q) ? hold(t.prepare(q)) : t.prepare(q));
      const v = Reflect.get(t, k, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}
const tango = (q: string, ...b: unknown[]) => proxy.env.DB.prepare(q).bind(...b).all<Json>().then((r) => r.results);

beforeAll(async () => {
  proxy = await startD1();
  const DB = proxy.env.DB;
  const AB = proxy.env.DB;
  const params = JSON.stringify([0.2172, 1.1771, 3.2602, 16.1507, 7.0114, 0.57, 2.0966, 0.0069, 1.5261, 0.112, 1.0178, 1.849, 0.1133, 0.3127, 2.2934, 0.2191, 3.0004, 0.7536, 0.3332, 0.1437, 0.2]);
  await DB.batch([
    DB.prepare("INSERT INTO settings VALUES ('crt_ms', ?)").bind(String(CRT)),
    DB.prepare("INSERT INTO deck_configs VALUES ('dc_1','c',10,9999,'[1,10]','[10]',0.85,?,36500,5,0)").bind(params),
    DB.prepare("INSERT INTO decks (id, name, config_id, position) VALUES ('d_main','Main','dc_1',0)"),
    // A note the learner already has: 部品 (so its highlight links instead of making a second card), and 唯一 (a known word).
    DB.prepare(`INSERT INTO notes (id, word_form, reading, sentence, created_at, updated_at) VALUES ('n_buhin','部品','ぶひん','部品',0,0), ('n_yuiitsu','唯一','ゆいいつ','唯一',0,0), ('n_konbini','コンビニ','コンビニ','コンビニ',0,0)`),
    DB.prepare(`INSERT INTO cards (id, note_id, deck_id, type, queue, new_position, updated_at) VALUES ('c_b','n_buhin','d_main','new','new',1,0), ('c_y','n_yuiitsu','d_main','new','new',2,0), ('c_k','n_konbini','d_main','new','new',3,0)`),
  ]);

  // The fixture book.
  const { book } = fixture;
  const t = fixture.tracks[0];
  bookId = (await AB.prepare("INSERT INTO books (slug, title, author, audio_path, shelf) VALUES (?, ?, ?, ?, ?) RETURNING id").bind(book.slug, book.title, book.author, "x", "listening").first<{ id: number }>())!.id;
  const key = `audio/${book.slug}/${t.filename}`;
  await proxy.env.AUDIOBOOKS_MEDIA.put(key, MP3, { httpMetadata: { contentType: "audio/mpeg" } });
  trackId = (await AB.prepare(
    `INSERT INTO tracks (book_id, sort_index, filename, title, duration_ms, audio_key, file_rel_path, size_bytes, uploaded, is_available, status, word_count, segmentation_version)
     VALUES (?, 0, ?, ?, ?, ?, ?, ?, 1, 1, 'completed', 0, 4) RETURNING id`,
  )
    .bind(bookId, t.filename, t.title, t.duration_ms, key, `x/${t.filename}`, MP3.byteLength)
    .first<{ id: number }>())!.id;
  let wi = 0;
  for (const [si, s] of t.sentences.entries()) {
    const sid = (await AB.prepare("INSERT INTO sentences (track_id, sentence_index, text, start_ms, end_ms) VALUES (?, ?, ?, ?, ?) RETURNING id").bind(trackId, si, s.text, s.start_ms, s.end_ms).first<{ id: number }>())!.id;
    await AB.batch(s.words.map((w: Json) => AB.prepare("INSERT INTO words (track_id, sentence_id, word_index, text, start_ms, end_ms) VALUES (?, ?, ?, ?, ?, ?)").bind(trackId, sid, wi++, w.text, w.start_ms, w.end_ms)));
  }
  await AB.batch(
    fixture.explanations.map((e: Json) =>
      AB.prepare("INSERT INTO explanation_cache (cache_key, model, provider_version, word, sentence, result_json) VALUES (?, 'fixture', 'fixture:prompt-v1', ?, ?, ?)").bind(
        `fixture:${e.word}`,
        e.word,
        t.sentences.find((s: Json) => s.words.some((w: Json) => w.text === e.word))!.text,
        JSON.stringify({ wordForm: e.word, reading: e.reading, dictionaryForm: e.dictionaryForm, definitionEn: e.definitionEn, explanationJa: e.explanationJa, contextEn: e.contextEn }),
      ),
    ),
  );

  const login = await call("POST", "/api/login", { password: PASSWORD });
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

const sentence = (i: number) => fixture.tracks[0].sentences[i];
const wordOf = (si: number, text: string) => {
  const s = sentence(si);
  const words = fixture.tracks[0].sentences.flatMap((x: Json) => x.words);
  return { w: s.words.find((w: Json) => w.text === text), globalIndex: words.findIndex((w: Json) => w === s.words.find((x: Json) => x.text === text)) };
};

describe("聴く: reading", () => {
  it("needs a session", async () => {
    const saved = cookie;
    cookie = "";
    expect((await call("GET", "/api/listen/books")).status).toBe(401);
    cookie = saved;
  });

  it("lists the book and its chapter, and the transcript with known words", async () => {
    const r = await call("GET", "/api/listen/books");
    expect(r.status).toBe(200);
    expect(r.json.books).toHaveLength(1);
    expect(r.json.books[0]).toMatchObject({ id: bookId, title: fixture.book.title, trackCount: 1, coverUrl: null });
    const b = await call("GET", `/api/listen/books/${bookId}`);
    expect(b.json.book.tracks.map((t: Json) => t.id)).toEqual([trackId]);
    const tx = await call("GET", `/api/listen/tracks/${trackId}/transcript`);
    expect(tx.json.sentences).toHaveLength(3);
    expect(tx.json.sentences[1].words.length).toBe(sentence(1).words.length);
    expect(tx.json.translations).toEqual({});
    // Known: kanji words whose exact form is a live note's word_form.
    expect(tx.json.known.sort()).toEqual(["唯一", "部品"]);
  });

  it("serves the chapter audio with Range", async () => {
    const r = await worker.fetch(
      new Request(`${ORIGIN}/api/listen/audio/${trackId}`, { headers: { cookie, range: "bytes=0-999" } }) as unknown as Parameters<typeof worker.fetch>[0],
      proxy.env,
      proxy.ctx as unknown as ExecutionContext,
    );
    expect(r.status).toBe(206);
    expect(r.headers.get("content-range")).toBe(`bytes 0-999/${MP3.byteLength}`);
    expect((await r.arrayBuffer()).byteLength).toBe(1000);
  });

  it("saves and restores the listening position", async () => {
    const put = await call("PUT", "/api/listen/progress", { bookId, trackId, positionMs: 4200, playbackRate: 1.25 });
    expect(put.status).toBe(200);
    const get = await call("GET", `/api/listen/progress?bookId=${bookId}`);
    expect(get.json.progress).toMatchObject({ trackId, positionMs: 4200, playbackRate: 1.25 });
    const recent = await mcp("recent_listening", {});
    expect(recent.recent[0]).toMatchObject({ bookId, positionMs: 4200 });
  });

  it("explains a word from the shared cache", async () => {
    const r = await call("POST", "/api/listen/explain", { word: "振る舞う", sentence: sentence(1).text, previous: sentence(0).text, next: sentence(2).text });
    expect(r.status).toBe(200);
    expect(r.json.cached).toBe(true);
    expect(r.json.explanation.reading).toBe("ふるまう");
  });

  it("MCP: lists the Listen tools, books, transcripts and searches", async () => {
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const n of ["list_books", "get_book", "get_transcript", "search_transcripts", "recent_listening", "list_highlights", "list_untranslated", "put_translations", "set_book_cover", "make_card_from_highlight"])
      expect(names).toContain(n);
    expect((await mcp("list_books", {})).books[0]).toMatchObject({ id: bookId, slug: fixture.book.slug });
    expect((await mcp("get_book", { book: fixture.book.slug })).tracks).toHaveLength(1);
    const tx = await mcp("get_transcript", { track_id: trackId, from_sentence: 1, to_sentence: 1 });
    expect(tx.sentences.map((s: Json) => s.text)).toEqual([sentence(1).text]);
    expect(tx.sentences[0].words).toBeUndefined();
    const found = await mcp("search_transcripts", { query: "部品" });
    expect(found.total).toBe(1);
    expect(found.matches[0].url).toBe(`/listen/book/${bookId}?track=${trackId}&t=${sentence(1).start_ms}`);
    await expect(mcp("get_book", { book: "no-such-book" })).rejects.toThrow(/No book/);
  });
});

describe("聴く: translations", () => {
  it("lists what is missing, saves English, and the player gets it", async () => {
    const before = await mcp("list_untranslated", { book: bookId });
    expect(before.total_untranslated).toBe(3);
    expect(before.tracks[0].missing.map((m: Json) => m.index)).toEqual([0, 1, 2]);
    const put = await mcp("put_translations", { track_id: trackId, translations: [{ index: 0, en: "The sounds flow into me." }, { index: 1, en: "Being a clerk is the only way." }] });
    expect(put).toMatchObject({ track_id: trackId, written: 2 });
    const after = await mcp("list_untranslated", { track_id: trackId });
    expect(after.tracks[0].missing.map((m: Json) => m.index)).toEqual([2]);
    const tx = await call("GET", `/api/listen/tracks/${trackId}/transcript`);
    expect(tx.json.translations).toEqual({ 0: "The sounds flow into me.", 1: "Being a clerk is the only way." });
    expect((await mcp("get_transcript", { track_id: trackId, to_sentence: 0 })).sentences[0].en).toBe("The sounds flow into me.");
  });

  it("refuses an index that is not in the transcript, and needs book or track", async () => {
    await expect(mcp("put_translations", { track_id: trackId, translations: [{ index: 9, en: "x" }] })).rejects.toThrow(/9/);
    await expect(mcp("list_untranslated", {})).rejects.toThrow(/book or track_id/);
  });
});

describe("聴く: covers", () => {
  it("stores a base64 image under covers/ and shows it in the library", async () => {
    const r = await mcp("set_book_cover", { book: bookId, image_base64: `data:image/png;base64,${PNG_B64}` });
    expect(r.cover_key).toMatch(new RegExp(`^covers/${bookId}/[0-9A-Z]{26}\\.png$`));
    expect(await proxy.env.MEDIA.head(r.cover_key)).not.toBeNull();
    const books = await call("GET", "/api/listen/books");
    expect(books.json.books[0].coverUrl).toBe(`/m/${r.cover_key}`);
    // A second cover replaces the first (and deletes it).
    const again = await mcp("set_book_cover", { book: bookId, image_base64: PNG_B64 });
    expect(await proxy.env.MEDIA.head(r.cover_key)).toBeNull();
    expect(await proxy.env.MEDIA.head(again.cover_key)).not.toBeNull();
  });

  it("refuses bytes that are not an image", async () => {
    await expect(mcp("set_book_cover", { book: bookId, image_base64: btoa("<html>not an image</html>") })).rejects.toThrow(/image/i);
    await expect(mcp("set_book_cover", { book: bookId })).rejects.toThrow();
  });
});

describe("聴く: highlights and Make card", () => {
  let hl = 0;
  const highlight = async (si: number, text: string, override?: Json) => {
    const s = sentence(si);
    const { w } = wordOf(si, text);
    const tx = await call("GET", `/api/listen/tracks/${trackId}/transcript`);
    const ws = tx.json.sentences[si];
    const word = ws.words.find((x: Json) => x.text === text);
    const ex = override ?? fixture.explanations.find((e: Json) => e.word === text) ?? { reading: "みる", dictionaryForm: "見る", definitionEn: "to see", explanationJa: "目で見ること", contextEn: "was looking" };
    return call("POST", "/api/listen/highlights", {
      trackId,
      wordId: word.id,
      sentenceId: ws.id,
      word: text,
      sentence: s.text,
      wordStartMs: w.start_ms,
      wordEndMs: w.end_ms,
      sentenceStartMs: s.start_ms,
      sentenceEndMs: s.end_ms,
      explanation: { wordForm: text, reading: ex.reading, dictionaryForm: ex.dictionaryForm, definitionEn: ex.definitionEn, explanationJa: ex.explanationJa, contextEn: ex.contextEn },
    });
  };

  it("saves a highlight that shows on the transcript and in list_highlights", async () => {
    const r = await highlight(1, "振る舞う");
    expect(r.status).toBe(201);
    hl = r.json.highlight.id;
    const tx = await call("GET", `/api/listen/tracks/${trackId}/transcript`);
    expect(tx.json.highlights).toEqual([expect.objectContaining({ id: hl, word: "振る舞う", noteId: null })]);
    const list = await mcp("list_highlights", { exported: false });
    expect(list.highlights.map((h: Json) => h.id)).toEqual([hl]);
  });

  it("makes a real card: Books deck, bold word, the sentence's audio clip, linked", async () => {
    const r = await call("POST", `/api/listen/highlights/${hl}/card`);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ status: "created", wordForm: "振る舞う", hasAudio: true });
    const [deck] = await tango("SELECT * FROM decks WHERE name = ?", BOOKS_DECK_NAME);
    expect(deck).toBeTruthy();
    const [note] = await tango("SELECT * FROM notes WHERE id = ?", r.json.noteId);
    expect(note).toMatchObject({ word_form: "振る舞う", reading: "ふるまう", sentence: "店長は、落ち着いて<b>振る舞う</b>ことを、古い時計の部品を直せる唯一のコツだと言った。" });
    expect(note.source_url).toBe(`/listen/book/${bookId}?track=${trackId}&t=${sentence(1).start_ms}`);
    const [card] = await tango("SELECT * FROM cards WHERE note_id = ?", note.id);
    expect(card).toMatchObject({ deck_id: deck.id, queue: "new" });
    // The clip: an mp3 of about the sentence (plus padding) in Tango's own bucket.
    expect(note.sentence_audio_key).toMatch(/^media\/[0-9A-Z]{26}\.mp3$/);
    const clip = new Uint8Array(await (await proxy.env.MEDIA.get(note.sentence_audio_key))!.arrayBuffer());
    expect(clip[0]).toBe(0xff);
    const bytesPerMs = MP3.byteLength / fixture.tracks[0].duration_ms;
    const expected = (sentence(1).end_ms - sentence(1).start_ms + 500) * bytesPerMs;
    expect(clip.byteLength).toBeGreaterThan(expected * 0.8);
    expect(clip.byteLength).toBeLessThan(expected * 1.25);
    // Linked through listen_cards; the highlight itself is not written.
    expect(await tango("SELECT highlight_id, note_id FROM listen_cards")).toEqual([{ highlight_id: hl, note_id: note.id }]);
    const exported = await mcp("list_highlights", { exported: true });
    expect(exported.highlights.map((h: Json) => [h.id, h.noteId])).toEqual([[hl, note.id]]);
  });

  it("is idempotent, and links a word the learner already has instead of a second card", async () => {
    const again = await mcp("make_card_from_highlight", { id: hl });
    expect(again.status).toBe("already");
    const dupe = await highlight(1, "部品");
    const linked = await mcp("make_card_from_highlight", { id: dupe.json.highlight.id });
    expect(linked).toMatchObject({ status: "linked", noteId: "n_buhin" });
    expect((await tango("SELECT count(*) AS n FROM notes WHERE word_form = '部品'"))[0].n).toBe(1);
  });

  it("a katakana word the learner already has is linked, not made twice", async () => {
    const h = await highlight(0, "コンビニ", { reading: "コンビニ", dictionaryForm: "コンビニ", definitionEn: "convenience store", explanationJa: "コンビニエンスストア", contextEn: "the store" });
    expect(await mcp("make_card_from_highlight", { id: h.json.highlight.id })).toMatchObject({ status: "linked", noteId: "n_konbini" });
    expect((await tango("SELECT count(*) AS n FROM notes WHERE word_form = 'コンビニ'"))[0].n).toBe(1);
  });

  it("Make all: several at once, a missing one reported, not fatal", async () => {
    const h = await highlight(2, "不思議");
    const r = await call("POST", "/api/listen/cards", { ids: [h.json.highlight.id, 999999] });
    expect(r.status).toBe(200);
    expect(r.json.created).toBe(1);
    expect(r.json.results[1]).toMatchObject({ highlightId: 999999, error: expect.stringMatching(/999999/) });
  });

  it("makes a new card when the linked note was deleted", async () => {
    const [link] = await tango("SELECT note_id FROM listen_cards WHERE highlight_id = ?", hl);
    await proxy.env.DB.prepare("UPDATE notes SET deleted_at = 1 WHERE id = ?").bind(link.note_id).run();
    // The deleted note no longer counts: no noteId on the mark or the highlight, and it is "not exported" again.
    const tx = await call("GET", `/api/listen/tracks/${trackId}/transcript`);
    expect(tx.json.highlights.find((m: Json) => m.id === hl).noteId).toBeNull();
    expect((await mcp("list_highlights", { exported: false })).highlights.map((h: Json) => h.id)).toContain(hl);
    expect((await mcp("list_highlights", { exported: true })).highlights.map((h: Json) => h.id)).not.toContain(hl);
    const r = await mcp("make_card_from_highlight", { id: hl });
    expect(r.status).toBe("created");
    expect(r.noteId).not.toBe(link.note_id);
    expect(await tango("SELECT note_id FROM listen_cards WHERE highlight_id = ?", hl)).toEqual([{ note_id: r.noteId }]);
    expect((await mcp("make_card_from_highlight", { id: hl })).status).toBe("already");
  });

  it("two Make card calls at once make one note: the other answers already", async () => {
    const h = await highlight(0, "流れ込んで");
    const id = h.json.highlight.id;
    // Call B reads the highlight (no link yet), then is held at its first write to listen_cards until call A has made
    // its card: the interleaving of a double tap where B's write lands after A's commit.
    let reached!: () => void;
    let release!: () => void;
    const atGate = new Promise<void>((r) => (reached = r));
    const gate = new Promise<void>((r) => (release = r));
    const b = makeCardFromHighlight(drizzle(gated(proxy.env.DB, /^delete from "listen_cards"/i, gate, () => reached()), { schema }), id);
    await atGate;
    const a = await mcp("make_card_from_highlight", { id });
    release();
    const bResult = await b;
    expect(a.status).toBe("created");
    expect(bResult).toMatchObject({ status: "already", noteId: a.noteId });
    // The conjugated word in the sentence, the dictionary form on the card, with that form's reading.
    expect(await tango("SELECT id, reading FROM notes WHERE word_form = '流れ込む' AND deleted_at IS NULL")).toEqual([{ id: a.noteId, reading: "ながれこむ" }]);
    expect(await tango("SELECT note_id FROM listen_cards WHERE highlight_id = ?", id)).toEqual([{ note_id: a.noteId }]);
  });

  it("two Make card calls started together: one note, one link", async () => {
    const h = await highlight(2, "聞いていた", { reading: "きいていた", dictionaryForm: "聞く", definitionEn: "to listen", explanationJa: "音や声に耳を向けること", contextEn: "was listening" });
    const id = h.json.highlight.id;
    const [a, b] = await Promise.all([mcp("make_card_from_highlight", { id }), call("POST", `/api/listen/highlights/${id}/card`).then((r) => r.json)]);
    expect([a.status, b.status].sort()).toEqual(["already", "created"]);
    expect(a.noteId).toBe(b.noteId);
    expect(await tango("SELECT note_id FROM listen_cards WHERE highlight_id = ?", id)).toEqual([{ note_id: a.noteId }]);
    expect(await tango("SELECT id FROM notes WHERE word_form = '聞く'")).toEqual([{ id: a.noteId }]);
  });

  it("deleting a highlight drops its link", async () => {
    expect((await call("DELETE", `/api/listen/highlights/${hl}`)).status).toBe(200);
    expect(await tango("SELECT * FROM listen_cards WHERE highlight_id = ?", hl)).toEqual([]);
  });
});
