import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backoff, ReviewQueue, SERVER_TRIES, STALL_MS, type Res, type Restore, type Store, type Stored, type Transport } from "../../web/src/queue";
import type { AnswerBody, AnswerResponse, Counts, QItem, QueueResponse, UndoResponse } from "../../web/src/types";

// Learning cards are due now unless given a later dueAt.
const item = (id: string, type: QItem["card"]["type"] = "review", version = 1, dueAt = /learning/.test(type) ? Date.now() : null): QItem => ({
  card: { id, version, type, dueAt },
  note: { id: `n${id}`, sentenceAudioUrl: `/m/media/${id}.mp3` } as QItem["note"],
  intervals: { "1": "1m", "2": "6m", "3": "1d", "4": "4d" },
});
const ok = <T>(body: T): Res<T> => ({ status: 200, ok: true, body: body as T & { error?: string } });
const err = (status: number, error = "nope"): Res<never> => ({ status, ok: false, body: { error } as never });
const queue = (ids: (string | QItem)[], counts?: Partial<Counts>, nextLearningAt: number | null = null): QueueResponse => ({
  cards: ids.map((i) => (typeof i === "string" ? item(i) : i)),
  counts: { new: 0, learning: 0, review: ids.length, ...counts },
  nextLearningAt,
  wakeAt: null,
  serverNow: Date.now(),
});

type Call<A, R> = { arg: A; resolve: (r: R) => void; reject: (e: unknown) => void; done: boolean };

function memStore(left: Stored[] = []) {
  const m = new Map<string, Stored>(left.map((p) => [p.body.reviewId, p]));
  let adopted = false;
  const store: Store = { save: (p) => m.set(p.body.reviewId, p), drop: (id) => m.delete(id), adopt: () => (adopted ? [] : ((adopted = true), [...m.values()])) };
  return { store, m };
}

function harness(n = 4, store?: Store, video?: string) {
  const queues: Call<Parameters<Transport["queue"]>[0], Res<QueueResponse>>[] = [];
  const answers: Call<AnswerBody, Res<AnswerResponse>>[] = [];
  const undos: Call<Parameters<Transport["undo"]>[0], Res<UndoResponse>>[] = [];
  const track = <A, R>(list: Call<A, R>[], arg: A) =>
    new Promise<R>((resolve, reject) => {
      const c: Call<A, R> = { arg, done: false, resolve: (r) => ((c.done = true), resolve(r)), reject: (e) => ((c.done = true), reject(e)) };
      list.push(c);
    });
  const t: Transport = {
    // Snapshot the body: the queue may not mutate what was "sent".
    queue: (arg) => track(queues, { ...arg, exclude: [...arg.exclude] }),
    answer: (body) => track(answers, { ...body, exclude: [...body.exclude] }),
    undo: (arg) => track(undos, arg),
  };
  const toasts: string[] = [];
  const navs: [string, string][] = [];
  let changes = 0;
  const q = new ReviewQueue("d1", t, { change: () => changes++, toast: (m) => toasts.push(m), unauthorized: () => toasts.push("401"), navigate: (d, c) => navs.push([d, c]), store }, n, video);
  const open = <A, R>(list: Call<A, R>[]) => list.filter((c) => !c.done);
  return { q, queues, answers, undos, toasts, navs, open, changes: () => changes };
}

const flush = () => vi.advanceTimersByTimeAsync(0);
const ids = (items: QItem[]) => items.map((i) => i.card.id);

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const answered = (cards: (string | QItem)[], extra: Partial<AnswerResponse> = {}, counts?: Partial<Counts>) =>
  ok<AnswerResponse>({ ok: true, buried: false, leech: false, queue: queue(cards, counts), ...extra });

/** Started queue (target 4) showing a, with b–e buffered. */
async function started() {
  const h = harness(4);
  void h.q.start();
  h.queues[0].resolve(ok(queue(["a", "b", "c", "d", "e"], { new: 2, review: 3 })));
  await flush();
  return h;
}

describe("ReviewQueue", () => {
  it("a video's session (Watch: Review N now) asks for that video's cards on every request, then is done", async () => {
    const left: Stored = { body: { cardId: "z", version: 1, grade: 3, reviewId: "r-left-behind-01", durationMs: 1, deck: "d1", exclude: [], n: 2 }, type: "new", at: 1 };
    const h = harness(4, memStore([left]).store, "v1");
    void h.q.start();
    // An answer an earlier page left behind is sent in this session's name, so its queue is the video's too.
    expect(h.answers[0].arg).toMatchObject({ cardId: "z", deck: "d1", video: "v1" });
    h.answers[0].resolve(answered([]));
    await flush();
    expect(h.queues[0].arg).toMatchObject({ deck: "d1", video: "v1" });
    const scoped = { ...queue(["a", "b"], { new: 2, review: 0 }), video: { id: "v1", title: "t", total: 2 } };
    h.queues[h.queues.length - 1].resolve(ok(scoped));
    await flush();
    expect(h.q.video).toEqual({ id: "v1", title: "t", total: 2 });
    expect(h.q.current?.card.id).toBe("a");

    h.q.answer(3, 10);
    expect(h.answers[1].arg).toMatchObject({ cardId: "a", video: "v1" });
    h.answers[1].resolve(answered([], {}, { new: 1 }));
    await flush();
    h.q.answer(3, 10);
    expect(h.answers[2].arg).toMatchObject({ cardId: "b", video: "v1" });
    h.answers[2].resolve(ok<AnswerResponse>({ ok: true, buried: false, leech: false, queue: { ...queue([], { new: 0, review: 0 }), video: { id: "v1", title: "t", total: 2 } } }));
    await flush();
    // Any top-up the queue asks for is still the video's; the server has none left.
    for (const c of h.open(h.queues)) {
      expect(c.arg.video).toBe("v1");
      c.resolve(ok({ ...queue([], { review: 0 }), video: { id: "v1", title: "t", total: 2 } }));
    }
    await flush();
    expect(h.q.done).toBe(true);

    void h.q.undo();
    await flush();
    expect(h.undos[0].arg).toMatchObject({ deck: "d1", video: "v1" });
  });

  it("a whole-deck session sends no video", async () => {
    const h = await started();
    h.q.answer(3, 10);
    expect(h.answers[0].arg).not.toHaveProperty("video");
    expect(h.queues[0].arg).not.toHaveProperty("video");
    expect(h.q.video).toBeNull();
  });

  it("loads a queue: first card on screen, the rest buffered", async () => {
    const h = harness(4);
    void h.q.start();
    expect(h.queues[0].arg).toEqual({ deck: "d1", n: 5, exclude: [], card: undefined });
    h.queues[0].resolve(ok(queue(["a", "b", "c", "d", "e"], { new: 2, review: 3 })));
    await flush();
    expect(h.q.current?.card.id).toBe("a");
    expect(ids(h.q.buffer)).toEqual(["b", "c", "d", "e"]);
    expect(h.q.displayCounts).toEqual({ new: 2, learning: 0, review: 3 });
    expect(h.q.shown).toBe(1);
    expect(h.q.done).toBe(false);
    expect(h.queues).toHaveLength(1);
  });

  it("opens on a requested card (?card=, back from the editor)", async () => {
    const h = harness(4);
    void h.q.start("x");
    expect(h.queues[0].arg).toEqual({ deck: "d1", n: 5, exclude: [], card: "x" });
    h.queues[0].resolve(ok(queue(["x", "a", "b", "c", "d"])));
    await flush();
    expect(h.q.current?.card.id).toBe("x");
    expect(ids(h.q.buffer)).toEqual(["a", "b", "c", "d"]);
    expect(h.q.shown).toBe(1);
  });

  it("answering shows the next card synchronously; the response tops up behind the buffer", async () => {
    const h = await started();
    const next = h.q.answer(3, 1234);
    expect(next?.card.id).toBe("b");
    expect(h.q.current?.card.id).toBe("b");
    expect(h.q.shown).toBe(2);
    expect(h.q.displayCounts).toEqual({ new: 2, learning: 0, review: 2 }); // a (review) taken off at once
    expect(h.answers).toHaveLength(1);
    const body = h.answers[0].arg;
    // Everything the client holds is excluded, so the server returns what comes after it.
    expect(body).toMatchObject({ cardId: "a", grade: 3, version: 1, durationMs: 1234, deck: "d1", n: 2, exclude: ["b", "c", "d", "e"] });
    expect(body.reviewId).toMatch(/^[0-9A-Z]{26}$/);

    h.answers[0].resolve(answered(["f", "g"], {}, { new: 2, review: 2 }));
    await flush();
    expect(h.q.current?.card.id).toBe("b");
    expect(ids(h.q.buffer)).toEqual(["c", "d", "e", "f", "g"]);
    expect(h.q.displayCounts).toEqual({ new: 2, learning: 0, review: 2 }); // the server's, which include the answer
    expect(h.queues).toHaveLength(1);
  });

  it("due learning cards jump the buffer; learn-ahead ones wait behind it", async () => {
    const h = await started();
    h.q.answer(1, 5);
    h.answers[0].resolve(answered([item("L1", "relearning"), "f"]));
    await flush();
    expect(ids(h.q.buffer)).toEqual(["L1", "c", "d", "e", "f"]);
    h.q.answer(3, 5);
    h.answers[1].resolve(answered([item("L2", "learning", 1, Date.now() + 60_000)]));
    await flush();
    expect(h.q.current?.card.id).toBe("L1");
    expect(ids(h.q.buffer)).toEqual(["c", "d", "e", "f", "L2"]);
    // Once L2 comes due it goes next, even before any response says so.
    await vi.advanceTimersByTimeAsync(60_000);
    h.q.answer(3, 5);
    expect(h.q.current?.card.id).toBe("L2");
  });

  it("several learning cards due at once all jump the buffer, soonest first", async () => {
    const h = await started();
    h.q.answer(1, 5);
    const t = Date.now();
    h.answers[0].resolve(answered([item("L2", "learning", 1, t - 1000), item("L1", "relearning", 1, t - 2000)]));
    await flush();
    expect(ids(h.q.buffer)).toEqual(["L1", "L2", "c", "d", "e"]);
  });

  it("keeps the buffer bounded", async () => {
    const h = await started();
    h.q.answer(3, 5);
    h.answers[0].resolve(answered(["f", "g", "h", "i", "j"]));
    await flush();
    expect(ids(h.q.buffer)).toEqual(["c", "d", "e", "f", "g", "h"]); // target + 2
  });

  it("fast double answers: posts one at a time, in order, and never re-shows held cards", async () => {
    const h = await started();
    h.q.answer(3, 10);
    h.q.answer(1, 10);
    expect(h.q.current?.card.id).toBe("c");
    expect(h.answers).toHaveLength(1); // the second waits for the first
    expect(h.answers[0].arg.exclude).toEqual(["b", "c", "d", "e"]); // sent before b was answered
    expect(h.q.displayCounts).toEqual({ new: 2, learning: 0, review: 1 });
    expect(h.q.pendingCount).toBe(2);

    // Even if a response lists a held card (b is pending, c on screen) it is never buffered.
    h.answers[0].resolve(answered(["b", "c", "f"], {}, { new: 2, review: 2 }));
    await flush();
    expect(ids(h.q.buffer)).toEqual(["d", "e", "f"]);
    expect(h.q.displayCounts).toEqual({ new: 2, learning: 0, review: 1 }); // server's 2 reviews, less pending b
    expect(h.answers).toHaveLength(2);
    expect(h.answers[1].arg).toMatchObject({ cardId: "b", grade: 1, exclude: ["c", "d", "e", "f"], n: 2 });
    expect(h.answers[1].arg.reviewId).not.toBe(h.answers[0].arg.reviewId);

    h.answers[1].resolve(answered([item("b", "relearning", 2), "g"], {}, { new: 2, review: 1, learning: 1 }));
    await flush();
    expect(ids(h.q.buffer)).toEqual(["b", "d", "e", "f", "g"]);
    expect(h.q.buffer[0].card.version).toBe(2);
    expect(h.q.pendingCount).toBe(0);
  });

  it("ignores a response older than one already applied", async () => {
    const h = await started();
    h.q.refresh(); // GET #2 in flight
    expect(h.open(h.queues)).toHaveLength(1);
    h.q.answer(3, 5); // POST after it
    h.answers[0].resolve(answered(["x"]));
    await flush();
    expect(ids(h.q.buffer)).toEqual(["c", "d", "e", "x"]);
    h.open(h.queues)[0].resolve(ok(queue(["old1", "old2", "old3", "old4"])));
    await flush();
    expect(ids(h.q.buffer)).toEqual(["c", "d", "e", "x"]);
    expect(h.q.current?.card.id).toBe("b");
  });

  it("refresh rebuilds the buffer from scratch", async () => {
    const h = await started();
    h.q.refresh();
    expect(h.queues[1].arg).toMatchObject({ exclude: ["a"], n: 5 });
    h.queues[1].resolve(ok(queue(["p", "q", "r", "s"])));
    await flush();
    expect(h.q.current?.card.id).toBe("a");
    expect(ids(h.q.buffer)).toEqual(["p", "q", "r", "s"]);
  });

  it("409: drops the answer, toasts, and rebuilds the queue", async () => {
    const h = await started();
    h.q.answer(3, 5);
    expect(h.q.displayCounts?.review).toBe(2);
    h.answers[0].resolve(err(409, "Card changed"));
    await flush();
    expect(h.toasts).toEqual(["Card changed elsewhere — reloaded"]);
    expect(h.q.pendingCount).toBe(0);
    expect(h.q.displayCounts?.review).toBe(3); // no longer counted as answered
    expect(h.queues).toHaveLength(2);
    expect(h.queues[1].arg.exclude).toEqual(["b"]);
    h.queues[1].resolve(ok(queue([item("a", "review", 2), "c", "d"])));
    await flush();
    expect(ids(h.q.buffer)).toEqual(["a", "c", "d"]); // the card comes back, at its new version
    expect(h.q.buffer[0].card.version).toBe(2);
  });

  it("network failure: retries with the same reviewId and backoff, flags stalled after 3s", async () => {
    const h = await started();
    h.q.answer(3, 5);
    const reviewId = h.answers[0].arg.reviewId;
    h.answers[0].reject(new TypeError("Failed to fetch"));
    await flush();
    expect(h.q.offline).toBe(true);
    expect(h.q.stalled).toBe(false);
    expect(h.answers).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(backoff(1));
    expect(h.answers).toHaveLength(2);
    expect(h.answers[1].arg.reviewId).toBe(reviewId);
    h.answers[1].resolve(err(503, "down"));
    await vi.advanceTimersByTimeAsync(STALL_MS);
    expect(h.q.stalled).toBe(true);
    // Review carries on meanwhile, and the retry excludes what is buffered now.
    expect(h.q.answer(3, 5)?.card.id).toBe("c");
    expect(h.answers).toHaveLength(3); // second retry after backoff(2) = 2s
    expect(h.answers[2].arg).toMatchObject({ reviewId, exclude: ["b", "c", "d", "e"] });
    h.answers[2].resolve(ok({ ok: true, duplicate: true, queue: queue(["f"]) }));
    await flush();
    expect(h.q.stalled).toBe(false); // b's answer is the oldest now, and it is fresh
    expect(h.answers).toHaveLength(4);
    h.answers[3].resolve(answered(["g"]));
    await flush();
    expect(h.q.stalled).toBe(false);
    expect(h.q.offline).toBe(false);
    expect(h.q.pendingCount).toBe(0);
    expect(new Set(h.answers.map((a) => a.arg.reviewId)).size).toBe(2);
    expect(h.toasts).toEqual([]);
  });

  it("answers made while a retry is scheduled queue behind it (one retry chain, backoff kept)", async () => {
    const h = await started();
    h.q.answer(3, 5);
    h.answers[0].reject(new TypeError("Failed to fetch"));
    await flush();
    h.q.answer(3, 5);
    h.q.answer(3, 5);
    expect(h.answers).toHaveLength(1); // nothing sent until the retry is due
    await vi.advanceTimersByTimeAsync(backoff(1));
    expect(h.answers).toHaveLength(2);
    h.answers[1].reject(new TypeError("Failed to fetch"));
    await flush();
    await vi.advanceTimersByTimeAsync(backoff(2) - 1);
    expect(h.answers).toHaveLength(2);
    // Back online: resume() sends at once.
    h.q.resume();
    expect(h.answers).toHaveLength(3);
    expect(new Set(h.answers.map((a) => a.arg.reviewId)).size).toBe(1);
    h.answers[2].resolve(answered(["f"]));
    await flush();
    expect(h.answers).toHaveLength(4);
    expect(h.answers[3].arg.cardId).toBe("b");
    await vi.advanceTimersByTimeAsync(backoff(2));
    expect(h.answers).toHaveLength(4); // the cancelled timer does not fire a second chain
  });

  it("undo waits for in-flight answers, then restores the card on its front", async () => {
    const h = await started();
    h.q.answer(1, 5);
    const undone = h.q.undo();
    expect(h.q.answer(3, 5)).toBeNull(); // answers are held while undoing
    await flush();
    expect(h.undos).toHaveLength(0);
    h.answers[0].resolve(answered(["f"]));
    await flush();
    expect(h.undos).toHaveLength(1);
    expect(h.queues).toHaveLength(1); // no refill racing the undo
    h.undos[0].resolve(ok({ cardId: "a", deckId: "d1" }));
    await flush();
    expect(h.queues[1].arg).toMatchObject({ card: "a", exclude: ["b", "c", "d", "e", "f"] });
    const shown = h.q.shown;
    h.queues[1].resolve(ok(queue(["a", "g"])));
    await undone;
    expect(h.q.current?.card.id).toBe("a");
    expect(ids(h.q.buffer)).toEqual(["b", "c", "d", "e", "f", "g"]); // the card that was showing comes next
    expect(h.q.shown).toBe(shown + 1);
    expect(h.q.undoing).toBe(false);
    expect(h.toasts).toEqual(["Undone"]);
  });

  it("undo of a learning card that is also buffered does not show it twice", async () => {
    const h = await started();
    h.q.answer(1, 5);
    h.answers[0].resolve(answered([item("a", "relearning"), "f"]));
    await flush();
    expect(ids(h.q.buffer)).toEqual(["a", "c", "d", "e", "f"]);
    const undone = h.q.undo();
    await flush();
    h.undos[0].resolve(ok({ cardId: "a", deckId: "d1" }));
    await flush();
    h.queues[1].resolve(ok(queue(["a"])));
    await undone;
    expect(h.q.current?.card.id).toBe("a");
    expect(ids(h.q.buffer)).toEqual(["b", "c", "d", "e", "f"]);
  });

  it("undo of a review in another deck navigates there", async () => {
    const h = await started();
    const undone = h.q.undo();
    await flush();
    h.undos[0].resolve(ok({ cardId: "z", deckId: "d2" }));
    await undone;
    expect(h.navs).toEqual([["d2", "z"]]);
    expect(h.queues).toHaveLength(1);
  });

  it("undo with nothing to undo shows the server's error", async () => {
    const h = await started();
    const undone = h.q.undo();
    await flush();
    h.undos[0].resolve(err(404, "Nothing to undo"));
    await undone;
    expect(h.toasts).toEqual(["Nothing to undo"]);
    expect(h.q.current?.card.id).toBe("a");
  });

  it("a failed card reappears when the server queues it again", async () => {
    const h = harness(4);
    void h.q.start();
    h.queues[0].resolve(ok(queue([item("a", "new")], { new: 1, review: 0 })));
    await flush();
    expect(h.q.answer(1, 5)).toBeNull();
    expect(h.q.current).toBeNull();
    expect(h.q.done).toBe(false); // waiting on the server, not finished
    expect(h.q.displayCounts).toEqual({ new: 0, learning: 0, review: 0 });
    expect(h.answers[0].arg.exclude).toEqual([]);
    h.answers[0].resolve(answered([item("a", "learning", 2)], {}, { learning: 1, review: 0 }));
    await flush();
    expect(h.q.current?.card).toMatchObject({ id: "a", version: 2, type: "learning" });
    expect(h.q.shown).toBe(2);
    expect(h.q.displayCounts?.learning).toBe(1);
  });

  it("drop: a card held for the AI leaves at once, unanswered, and does not come back this session", async () => {
    const h = await started();
    h.q.drop("a");
    expect(h.q.current?.card.id).toBe("b");
    expect(h.q.shown).toBe(2);
    expect(h.answers).toHaveLength(0);
    // The counts came from a request sent before the hold, so a is taken off them.
    expect(h.q.displayCounts).toEqual({ new: 2, learning: 0, review: 2 });
    expect(h.queues).toHaveLength(1); // three still buffered: no top-up
    h.q.answer(3, 5);
    expect(h.q.displayCounts).toEqual({ new: 2, learning: 0, review: 1 });
    // This request was sent after the hold: its counts already leave a out, and a in its cards is ignored.
    h.answers[0].resolve(answered(["a", "f"], {}, { new: 2, review: 1 }));
    await flush();
    expect(h.q.current?.card.id).toBe("c");
    expect(ids(h.q.buffer)).toEqual(["d", "e", "f"]);
    expect(h.q.displayCounts).toEqual({ new: 2, learning: 0, review: 1 });
  });

  it("drop after save + Fail keeps the answer and ignores the card's learning re-show", async () => {
    const h = await started();
    h.q.answer(1, 5);
    h.q.drop("a");
    expect(h.q.current?.card.id).toBe("b");
    expect(h.answers[0].arg).toMatchObject({ cardId: "a", grade: 1 });
    expect(h.q.displayCounts).toEqual({ new: 2, learning: 0, review: 2 }); // taken off once, for the answer
    h.answers[0].resolve(answered([item("a", "relearning", 2), "f"], {}, { review: 2 }));
    await flush();
    expect(h.q.current?.card.id).toBe("b");
    expect(ids(h.q.buffer)).toEqual(["c", "d", "e", "f"]);
  });

  const restored = { released: true, kept: false };
  /** save + Fail on a: the Fail is answered and settled (or `settle` instead), then a is dropped with `restore`. */
  async function savedAndFailed(restore: Restore, settle: Res<AnswerResponse> = answered([item("a", "relearning", 2), "f"], {}, { review: 2 })) {
    const h = await started();
    h.q.answer(1, 5);
    h.q.drop("a", restore);
    h.answers[0].resolve(settle);
    await flush();
    return { ...h, fail: h.answers[0].arg.reviewId };
  }

  it("undo of a save + Fail also removes the note for the AI and brings the card back", async () => {
    const restore = vi.fn(async () => restored);
    const h = await savedAndFailed(restore);
    expect(h.q.current?.card.id).toBe("b");
    const undone = h.q.undo();
    await flush();
    // The server's undo response was built while a was still held, so a is not in it.
    h.undos[0].resolve(ok({ cardId: "a", deckId: "d1", reviewId: h.fail, queue: queue(["g"]) }));
    await flush();
    expect(restore).toHaveBeenCalledTimes(1);
    const forced = h.open(h.queues);
    expect(forced).toHaveLength(1);
    expect(forced[0].arg).toMatchObject({ card: "a" });
    forced[0].resolve(ok(queue([item("a", "review", 3), "g"])));
    await undone;
    expect(h.q.current?.card.id).toBe("a");
    expect(ids(h.q.buffer)[0]).toBe("b"); // the card that was showing comes next
    expect(h.toasts).toEqual(["Undone · note for the AI removed"]);
    // No longer dropped: a later response may serve it again.
    h.q.answer(3, 5);
    h.answers[1].resolve(answered([item("a", "learning", 4)]));
    await flush();
    expect(h.q.current?.card.id).toBe("b");
    expect(ids(h.q.buffer)[0]).toBe("a"); // its learning re-show is due now and goes next
  });

  it("undo of a save + Fail says so when the note cannot be removed, and the card stays held", async () => {
    const h = await savedAndFailed(async () => "Offline");
    const undone = h.q.undo();
    await flush();
    h.undos[0].resolve(ok({ cardId: "a", deckId: "d1", reviewId: h.fail, queue: queue(["g"]) }));
    await undone;
    expect(h.toasts).toEqual(["Fail undone, but the note for the AI was not removed (Offline) · the card stays held"]);
    expect(h.q.current?.card.id).toBe("b");
    expect(h.queues.some((c) => c.arg.card === "a")).toBe(false);
    expect(h.q.undoing).toBe(false);
  });

  it("undo of a save + Fail keeps a note for the AI changed since the save, and the card stays held", async () => {
    const h = await savedAndFailed(async () => ({ released: false, kept: true }));
    const undone = h.q.undo();
    await flush();
    h.undos[0].resolve(ok({ cardId: "a", deckId: "d1", reviewId: h.fail, queue: queue(["g"]) }));
    await undone;
    expect(h.toasts).toEqual(["Fail undone · the note for the AI changed since the save, so it is kept · the card stays held"]);
    expect(h.q.current?.card.id).toBe("b");
    expect(h.queues.some((c) => c.arg.card === "a")).toBe(false);
    expect(ids(h.q.buffer)).toContain("g"); // the undo's own queue is used
  });

  it("undo of a save + Fail brings the card back when the note was cleared since (the AI fixed it)", async () => {
    const h = await savedAndFailed(async () => ({ released: true, kept: true }));
    const undone = h.q.undo();
    await flush();
    h.undos[0].resolve(ok({ cardId: "a", deckId: "d1", reviewId: h.fail, queue: queue(["g"]) }));
    await flush();
    h.open(h.queues)[0].resolve(ok(queue([item("a", "review", 3), "g"])));
    await undone;
    expect(h.q.current?.card.id).toBe("a");
    expect(h.toasts).toEqual(["Undone · the note for the AI was already cleared"]);
  });

  it("undo of another review of the same card leaves a save + Fail's note alone", async () => {
    const restore = vi.fn(async () => restored);
    const h = await savedAndFailed(restore);
    const undone = h.q.undo();
    await flush();
    h.undos[0].resolve(ok({ cardId: "a", deckId: "d1", reviewId: "01EARLIERAGAIN0000000000000", queue: queue(["g"]) }));
    await undone;
    expect(restore).not.toHaveBeenCalled();
    expect(h.toasts).toEqual(["Undone"]);
  });

  it("a save + Fail whose Fail the server never took has nothing to restore on undo", async () => {
    const restore = vi.fn(async () => restored);
    const h = await savedAndFailed(restore, err(409));
    const undone = h.q.undo();
    await flush();
    // An older server reports no reviewId; the undo reverses an earlier review of a.
    h.undos[0].resolve(ok({ cardId: "a", deckId: "d1" }));
    await flush();
    h.open(h.queues).forEach((c) => c.resolve(ok(queue(["g"]))));
    await undone;
    expect(restore).not.toHaveBeenCalled();
    expect(h.toasts).toContain("Undone");
  });

  it("a save + Fail is restored by one undo only", async () => {
    const restore = vi.fn(async () => "Offline");
    const h = await savedAndFailed(restore);
    let undone = h.q.undo();
    await flush();
    h.undos[0].resolve(ok({ cardId: "a", deckId: "d1", queue: queue(["g"]) }));
    await undone;
    undone = h.q.undo();
    await flush();
    h.undos[1].resolve(ok({ cardId: "a", deckId: "d1", queue: queue(["g"]) }));
    await undone;
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it("undo of a later answer leaves a save + Fail's note alone", async () => {
    const restore = vi.fn(async () => restored);
    const h = await savedAndFailed(restore);
    h.q.answer(3, 5);
    const undone = h.q.undo();
    h.answers[1].resolve(answered(["g"]));
    await flush();
    h.undos[0].resolve(ok({ cardId: "b", deckId: "d1", queue: queue(["b", "h"]) }));
    await undone;
    expect(restore).not.toHaveBeenCalled();
    expect(h.q.current?.card.id).toBe("b");
    expect(h.toasts).toEqual(["Undone"]);
  });

  it("dropping the last card asks the server once more, then ends the session", async () => {
    const h = harness(4);
    void h.q.start();
    h.queues[0].resolve(ok(queue(["a"])));
    await flush();
    h.q.drop("a");
    expect(h.q.current).toBeNull();
    expect(h.q.displayCounts).toEqual({ new: 0, learning: 0, review: 0 });
    // The first response was short, but the hold may have freed a daily-limit slot: not "Done" until the server says so.
    expect(h.q.done).toBe(false);
    expect(h.queues).toHaveLength(2);
    expect(h.queues[1].arg.exclude).toEqual([]);
    h.queues[1].resolve(ok(queue([], { review: 0 })));
    await flush();
    expect(h.q.done).toBe(true);
    expect(h.queues).toHaveLength(2); // no loop
  });

  it("drop refills a short buffer even after the answer's top-up was spent, one request at a time", async () => {
    const h = harness(1);
    void h.q.start();
    h.queues[0].resolve(ok(queue(["a", "b"])));
    await flush();
    expect(h.queues).toHaveLength(2); // the one top-up this load allows
    h.queues[1].resolve(ok(queue(["c", "d"])));
    await flush();
    expect(ids(h.q.buffer)).toEqual(["b", "c", "d"]);
    h.q.drop("a");
    expect(h.queues).toHaveLength(3);
    expect(h.queues[2].arg.exclude).toEqual(["b", "c", "d"]);
    // Dropping while that request is in flight sends nothing more, and never reads as done.
    h.q.drop("b");
    h.q.drop("c");
    h.q.drop("d");
    expect(h.q.current).toBeNull();
    expect(h.q.done).toBe(false);
    expect(h.queues).toHaveLength(3);
    h.queues[2].resolve(ok(queue(["e"])));
    await flush();
    expect(h.q.current?.card.id).toBe("e");
    // That request predates holding b, c and d, so one more is owed; it comes back empty and nothing follows.
    expect(h.queues).toHaveLength(4);
    h.queues[3].resolve(ok(queue([], { review: 0 })));
    await flush();
    expect(h.queues).toHaveLength(4);
    h.q.drop("e");
    expect(h.q.done).toBe(false);
    expect(h.queues).toHaveLength(5);
    h.queues[4].resolve(ok(queue([], { review: 0 })));
    await flush();
    expect(h.q.done).toBe(true);
    expect(h.queues).toHaveLength(5);
  });

  it("drop with an answer pending refills once the answer settles, even if its response looked exhausted", async () => {
    const h = harness(4);
    void h.q.start();
    h.queues[0].resolve(ok(queue(["a", "b"])));
    await flush();
    h.q.answer(3, 5);
    h.q.drop("b");
    expect(h.q.current).toBeNull();
    expect(h.queues).toHaveLength(1); // waits for the answer
    expect(h.q.done).toBe(false);
    h.answers[0].resolve(answered([], {}, { review: 0 }));
    await flush();
    expect(h.queues).toHaveLength(2);
    expect(h.q.done).toBe(false);
    h.queues[1].resolve(ok(queue(["c"])));
    await flush();
    expect(h.q.current?.card.id).toBe("c");
  });

  it("empty queue → done, and wakes when the next learning card is due", async () => {
    const h = harness(4);
    void h.q.start();
    h.queues[0].resolve(ok(queue(["a"])));
    await flush();
    h.q.answer(3, 5);
    const at = Date.now() + 60_000;
    h.answers[0].resolve(ok({ ok: true, queue: queue([], { review: 0 }, at) }));
    await flush();
    expect(h.q.done).toBe(true);
    expect(h.q.nextLearningAt).toBe(at);
    expect(h.queues).toHaveLength(1); // short but exhausted: no refill
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.queues).toHaveLength(2);
    h.queues[1].resolve(ok(queue([item("a", "learning")], { learning: 1, review: 0 })));
    await flush();
    expect(h.q.current?.card.id).toBe("a");
    expect(h.q.done).toBe(false);
  });

  it("tops up a short buffer once when the server may have more", async () => {
    const h = await started();
    h.q.answer(3, 5);
    h.q.answer(3, 5);
    h.q.answer(3, 5);
    expect(ids(h.q.buffer)).toEqual(["e"]);
    // A server ignoring exclude: a full page (2 of 2) that is all held.
    h.answers[0].resolve(answered(["b", "c"]));
    await flush();
    h.answers[1].resolve(answered(["c", "d", "e"])); // later answers ask for 3
    await flush();
    h.answers[2].resolve(answered(["d", "e", "d"]));
    await flush();
    expect(ids(h.q.buffer)).toEqual(["e"]);
    expect(h.queues).toHaveLength(2);
    expect(h.queues[1].arg).toMatchObject({ exclude: ["d", "e"], n: 4 });
    h.queues[1].resolve(ok(queue(["d", "e", "x", "y"])));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ids(h.q.buffer)).toEqual(["e", "x", "y"]);
    expect(h.queues).toHaveLength(2);
  });

  it("a rejected queue request is not retried in a loop", async () => {
    const h = harness(4);
    void h.q.start();
    h.queues[0].resolve(err(404, "No deck d1"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.queues).toHaveLength(1);
    expect(h.toasts).toEqual(["No deck d1"]);
    expect(h.q.done).toBe(true);
  });

  it("a failed queue request retries", async () => {
    const h = harness(4);
    void h.q.start();
    h.queues[0].reject(new TypeError("Failed to fetch"));
    await flush();
    expect(h.q.offline).toBe(true);
    await vi.advanceTimersByTimeAsync(backoff(2));
    expect(h.queues).toHaveLength(2);
  });

  it("a response without a queue triggers a rebuild once idle", async () => {
    const h = await started();
    h.q.answer(3, 5);
    h.answers[0].resolve(ok({ ok: true }));
    await flush();
    expect(h.queues).toHaveLength(2);
    expect(h.queues[1].arg.exclude).toEqual(["b"]);
  });

  it("401 holds the answer until resume() and does not drop it", async () => {
    const h = await started();
    h.q.answer(3, 5);
    h.answers[0].resolve(err(401, "Not signed in"));
    await flush();
    expect(h.toasts).toEqual(["401"]);
    expect(h.q.pendingCount).toBe(1);
    let drained = false;
    void h.q.drained().then(() => (drained = true));
    h.q.resume();
    expect(h.answers).toHaveLength(2);
    expect(h.answers[1].arg.reviewId).toBe(h.answers[0].arg.reviewId);
    h.answers[1].resolve(answered(["f"]));
    await flush();
    expect(drained).toBe(true);
  });

  it("buried and leech results toast", async () => {
    const h = await started();
    h.q.answer(1, 5);
    h.answers[0].resolve(answered(["f"], { buried: true }));
    await flush();
    h.q.answer(1, 5);
    h.answers[1].resolve(answered(["g"], { leech: true }));
    await flush();
    expect(h.toasts).toEqual(["Buried until tomorrow · tagged potential_leech", "Leech · tagged"]);
  });

  it("dispose stops UI updates but pending answers still land", async () => {
    const h = await started();
    h.q.answer(3, 5);
    h.q.dispose();
    const before = h.changes();
    h.answers[0].resolve(answered(["f"], { buried: true }));
    await flush();
    expect(h.q.pendingCount).toBe(0);
    expect(h.changes()).toBe(before);
    expect(h.toasts).toEqual([]);
    expect(h.queues).toHaveLength(1);
  });

  it("a server error on the queue retries instead of showing Done", async () => {
    const h = harness(4);
    void h.q.start();
    h.queues[0].resolve(err(503, "D1 hiccup"));
    await flush();
    expect(h.q.done).toBe(false);
    expect(h.q.retrying).toBe(true);
    expect(h.toasts).toEqual([]);
    await vi.advanceTimersByTimeAsync(backoff(2));
    expect(h.queues).toHaveLength(2);
    h.queues[1].resolve(ok(queue(["a", "b"])));
    await flush();
    expect(h.q.current?.card.id).toBe("a");
    expect(h.q.retrying).toBe(false);
  });

  it("a forced fetch that fails keeps its card on retry", async () => {
    const h = harness(4);
    void h.q.start("x");
    h.queues[0].reject(new TypeError("Failed to fetch"));
    await flush();
    await vi.advanceTimersByTimeAsync(backoff(2));
    expect(h.queues[1].arg.card).toBe("x");
    h.queues[1].resolve(ok(queue(["x", "a"])));
    await flush();
    expect(h.q.current?.card.id).toBe("x");
    h.q.refresh();
    expect(h.queues[2].arg.card).toBeUndefined();
  });

  it("an answer the server keeps failing is dropped after SERVER_TRIES, so later answers and undo go on", async () => {
    const h = await started();
    h.q.answer(3, 5);
    h.q.answer(3, 5);
    for (let i = 0; i < SERVER_TRIES; i++) {
      expect(h.answers).toHaveLength(i + 1);
      h.answers[i].resolve(err(500, "Deck config missing"));
      await vi.advanceTimersByTimeAsync(backoff(i + 1));
    }
    expect(h.toasts).toEqual(["Answer not saved: Deck config missing"]);
    expect(h.answers[SERVER_TRIES].arg.cardId).toBe("b");
    h.answers[SERVER_TRIES].resolve(answered(["f"]));
    await flush();
    expect(h.q.pendingCount).toBe(0);
  });

  it("keeps unsettled answers in the store and sends ones left by an earlier page first", async () => {
    const left: Stored = { body: { cardId: "old", version: 3, grade: 1, reviewId: "01OLDREVIEW0000000000000000", durationMs: 9, deck: "d0", exclude: [], n: 2 }, type: "review", at: Date.now() - 60_000 };
    const { store, m } = memStore([left]);
    const h = harness(4, store);
    void h.q.start();
    expect(h.answers[0].arg).toMatchObject({ reviewId: left.body.reviewId, cardId: "old", deck: "d1" });
    expect(h.queues[0].arg.exclude).toEqual(["old"]);
    expect(h.q.stalled).toBe(true);
    h.queues[0].resolve(ok(queue(["a", "b", "c"])));
    await flush();
    h.q.answer(3, 5);
    expect([...m.keys()]).toHaveLength(2);
    h.answers[0].resolve(answered(["d"]));
    await flush();
    expect([...m.keys()]).toEqual([h.answers[1].arg.reviewId]);
    h.answers[1].resolve(answered(["e"]));
    await flush();
    expect(m.size).toBe(0);
    // Adopted once per page: a later queue does not resend them.
    expect(store.adopt()).toEqual([]);
  });

  it("undo takes the queue from its own response when the server sends one", async () => {
    const h = await started();
    const undone = h.q.undo();
    await flush();
    expect(h.undos[0].arg).toEqual({ deck: "d1", n: 2, exclude: ["a", "b", "c", "d", "e"] });
    h.undos[0].resolve(ok({ cardId: "z", deckId: "d1", queue: queue(["z", "f"]) }));
    await undone;
    expect(h.queues).toHaveLength(1);
    expect(h.q.current?.card.id).toBe("z");
    expect(ids(h.q.buffer)).toEqual(["a", "b", "c", "d", "e", "f"]);
  });

  it("on the Done screen wakes when the next learning card enters the learn-ahead window", async () => {
    const h = harness(4);
    void h.q.start();
    const at = Date.now() + 3600_000;
    h.queues[0].resolve(ok({ ...queue([], { review: 0 }, at), wakeAt: at - 1200_000 }));
    await flush();
    expect(h.q.done).toBe(true);
    await vi.advanceTimersByTimeAsync(2400_000 - 1);
    expect(h.queues).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.queues).toHaveLength(2);
  });
});
