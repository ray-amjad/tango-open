import { ulid } from "ulid";
import type { Res } from "./api";
import type { Restored } from "./noteForm";
import type { AnswerBody, AnswerResponse, Counts, Grade, QItem, QueueResponse, UndoResponse } from "./types";

// The reviewer's optimistic queue. Answering never waits on the network: the answer joins `pending`, the next
// buffered card goes on screen at once, and answers are POSTed one at a time in order (so each response's counts
// reflect every earlier answer). Requests exclude every card the client holds (on screen, buffered, pending); the
// server counts those against today's limits and returns the cards that come after them, which are merged in:
// learning cards that are due (by the server's clock) jump the buffer, the rest queue behind it. The buffer is stable,
// so its media is fetched once. Only the newest request's response is applied. Answers retry with the same reviewId
// (idempotent on the server): forever while offline, SERVER_TRIES times against a server error. They are also kept
// in `store` (localStorage) until settled, so a reload or an evicted tab sends them on the next start.

export type { Res };
export type Transport = {
  queue(q: { deck: string; n: number; exclude: string[]; card?: string; video?: string }): Promise<Res<QueueResponse>>;
  answer(body: AnswerBody): Promise<Res<AnswerResponse>>;
  undo(q: { deck: string; n: number; exclude: string[]; video?: string }): Promise<Res<UndoResponse>>;
};
export type Stored = { body: AnswerBody; type: string; at: number };
/** Durable copy of unsettled answers. `adopt` hands over what an earlier page left behind (once per page). */
export type Store = { save(p: Stored): void; drop(reviewId: string): void; adopt(): Stored[] };
export type Hooks = {
  change(): void;
  toast(msg: string): void;
  unauthorized(): void;
  /** Undo restored a card in another deck. */
  navigate(deck: string, card: string): void;
  store?: Store;
};

/** Cards kept buffered behind the one on screen. */
const TARGET = 8;
const REFILL_BELOW = 3;
export const STALL_MS = 3000;
export const backoff = (tries: number) => Math.min(10_000, 1000 * 2 ** (tries - 1));
/** Attempts before an answer the server keeps failing (5xx) is dropped, so it cannot block everything behind it. */
export const SERVER_TRIES = 6;

type Pending = Stored & { tries: number };
/** Puts a note back as it was before a note for the AI was saved on it (unless the note for the AI changed since);
 *  resolves to what happened, or an error message. */
export type Restore = () => Promise<Restored | string>;
/** A save + Fail's restore, tied to the Fail's reviewId. `armed` once the server has taken that answer. */
type HeldRestore = { run: Restore; reviewId: string; armed: boolean };
type Fetch = { card?: string; replace?: boolean };
const bucket = (type: string): keyof Counts => (type === "new" ? "new" : type === "review" ? "review" : "learning");
const learning = (c: QItem) => c.card.type === "learning" || c.card.type === "relearning";
const dueBy = (c: QItem, serverNow: number) => learning(c) && c.card.dueAt != null && c.card.dueAt <= serverNow;
const ask = (want: number) => Math.min(12, Math.max(2, want));

export class ReviewQueue {
  current: QItem | null = null;
  buffer: QItem[] = [];
  /** Bumps whenever a card is put on screen (also when undo brings the same card back). */
  shown = 0;
  loaded = false;
  nextLearningAt: number | null = null;
  /** An answer has waited longer than STALL_MS. */
  stalled = false;
  /** The last request failed at the network level; retrying. */
  offline = false;
  /** A queue request failed (network or server error) and is scheduled to retry. */
  retrying = false;
  undoing = false;
  error: string | null = null;

  private counts: Counts | null = null;
  private pending: Pending[] = [];
  private sending = false;
  private blocked = false;
  private fetching = 0;
  private seq = 0;
  private applied = 0;
  private exhausted = false;
  private refilled = false;
  private disposed = false;
  /** Card a forced fetch (undo, ?card=) still has to put on screen; kept across retries. */
  private forcing?: string;
  private fetchTries = 0;
  private wakeAt: number | null = null;
  /** Server clock minus ours, from the last response. */
  private skew = 0;
  private stallTimer?: ReturnType<typeof setTimeout>;
  private wakeTimer?: ReturnType<typeof setTimeout>;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private waiters: (() => void)[] = [];
  /** Cards taken out of this session (a note for the AI was saved on them; the server holds them out of review until
   *  it is cleared), so a response requested before the hold cannot bring one back. `seq`: the last request sent
   *  before the hold; `type` is set when the card left unanswered, so the counts lose it until a later response;
   *  `restore` (save + Fail) puts the note back as it was before the save, for an undo of that Fail. */
  private dropped = new Map<string, { seq: number; type?: string; restore?: HeldRestore }>();
  /** Set by drop() to the last request sent before the hold: until a response requested after it is applied, the
   *  buffer's `exhausted` and `refilled` are stale (the held card may have freed a daily-limit slot, and the buffer
   *  lost a card no top-up was counted for), so a short buffer is refilled once regardless. */
  private owed: number | null = null;

  /** The video's saved cards, when the session reviews only those (Watch's "Review N now"); null for the whole deck. */
  video: QueueResponse["video"] | null = null;

  /** `video`: every request asks for that video's saved cards only, so the session ends when they are done. */
  constructor(readonly deck: string, private t: Transport, private hooks: Hooks, private target = TARGET, readonly videoId?: string) {}

  /** Request fields that scope this session to one video's cards. */
  private get scope() {
    return this.videoId ? { video: this.videoId } : {};
  }

  /** Deck counts as the user should see them: the server's, less answers it has not taken yet. */
  get displayCounts(): Counts | null {
    if (!this.counts) return null;
    const c = { ...this.counts };
    for (const p of this.pending) c[bucket(p.type)] = Math.max(0, c[bucket(p.type)] - 1);
    // A card held unanswered, while the counts still come from a request sent before the hold.
    for (const h of this.dropped.values()) if (h.type && h.seq >= this.applied) c[bucket(h.type)] = Math.max(0, c[bucket(h.type)] - 1);
    return c;
  }
  get pendingCount() {
    return this.pending.length;
  }
  /** Nothing to show and nothing coming. */
  get done() {
    return this.loaded && !this.current && !this.pending.length && !this.fetching && !this.undoing && !this.retrying;
  }

  start(card?: string) {
    // Answers an earlier page never got through: send them first (in this deck's name, for the queue that comes back).
    for (const p of this.hooks.store?.adopt() ?? []) {
      const { video: _, ...body } = p.body;
      this.pending.push({ ...p, body: { ...body, deck: this.deck, ...this.scope }, tries: 0 });
    }
    if (this.pending.length) {
      this.armStall();
      void this.pump();
    }
    this.forcing = card;
    return this.fetch({ card, replace: true });
  }

  /** Records the answer for the shown card and shows the next one synchronously; returns it. */
  answer(grade: Grade, durationMs: number): QItem | null {
    const it = this.current;
    if (!it || this.undoing) return null;
    const p: Stored = {
      body: { cardId: it.card.id, version: it.card.version, grade, reviewId: ulid(), durationMs: Math.max(0, Math.round(durationMs)), deck: this.deck, exclude: [], n: 2, ...this.scope },
      type: it.card.type,
      at: Date.now(),
    };
    this.hooks.store?.save(p);
    this.pending.push({ ...p, tries: 0 });
    this.advance();
    this.armStall();
    void this.pump();
    this.emit();
    return this.current;
  }

  /** Takes a card out of this session once a note for the AI is saved on it (the server already holds it out of the
   *  queue and the counts). The card on screen leaves unanswered and the next one shows; an answered card (save +
   *  Fail) keeps its pending answer and just never comes back, e.g. as a learning re-show. With `restore`, an undo
   *  of that answer (the card's latest pending one) also restores the note (clearing the note for the AI) and brings
   *  the card back on screen. */
  drop(cardId: string, restore?: Restore) {
    const onScreen = this.current?.card.id === cardId;
    const fail = restore && this.pending.findLast((p) => p.body.cardId === cardId);
    this.dropped.set(cardId, {
      seq: this.seq,
      ...(onScreen ? { type: this.current!.card.type } : {}),
      ...(fail ? { restore: { run: restore, reviewId: fail.body.reviewId, armed: false } } : {}),
    });
    this.buffer = this.buffer.filter((c) => c.card.id !== cardId);
    if (onScreen) {
      this.current = null;
      this.advance();
    }
    // Owe one top-up: settle() runs it now if idle, or after the pending answer / in-flight request comes back.
    this.owed = this.seq;
    this.emit();
    this.settle();
  }

  /** Waits for every pending answer to settle, then undoes the last review and shows its card. If that review was a
   *  save + Fail (same reviewId, and the server took the Fail), the note for the AI is cleared too, so the card is no
   *  longer held; if that fails, or the note for the AI changed since the save and is kept, a toast says so. */
  async undo() {
    if (this.undoing) return;
    this.undoing = true;
    this.emit();
    try {
      await this.drained();
      const n = ask(this.target + 1 - this.buffer.length);
      const seq = ++this.seq;
      let res: Res<UndoResponse>;
      try {
        res = await this.t.undo({ deck: this.deck, n, exclude: [...this.held(), ...this.buffer.map((c) => c.card.id)], ...this.scope });
      } catch {
        return this.say("Offline · undo failed");
      }
      if (res.status === 401) return this.hooks.unauthorized();
      if (!res.ok) return this.say(res.body.error ?? "Nothing to undo");
      const card = res.body.cardId;
      const held = res.body.deckId === this.deck ? this.dropped.get(card) : undefined;
      // Only the undo of that very Fail: an older server reports no reviewId, and then the card has to match.
      const restore = held?.restore?.armed && (res.body.reviewId ?? held.restore.reviewId) === held.restore.reviewId ? held.restore : undefined;
      if (restore) {
        delete held!.restore; // that Fail is undone now; a later undo reverses an earlier review
        const r = await restore.run().catch(() => "Offline");
        if (typeof r === "string") this.say(`Fail undone, but the note for the AI was not removed (${r}) · the card stays held`);
        else if (r.released) {
          // The card is no longer held and may come back. The server never forces a held card, and it undid the Fail
          // before the note changed, so the undo's queue lacks this card: one more request.
          this.dropped.delete(card);
          this.say(r.kept ? "Undone · the note for the AI was already cleared" : "Undone · note for the AI removed");
          this.forcing = card;
          return await this.fetch({ card });
        } else this.say(r.kept ? "Fail undone · the note for the AI changed since the save, so it is kept · the card stays held" : "Undone · the earlier note for the AI is back · the card stays held");
      } else this.say("Undone");
      if (res.body.deckId !== this.deck) return void (this.disposed || this.hooks.navigate(res.body.deckId, card));
      this.forcing = card;
      // The undo response carries the queue led by the restored card; an older server needs a second request.
      if (res.body.queue) this.apply(seq, res.body.queue, n, { card });
      else await this.fetch({ card });
    } finally {
      this.undoing = false;
      this.settle();
      this.emit();
    }
  }

  /** Rebuilds the buffer from scratch if nothing is in flight (e.g. the tab came back after a while). */
  refresh() {
    if (!this.pending.length && !this.fetching && !this.undoing) void this.fetch({ replace: true, card: this.forcing });
  }

  /** Resolves once no answer is pending. */
  drained(): Promise<void> {
    return this.pending.length || this.sending ? new Promise((r) => this.waiters.push(r)) : Promise.resolve();
  }

  /** Re-sends held answers now: after signing in again (401), or when the browser comes back online. */
  resume() {
    this.blocked = false;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    void this.pump();
  }

  /** Stops UI updates; pending answers still finish sending. */
  dispose() {
    this.disposed = true;
    clearTimeout(this.wakeTimer);
  }

  private emit() {
    if (!this.disposed) this.hooks.change();
  }
  private say(msg: string) {
    if (!this.disposed) this.hooks.toast(msg);
  }

  private advance() {
    // A buffered learning card that has come due since the last response goes first.
    const i = this.buffer.findIndex((c) => dueBy(c, Date.now() + this.skew));
    if (i > 0) this.buffer.unshift(...this.buffer.splice(i, 1));
    this.current = this.buffer.shift() ?? null;
    if (this.current) this.shown++;
  }

  /** Cards on screen or answered but unconfirmed. */
  private held(except?: Pending) {
    const ids = this.pending.filter((p) => p !== except).map((p) => p.body.cardId);
    if (this.current) ids.push(this.current.card.id);
    return ids;
  }

  private apply(seq: number, q: QueueResponse, asked: number, f: Fetch = {}) {
    if (seq <= this.applied) return;
    this.applied = seq;
    // Requested after the last hold: this response's cards and `exhausted` already reflect it.
    if (this.owed !== null && seq > this.owed) this.owed = null;
    this.skew = q.serverNow - Date.now();
    let cards = q.cards.filter((c) => !this.dropped.has(c.card.id));
    let kept = f.replace ? [] : this.buffer;
    if (f.card) {
      this.forcing = undefined;
      if (cards[0]?.card.id === f.card) {
        // Undo / back from the editor: that card now, the one that was on screen right after it.
        if (this.current) kept = [this.current, ...kept];
        this.current = cards[0];
        this.shown++;
        cards = cards.slice(1);
      }
    }
    const held = new Set(this.held());
    kept = kept.filter((c) => !held.has(c.card.id));
    const known = new Set(kept.map((c) => c.card.id));
    const all = [...kept, ...cards.filter((c) => !held.has(c.card.id) && !known.has(c.card.id) && known.add(c.card.id))];
    // Learning cards that are due now jump the buffer (soonest first); learn-ahead ones wait for everything else.
    const due = all.filter((c) => dueBy(c, q.serverNow)).sort((a, b) => a.card.dueAt! - b.card.dueAt!);
    this.buffer = [...due, ...all.filter((c) => !due.includes(c))].slice(0, this.target + 2);
    this.counts = q.counts;
    this.video = q.video ?? null;
    this.nextLearningAt = q.nextLearningAt;
    this.wakeAt = q.wakeAt ?? q.nextLearningAt;
    this.exhausted = q.cards.length < asked;
    this.loaded = true;
    this.error = null;
    if (!this.current) this.advance();
  }

  private async fetch(f: Fetch = {}): Promise<void> {
    const seq = ++this.seq;
    this.fetching++;
    const exclude = [...this.held(), ...(f.replace ? [] : this.buffer.map((c) => c.card.id))].filter((id) => id !== f.card);
    const n = ask(this.target + 1 - (f.replace ? 0 : this.buffer.length));
    let res: Res<QueueResponse> | null = null;
    try {
      res = await this.t.queue({ deck: this.deck, n, exclude, card: f.card, ...this.scope });
    } catch {
      /* network */
    }
    this.fetching--;
    if (!res || res.status >= 500 || res.status === 429) {
      // Network or server trouble: retry (keeping a forced card), never show "Done" for it.
      this.offline = !res;
      this.retrying = true;
      this.emit();
      clearTimeout(this.wakeTimer);
      if (!this.disposed) this.wakeTimer = setTimeout(() => this.retry(), backoff(++this.fetchTries + 1));
      return;
    }
    this.offline = this.retrying = false;
    this.fetchTries = 0;
    if (res.status === 401) return this.hooks.unauthorized();
    if (!res.ok) {
      this.error = res.body.error ?? "Could not load cards";
      this.forcing = undefined;
      this.loaded = this.exhausted = true; // no automatic refetch of a request the server rejects
      this.say(this.error);
    } else this.apply(seq, res.body, n, f);
    this.settle();
  }

  private async pump(): Promise<void> {
    // One send at a time; while a retry is scheduled, new answers just queue behind it.
    if (this.sending || this.blocked || this.retryTimer || !this.pending.length) return;
    this.sending = true;
    const p = this.pending[0];
    p.body.exclude = [...this.held(p), ...this.buffer.map((c) => c.card.id)];
    p.body.n = ask(this.target - this.buffer.length);
    const seq = ++this.seq;
    let res: Res<AnswerResponse> | null = null;
    try {
      res = await this.t.answer(p.body);
    } catch {
      /* network */
    }
    this.sending = false;
    if (!res || res.status === 429 || (res.status >= 500 && p.tries + 1 < SERVER_TRIES)) {
      this.offline = !res;
      p.tries++;
      this.emit();
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined;
        void this.pump();
      }, backoff(p.tries));
      return;
    }
    this.offline = false;
    if (res.status === 401) {
      this.blocked = true;
      return this.hooks.unauthorized();
    }
    this.pending.shift();
    this.hooks.store?.drop(p.body.reviewId);
    // A save + Fail's restore applies only to a Fail the server took; a dropped or rejected Fail cannot be undone.
    for (const h of this.dropped.values()) {
      if (h.restore?.reviewId !== p.body.reviewId) continue;
      if (res.ok) h.restore.armed = true;
      else delete h.restore;
    }
    let stale = false;
    if (res.ok) {
      if (res.body.buried) this.say("Buried until tomorrow · tagged potential_leech");
      else if (res.body.leech) this.say("Leech · tagged");
      if (res.body.queue) {
        this.apply(seq, res.body.queue, p.body.n);
        this.refilled = false;
      } else stale = true;
    } else {
      // 409 (card changed elsewhere) or a rejected answer: drop it; the card comes back via a fresh queue.
      this.say(res.status === 409 ? "Card changed elsewhere — reloaded" : `Answer not saved: ${res.body.error ?? res.status}`);
      stale = true;
    }
    this.armStall();
    if (this.pending.length) void this.pump();
    else {
      this.waiters.splice(0).forEach((w) => w());
      if (stale && !this.undoing) return void this.fetch({ replace: true });
    }
    this.settle();
  }

  /** After any response: top up a short buffer, or wake when the next learning card is due. */
  private settle() {
    if (this.disposed) return;
    if (!this.pending.length && !this.fetching && !this.undoing) {
      clearTimeout(this.wakeTimer);
      // A queue request still owed (it failed, or its forced card never got on screen): something just worked, so now.
      if (this.retrying || this.forcing) return void this.fetch({ card: this.forcing });
      // At most one top-up per answer (or per drop), so a server that keeps returning held cards cannot loop us.
      if (this.buffer.length < REFILL_BELOW && (this.owed !== null || (!this.exhausted && !this.refilled))) {
        this.owed = null;
        this.refilled = true;
        return void this.fetch();
      }
      if (this.done && this.wakeAt) this.wakeTimer = setTimeout(() => this.refresh(), Math.max(5000, this.wakeAt - this.skew - Date.now()));
    }
    this.emit();
  }

  private retry() {
    if (!this.pending.length && !this.fetching && !this.undoing) void this.fetch({ card: this.forcing });
  }

  private armStall() {
    clearTimeout(this.stallTimer);
    const head = this.pending[0];
    this.stalled = !!head && Date.now() - head.at >= STALL_MS;
    if (head && !this.stalled) {
      this.stallTimer = setTimeout(() => {
        this.stalled = this.pending[0] === head;
        this.emit();
      }, STALL_MS - (Date.now() - head.at));
    }
  }
}
