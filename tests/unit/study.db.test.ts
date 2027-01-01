import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CRT, startD1, type D1Proxy } from "./support/d1";
import { ulid } from "ulid";
import { db, type Db } from "@/server/env";
import { login } from "@/server/auth";
import { moveCards } from "@/server/cards";
import { updateNote } from "@/server/notes";
import { answerCard, buildQueue, deckCounts, listDecks, loadSettings, undoLast, type AppSettings } from "@/server/study";
import { dayNumber, dayStartMs } from "@/lib/time";
import type { Grade } from "@/lib/fsrs";

// Review/undo/login paths against an in-memory D1 + R2 (wrangler's platform proxy, nothing persisted).
const TODAY = dayNumber(Date.now(), CRT);
let clock = dayStartMs(TODAY, CRT) + 8 * 3600_000; // 12:00 JST today; each answer moves it on a second
const tick = () => (clock += 1000);

let proxy: D1Proxy;
let d: Db;
let s: AppSettings;

const sql = <T = Record<string, unknown>>(q: string, ...binds: unknown[]) =>
  proxy.env.DB.prepare(q).bind(...binds).all<T>().then((r) => r.results);

async function addCard(deck: string, fields: Record<string, unknown>) {
  const noteId = ulid();
  const id = ulid();
  await sql("INSERT INTO notes (id, word_form, reading, sentence, created_at, updated_at) VALUES (?, 'w', 'w', 's', 0, 0)", noteId);
  const cols = { id, note_id: noteId, deck_id: deck, type: "new", queue: "new", updated_at: 0, ...fields };
  await sql(`INSERT INTO cards (${Object.keys(cols).join(", ")}) VALUES (${Object.keys(cols).map(() => "?").join(", ")})`, ...Object.values(cols));
  return { id, noteId };
}
const cardRow = async (id: string) => (await d.query.cards.findFirst({ where: (c, { eq }) => eq(c.id, id) }))!;
const answer = async (id: string, grade: Grade, now = tick()) =>
  answerCard(d, s, { cardId: id, grade, reviewId: ulid(), durationMs: 1000, version: (await cardRow(id)).version }, { now });
const first = async (deck: string, now: number) => (await buildQueue(d, deck, s, { n: 1, now })).cards[0]?.card;

beforeAll(async () => {
  proxy = await startD1();
  const DB = proxy.env.DB;
  const params = JSON.stringify([0.2172, 1.1771, 3.2602, 16.1507, 7.0114, 0.57, 2.0966, 0.0069, 1.5261, 0.112, 1.0178, 1.849, 0.1133, 0.3127, 2.2934, 0.2191, 3.0004, 0.7536, 0.3332, 0.1437, 0.2]);
  await DB.batch([
    DB.prepare("INSERT INTO settings VALUES ('crt_ms', ?)").bind(String(CRT)),
    DB.prepare("INSERT INTO deck_configs VALUES ('dc_1','c',10,9999,'[1,10]','[10]',0.85,?,36500,5,0)").bind(params),
    DB.prepare("INSERT INTO decks (id, name, config_id, position) VALUES ('d_a','A','dc_1',0), ('d_b','B','dc_1',1), ('d_c','C','dc_1',2)"),
  ]);
  d = db();
  s = await loadSettings(d);
}, 60_000);

afterAll(async () => {
  await proxy?.dispose();
});

describe("review paths on D1", () => {
  it("does not charge never-answered learning cards (null S/D) to the new-card limit", async () => {
    for (let i = 0; i < 12; i++) await addCard("d_a", { new_position: i });
    const learning = [];
    for (let i = 0; i < 2; i++) learning.push((await addCard("d_a", { type: "learning", queue: "learning", due_at: clock - 60_000 })).id);
    expect((await deckCounts(d, "d_a", s, clock)).counts).toMatchObject({ new: 10, learning: 2 });
    for (const id of learning) await answer(id, 3);
    expect((await deckCounts(d, "d_a", s, clock)).counts.new).toBe(10);
    const card = await first("d_a", clock);
    expect(card?.type).toBe("new");
    await answer(card!.id, 3);
    expect((await deckCounts(d, "d_a", s, clock)).counts.new).toBe(9);
  });

  it("lets only one of two concurrent answers to the same card version through", async () => {
    const { id } = await addCard("d_b", { type: "review", queue: "review", due_day: TODAY, interval_days: 10, stability: 12, difficulty: 5, last_review_at: clock - 10 * 86_400_000, reps: 4 });
    const v = (await cardRow(id)).version;
    const now = tick();
    const two = await Promise.allSettled([1, 2].map(() => answerCard(d, s, { cardId: id, grade: 3, reviewId: ulid(), durationMs: 1, version: v }, { now })));
    expect(two.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(two.find((r) => r.status === "rejected")?.reason).toMatchObject({ status: 409 });
    expect(await sql("SELECT COUNT(*) AS n FROM reviews WHERE card_id = ?", id)).toEqual([{ n: 1 }]);
    expect((await cardRow(id)).version).toBe(v + 1);

    // The same review id sent twice at once is one answer, reported as a duplicate.
    const reviewId = ulid();
    const again = await Promise.all(
      [1, 2].map(() => answerCard(d, s, { cardId: id, grade: 3, reviewId, durationMs: 1, version: v + 1 }, { now: now + 1 })),
    );
    expect(again.map((r) => r.duplicate).sort()).toEqual([false, true]);
    expect(await sql("SELECT COUNT(*) AS n FROM reviews WHERE card_id = ?", id)).toEqual([{ n: 2 }]);
  });

  it("undo keeps later tag edits and removes only the tags the answer added", async () => {
    const { id, noteId } = await addCard("d_b", { type: "learning", queue: "learning", due_at: clock, stability: 1, difficulty: 5, last_review_at: clock - 600_000, reps: 1 });
    await answer(id, 3);
    const note = (await d.query.notes.findFirst({ where: (n, { eq }) => eq(n.id, noteId) }))!;
    await updateNote(d, noteId, note.version, { tags: ["grammar"] });
    await undoLast(d, tick());
    expect((await cardRow(id)).type).toBe("learning");
    expect(await sql("SELECT tags_json FROM notes WHERE id = ?", noteId)).toEqual([{ tags_json: '["grammar"]' }]);

    // Mortician ignores a card still in its first learning steps: three Agains leave it in learning, untagged.
    for (let i = 0; i < 3; i++) expect(await answer(id, 1)).toMatchObject({ buried: false });
    expect((await cardRow(id)).queue).toBe("learning");
    expect(await sql("SELECT tags_json FROM notes WHERE id = ?", noteId)).toEqual([{ tags_json: '["grammar"]' }]);
  });

  it("Mortician: the third Again on a graduated card in one day buries and tags; undo takes it back", async () => {
    const { id, noteId } = await addCard("d_b", { type: "review", queue: "review", due_day: TODAY, interval_days: 5, stability: 6, difficulty: 5, last_review_at: clock - 5 * 86_400_000, reps: 3 });
    expect(await answer(id, 1)).toMatchObject({ buried: false });
    expect(await answer(id, 1)).toMatchObject({ buried: false });
    expect(await answer(id, 1)).toMatchObject({ buried: true });
    expect(JSON.parse((await sql<{ tags_json: string }>("SELECT tags_json FROM notes WHERE id = ?", noteId))[0].tags_json)).toContain("potential_leech");
    await undoLast(d, tick());
    expect(await cardRow(id)).toMatchObject({ type: "relearning", queue: "learning" });
    expect(JSON.parse((await sql<{ tags_json: string }>("SELECT tags_json FROM notes WHERE id = ?", noteId))[0].tags_json)).not.toContain("potential_leech");
  });

  it("refuses to undo an answer when the card changed afterwards", async () => {
    const { id } = await addCard("d_b", { type: "review", queue: "review", due_day: TODAY, interval_days: 5, stability: 6, difficulty: 5, last_review_at: clock - 5 * 86_400_000, reps: 3 });
    await answer(id, 3);
    await moveCards(d, { card_ids: [id] }, "d_c");
    await expect(undoLast(d, tick())).rejects.toMatchObject({ status: 409 });
    expect((await cardRow(id)).deckId).toBe("d_c");
    expect(await sql("SELECT COUNT(*) AS n FROM reviews WHERE card_id = ?", id)).toEqual([{ n: 1 }]);
  });

  it("does not learn ahead across the 04:00 rollover", async () => {
    await sql("INSERT INTO decks (id, name, config_id, position) VALUES ('d_la','LA','dc_1',3)");
    const tomorrow = dayStartMs(TODAY + 1, CRT);
    const { id } = await addCard("d_la", { type: "learning", queue: "learning", due_at: tomorrow, stability: 1, difficulty: 5, last_review_at: tomorrow - 600_000, reps: 1 });
    const before = await buildQueue(d, "d_la", s, { now: tomorrow - 5 * 60_000 });
    expect(before.cards).toEqual([]);
    expect(before.counts.learning).toBe(0);
    expect(before.nextLearningAt).toBe(tomorrow);
    const after = await buildQueue(d, "d_la", s, { now: tomorrow + 1000 });
    expect(after.cards.map((q) => q.card.id)).toEqual([id]);
    expect(after.counts.learning).toBe(1);
  });
});

describe("review queue on D1", () => {
  const ids = (q: { cards: { card: { id: string } }[] }) => q.cards.map((x) => x.card.id);
  let deck: string;
  let learn: string[], revs: string[], news: string[], ahead: string;
  beforeAll(async () => {
    deck = `d_q${ulid()}`;
    await sql("INSERT INTO decks (id, name, config_id, position) VALUES (?, 'Q', 'dc_1', 9)", deck);
    const rev = (i: number) => ({ type: "review", queue: "review", due_day: TODAY - i, interval_days: 5, stability: 6, difficulty: 5, last_review_at: clock - 5 * 86_400_000, reps: 3 });
    learn = [(await addCard(deck, { type: "learning", queue: "learning", due_at: clock - 60_000, stability: 1, difficulty: 5, reps: 1 })).id,
      (await addCard(deck, { type: "learning", queue: "learning", due_at: clock - 120_000, stability: 1, difficulty: 5, reps: 1 })).id].reverse();
    revs = [];
    for (let i = 0; i < 3; i++) revs.push((await addCard(deck, rev(3 - i))).id);
    news = [];
    for (let i = 0; i < 12; i++) news.push((await addCard(deck, { new_position: i })).id);
    ahead = (await addCard(deck, { type: "learning", queue: "learning", due_at: clock + 5 * 60_000, stability: 1, difficulty: 5, reps: 1 })).id;
    await addCard(deck, { type: "learning", queue: "learning", due_at: clock + 3 * 3600_000, stability: 1, difficulty: 5, reps: 1 });
    await addCard(deck, { type: "review", queue: "suspended", due_day: TODAY, interval_days: 5, stability: 6, difficulty: 5, reps: 3 });
  });

  it("orders due learning, then new/review by their share within today's limits, then learn-ahead", async () => {
    const newFirst = await buildQueue(d, deck, s, { n: 12, now: clock, random: () => 0 });
    expect(newFirst.counts).toEqual({ new: 10, learning: 3, review: 3 });
    expect(ids(newFirst)).toEqual([...learn, ...news.slice(0, 10)]);
    const revFirst = await buildQueue(d, deck, s, { n: 12, now: clock, random: () => 0.999 });
    expect(ids(revFirst).slice(0, 5)).toEqual([...learn, ...revs]);
    const all = await buildQueue(d, deck, s, { n: 12, exclude: news.slice(0, 7), now: clock, random: () => 0 });
    // Held new cards still use up the limit: 10 - 7 = 3 more, then the reviews, then learn-ahead.
    expect(ids(all)).toEqual([...learn, ...news.slice(7, 10), ...revs, ahead]);
    expect(all.counts).toEqual(newFirst.counts);
    expect(all.nextLearningAt).toBe(clock - 120_000);
    const q = all.cards[0];
    expect(q.note.id).toBeTruthy();
    expect(Object.keys(q.intervals)).toEqual(["1", "2", "3", "4"]);
  });

  it("caps at n, puts a forced card first and agrees with deckCounts/listDecks", async () => {
    const q = await buildQueue(d, deck, s, { n: 3, forced: news[11], exclude: [learn[0]], now: clock, random: () => 0 });
    expect(ids(q)).toEqual([news[11], learn[1], news[0]]);
    expect((await deckCounts(d, deck, s, clock)).counts).toEqual(q.counts);
    expect((await listDecks(d, s, clock)).find((x) => x.id === deck)?.counts).toEqual(q.counts);
    await expect(buildQueue(d, "d_missing", s, { now: clock })).rejects.toMatchObject({ status: 404 });
  });
});

describe("notes for the AI on D1", () => {
  const ids = (q: { cards: { card: { id: string } }[] }) => q.cards.map((x) => x.card.id);
  const noteFor = (noteId: string, text: string) => updateNote(d, noteId, undefined, { ai_instructions: text });

  it("holds a card out of the queue and the counts, scheduling unchanged, until the note is cleared", async () => {
    const deck = `d_ai${ulid()}`;
    await sql("INSERT INTO decks (id, name, config_id, position) VALUES (?, 'AI', 'dc_1', 10)", deck);
    const rev = { type: "review", queue: "review", due_day: TODAY - 2, interval_days: 5, stability: 6, difficulty: 5, last_review_at: clock - 5 * 86_400_000, reps: 3 };
    // Different days: reviews due the same day come in random order.
    const [r1, r2] = [await addCard(deck, rev), await addCard(deck, { ...rev, due_day: TODAY - 1 })];
    const l1 = await addCard(deck, { type: "learning", queue: "learning", due_at: clock - 60_000, stability: 1, difficulty: 5, reps: 1 });
    const news = [];
    for (let i = 0; i < 12; i++) news.push(await addCard(deck, { new_position: i }));
    const base = await buildQueue(d, deck, s, { n: 12, now: clock, random: () => 0 });
    expect(base.counts).toEqual({ new: 10, learning: 1, review: 2 });

    const held = [r1, l1, news[0]];
    for (const c of held) await noteFor(c.noteId, "Audio too slow.");
    const q = await buildQueue(d, deck, s, { n: 12, now: clock, random: () => 0 });
    // The new limit still allows 10: the next new card takes the held one's place.
    expect(q.counts).toEqual({ new: 10, learning: 0, review: 1 });
    expect(ids(q)).toEqual([...news.slice(1, 11).map((c) => c.id), r2.id]);
    expect(q.nextLearningAt).toBeNull(); // a held learning card does not wake the reviewer
    expect((await deckCounts(d, deck, s, clock)).counts).toEqual(q.counts);
    expect((await listDecks(d, s, clock)).find((x) => x.id === deck)?.counts).toEqual(q.counts);
    // Neither forced (?card=, undo) nor charged to the limits when the client still holds it.
    expect(ids(await buildQueue(d, deck, s, { n: 2, forced: r1.id, now: clock, random: () => 0 }))).toEqual([news[1].id, news[2].id]);
    expect(ids(await buildQueue(d, deck, s, { n: 12, exclude: [news[0].id, r1.id], now: clock, random: () => 0 }))).toEqual(ids(q));

    expect(await cardRow(r1.id)).toMatchObject({ type: "review", queue: "review", dueDay: TODAY - 2 });
    for (const c of held) await noteFor(c.noteId, "");
    expect((await deckCounts(d, deck, s, clock)).counts).toEqual(base.counts);
    expect(ids(await buildQueue(d, deck, s, { n: 12, now: clock, random: () => 0 }))).toEqual(ids(base));
  });

  it("still takes an answer for a held card (save + Fail), and keeps it out afterwards", async () => {
    const deck = `d_ai${ulid()}`;
    await sql("INSERT INTO decks (id, name, config_id, position) VALUES (?, 'AI2', 'dc_1', 11)", deck);
    const c = await addCard(deck, { type: "review", queue: "review", due_day: TODAY, interval_days: 5, stability: 6, difficulty: 5, last_review_at: clock - 5 * 86_400_000, reps: 3 });
    await noteFor(c.noteId, "Wrong reading.");
    expect(await answer(c.id, 1)).toMatchObject({ duplicate: false });
    expect(await cardRow(c.id)).toMatchObject({ type: "relearning", queue: "learning" });
    const later = await buildQueue(d, deck, s, { now: clock + 3600_000 });
    expect(later.cards).toEqual([]);
    expect(later.counts).toEqual({ new: 0, learning: 0, review: 0 });
    await noteFor(c.noteId, "");
    expect(ids(await buildQueue(d, deck, s, { now: clock + 3600_000 }))).toEqual([c.id]);
  });
});

describe("note media refs on D1", () => {
  it("adjusts ref counts only for the note update that wins a race", async () => {
    const { noteId } = await addCard("d_c", {});
    const keys = [`media/${ulid()}.png`, `media/${ulid()}.png`];
    for (const k of keys) await proxy.env.MEDIA.put(k, "PNG", { httpMetadata: { contentType: "image/png" } });
    const res = await Promise.allSettled(keys.map((k) => updateNote(d, noteId, 1, { picture_key: k })));
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const [{ picture_key }] = await sql<{ picture_key: string }>("SELECT picture_key FROM notes WHERE id = ?", noteId);
    expect(await sql("SELECT key, ref_count FROM media WHERE key IN (?, ?)", ...keys)).toEqual([{ key: picture_key, ref_count: 1 }]);
  });
});

describe("a video's saved cards (Watch: Review N now)", () => {
  it("limits the queue to that video's saved cards, ignores the new-card limit, and schedules them as usual", async () => {
    const params = JSON.stringify([0.2172, 1.1771, 3.2602, 16.1507, 7.0114, 0.57, 2.0966, 0.0069, 1.5261, 0.112, 1.0178, 1.849, 0.1133, 0.3127, 2.2934, 0.2191, 3.0004, 0.7536, 0.3332, 0.1437, 0.2]);
    await sql("INSERT INTO deck_configs VALUES ('dc_0','no new',0,9999,'[1,10]','[10]',0.85,?,36500,5,0)", params);
    await sql("INSERT INTO decks (id, name, config_id, position) VALUES ('d_v','V','dc_0',3)");
    const video = ulid();
    await sql(
      `INSERT INTO videos (id, youtube_id, title, duration_s, difficulty, video_key, help_json, transcript_json, created_at, updated_at)
       VALUES (?, 'yt_subset01', 'A video', 60, 'medium', 'video/x.mp4', '{"segments":[]}', '{"cues":[]}', 0, 0)`,
      video,
    );
    const link = (noteId: string | null, state: string, i: number) =>
      sql("INSERT INTO video_cards (id, video_id, position, word_form, payload_json, state, note_id, created_at, updated_at) VALUES (?, ?, ?, 'w', '{}', ?, ?, 0, 0)", ulid(), video, i, state, noteId);

    const other = [];
    for (let i = 0; i < 5; i++) other.push((await addCard("d_v", { new_position: i })).id); // ahead of the video's cards
    const saved = [];
    for (let i = 0; i < 3; i++) {
      const c = await addCard("d_v", { new_position: 10 + i });
      // The last one: an existing new card Save moved to the front rather than a note it made.
      await link(c.noteId, i === 2 ? "moved" : "added", i);
      saved.push(c.id);
    }
    // Saved earlier and already reviewed (not due): counted, never shown.
    const reviewed = await addCard("d_v", { type: "review", queue: "review", due_day: TODAY + 5, stability: 10, difficulty: 5 });
    await link(reviewed.noteId, "added", 3);
    // Saved, then a note for the AI holds it: neither shown nor counted.
    const held = await addCard("d_v", { new_position: 20 });
    await link(held.noteId, "added", 4);
    await sql("UPDATE notes SET ai_instructions = 'fix' WHERE id = ?", held.noteId);
    // Skipped (never became a note) and a saved card moved to another deck: not part of this deck's subset.
    await link(null, "skipped", 5);
    const moved = await addCard("d_c", {});
    await link(moved.noteId, "added", 6);

    const ids = (q: { cards: { card: { id: string } }[] }) => q.cards.map((c) => c.card.id);
    // The deck's new limit is 0: the whole deck shows nothing new today.
    expect(ids(await buildQueue(d, "d_v", s, { n: 12, now: clock }))).toEqual([]);

    const q = await buildQueue(d, "d_v", s, { n: 12, now: clock, video });
    expect(ids(q)).toEqual(saved);
    expect(q.counts).toEqual({ new: 3, learning: 0, review: 0 });
    expect(q.video).toEqual({ id: video, title: "A video", total: 4 });
    // The client's held cards still leave the queue and its share of the counts.
    expect(ids(await buildQueue(d, "d_v", s, { n: 12, now: clock, video, exclude: [saved[0]] }))).toEqual(saved.slice(1));
    // Undo is global: a restored card from outside the video (same deck) still shows first, without touching the counts.
    const undone = await buildQueue(d, "d_v", s, { n: 12, now: clock, video, forced: other[0] });
    expect(ids(undone)).toEqual([other[0], ...saved]);
    expect(undone.counts).toEqual({ new: 3, learning: 0, review: 0 });
    // Not a card of another deck, though (the client navigates there instead).
    expect(ids(await buildQueue(d, "d_v", s, { n: 12, now: clock, video, forced: moved.id }))).toEqual(saved);

    // Answered with the normal scheduler: Easy graduates the card out of the session, Again keeps it in learning.
    await answer(saved[0], 4, clock);
    await answer(saved[1], 1, clock);
    expect(await cardRow(saved[0])).toMatchObject({ queue: "review" });
    expect(await cardRow(saved[1])).toMatchObject({ queue: "learning" });
    const after = await buildQueue(d, "d_v", s, { n: 12, now: clock, video });
    expect(new Set(ids(after))).toEqual(new Set([saved[1], saved[2]]));
    expect(ids(after)).not.toContain(saved[0]);
    expect(after.counts).toMatchObject({ new: 1, learning: 1 });

    await expect(buildQueue(d, "d_v", s, { n: 12, now: clock, video: "no-such-video" })).rejects.toMatchObject({ status: 404 });
  });
});

describe("login lockout on D1", () => {
  it("counts concurrent guesses atomically, so at most 10 are checked per window", async () => {
    const results = await Promise.all(Array.from({ length: 25 }, () => login("not-the-password")));
    expect(results.filter((r) => !r.ok && r.reason === "wrong")).toHaveLength(10);
    expect(results.filter((r) => !r.ok && r.reason === "locked")).toHaveLength(15);
    expect(await login("local-dev-password")).toEqual({ ok: false, reason: "locked" });
  });

  it("does not count a successful sign-in towards the lockout", async () => {
    await sql("DELETE FROM login_attempts");
    for (let i = 0; i < 12; i++) expect(await login("local-dev-password")).toMatchObject({ ok: true, cookie: expect.stringMatching(/^ca_session=.+; HttpOnly; Secure; SameSite=Lax$/) });
    expect(await sql("SELECT count FROM login_attempts")).toEqual([{ count: 0 }]);
  });
});
