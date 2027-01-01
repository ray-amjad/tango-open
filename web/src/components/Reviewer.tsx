import { DEFAULT_REVEAL_AUDIO } from "@/lib/contract";
import { useEffect, useLayoutEffect, useState } from "preact/hooks";
import { highlightWord } from "@/lib/highlight";
import { takeOver } from "../answers";
import { api } from "../api";
import { Echo } from "../echo";
import { restoreAiNote } from "../noteForm";
import { Player, preload } from "../media";
import { answerDirection, canMove, play } from "../motion";
import { ReviewQueue, type Store, type Stored, type Transport } from "../queue";
import { navigate } from "../router";
import type { ButtonMode, Grade, RevealAudio, Settings } from "../types";
import { AiNote, Spark } from "./AiNote";
import { EchoPanel } from "./Echo";
import { BackIcon, MicIcon, PlayIcon, ReplayIcon, StopIcon, TranslateIcon, UndoIcon } from "./Icons";
import { TestBanner } from "./Nav";
import { Pitch, primaryPattern } from "./Pitch";

const transport: Transport = {
  queue: ({ deck, n, exclude, card, video }) => {
    const q = new URLSearchParams({ deck, n: String(n) });
    for (const id of exclude) q.append("exclude", id);
    if (card) q.set("card", card);
    if (video) q.set("video", video);
    return api(`/api/review/queue?${q}`);
  },
  answer: (body) => api("/api/review/answer", { json: body }),
  undo: (body) => api("/api/review/undo", { json: body }),
};

// Unsettled answers survive a reload or an evicted tab (iOS fires no beforeunload); the next reviewer sends them.
const KEY = "ca.answer.";
let adopted = false;
const quiet = (f: () => void) => {
  try {
    f();
  } catch {
    /* storage full or blocked: the answer still lives in memory */
  }
};
const store: Store = {
  save: (p) => quiet(() => localStorage.setItem(KEY + p.body.reviewId, JSON.stringify(p))),
  drop: (id) => quiet(() => localStorage.removeItem(KEY + id)),
  adopt() {
    const out: Stored[] = [];
    if (adopted) return out;
    adopted = true;
    quiet(() => {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k?.startsWith(KEY)) out.push(JSON.parse(localStorage.getItem(k)!) as Stored);
      }
    });
    return out.sort((a, b) => a.at - b.at);
  },
};

const scrollTop = () => document.querySelector(".card-scroll")?.scrollTo(0, 0);
const REVEAL: "unfold" | "flip" = "unfold";



/** A key cap: shown only where there is a keyboard (see .k in styles.css), and left out of button names. */
const K = ({ children }: { children: string }) => (
  <kbd className="k" aria-hidden>
    {children}
  </kbd>
);

const SHORTCUTS: [string[], string][] = [
  [["space", "↩"], "Show answer, then Pass (Good with four buttons)"],
  [["1", "2"], "Fail, Pass (four buttons: 1–4)"],
  [["r"], "Replay audio"],
  [["t"], "Show or hide the English"],
  [["s"], "Shadow the sentence: listen, then echo it (again: stop)"],
  [["b"], "After a take: native, then your take"],
  [["n"], "Note for the AI"],
  [["e"], "Edit the note"],
  [["z", "⌘Z"], "Undo"],
  [["?"], "This list"],
];

/** A Daily session around this reviewer (pages/Session.tsx): its top bar (End, the countdown, cards done) replaces
 *  the deck's, it hears of every answer, and of the deck running dry so it can move to the next deck. */
export type SessionBar = { clock: string; timeUp: boolean; progress: number; cards: number; end(): void; answered(): void; done(): void };

/** The reviewer's imperative side (queue, audio, timing), kept out of hooks so the component only renders it. */
class Session {
  readonly q: ReviewQueue;
  readonly player: Player;
  /** Inline shadowing on the back (echo.ts): takes go to the Shadow tab; it never answers the card. */
  readonly echo: Echo;
  toast: string | null = null;
  peak = 0;
  /** Answers of the previous reviewer still being sent; this one starts once they land. */
  waiting = 0;
  private revealed = -1;
  private revealedAt = 0;
  private englishShown = -1;
  private down: { x: number; y: number; at: number; touch: boolean } | null = null;
  /** The last tap-zone answer, for a brief red or green flash. */
  zoneFlash: { side: "l" | "r"; n: number } | null = null;
  private zoneTimer?: ReturnType<typeof setTimeout>;
  private answeredAt = 0;
  private played = 0;
  private shownAt = Date.now();
  private toastTimer?: ReturnType<typeof setTimeout>;
  revealFrom: DOMRect | null = null;
  private incomingShown = -1;
  private ghost: HTMLElement | null = null;
  private revealAudio: RevealAudio = DEFAULT_REVEAL_AUDIO;
  /** The note-for-the-AI sheet or the shortcut list; while one is open, review keys are off. */
  modal: "note" | "help" | null = null;
  /** The Daily session's hooks, refreshed on every render. */
  session?: SessionBar;

  constructor(deck: string, private initialCard: string | undefined, private render: () => void, private video?: string) {
    this.player = new Player(render);
    this.echo = new Echo(render, () => this.player.stop());
    this.q = new ReviewQueue(deck, transport, {
      change: render,
      toast: (m) => this.flash(m),
      unauthorized: () => {}, // api() already shows the sign-in screen
      // Undo is global: if the review was in another deck, go there to show the restored card.
      navigate: (d, card) => navigate(`/review/${d}?card=${card}`),
      store,
    }, undefined, video);
  }

  get side() {
    return this.q.current && this.revealed === this.q.shown ? "back" : "front";
  }

  flash(msg: string) {
    this.toast = msg;
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => ((this.toast = null), this.render()), 2200);
    this.render();
  }

  mount() {
    const q = this.q;
    // A new reviewer waits for the previous one's answers to land before fetching, so the server's queue already
    // reflects them (e.g. after a trip to the editor).
    const prev = takeOver(q);
    prev?.resume();
    this.waiting = prev?.pendingCount ?? 0;
    if (this.waiting) this.render();
    void (prev ? prev.drained() : Promise.resolve()).then(() => {
      this.waiting = 0;
      return q.start(this.initialCard);
    });
    const onVisible = () => document.visibilityState === "visible" && (q.pendingCount ? q.resume() : q.refresh());
    const onOnline = () => q.resume();
    const onUnload = (e: BeforeUnloadEvent) => (q.pendingCount || this.echo.pendingCount) && e.preventDefault();
    document.addEventListener("visibilitychange", onVisible);
    addEventListener("beforeunload", onUnload);
    addEventListener("online", onOnline);
    return () => {
      q.dispose();
      this.player.dispose();
      this.echo.dispose();
      clearTimeout(this.toastTimer);
      clearTimeout(this.zoneTimer);
      this.ghost?.remove();
      document.removeEventListener("visibilitychange", onVisible);
      removeEventListener("beforeunload", onUnload);
      removeEventListener("online", onOnline);
    };
  }

  /** A card went on screen: keep it in the URL (so the editor's Back, or a reload, shows it again; ?video= stays, so
   *  the session stays on that video's cards), and play its sentence unless answer() already did inside the key/tap
   *  gesture. */
  onShown() {
    const cur = this.q.current;
    this.shownAt = Date.now();
    const q = new URLSearchParams();
    if (this.video) q.set("video", this.video);
    if (cur) q.set("card", cur.card.id);
    const qs = q.toString();
    history.replaceState(null, "", qs ? `?${qs}` : location.pathname);
    if (cur && this.played !== this.q.shown) {
      this.played = this.q.shown;
      scrollTop();
      this.player.play([cur.note.sentenceAudioUrl]);
    }
  }

  /** A tap on Show answer: ignored right after an answer, so a double tap on Pass cannot reveal the next card. */
  revealTap() {
    if (Date.now() - this.answeredAt >= 300) this.reveal();
  }

  reveal() {
    const n = this.q.current?.note;
    if (!n || this.side !== "front") return;
    this.ghost?.remove();
    this.ghost = null;
    this.revealFrom = document.querySelector(".review .word.front")?.getBoundingClientRect() ?? null;
    if (REVEAL === "flip" && canMove()) {
      const front = document.querySelector<HTMLElement>(".review .card");
      const rect = front?.getBoundingClientRect();
      if (front && rect) {
        const copy = front.cloneNode(true) as HTMLElement;
        copy.inert = true;
        copy.setAttribute("aria-hidden", "true");
        Object.assign(copy.style, { position: "fixed", left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, pointerEvents: "none", zIndex: "1" });
        document.querySelector(".review")?.appendChild(copy);
        void play(copy, [{ transform: "perspective(1100px) rotateY(0)" }, { transform: "perspective(1100px) rotateY(90deg)" }], 130, { easing: "ease-in", fill: "forwards" }).then(() => copy.remove());
      }
    }
    this.revealed = this.q.shown;
    this.revealedAt = Date.now();
    // The sentence was just heard on the front, so by default only the answer side's audio plays, and straight
    // away: turning over mid-sentence means it was heard enough (Replay brings it back). With no explanation
    // audio the sentence plays on. "both" replays the sentence first, as Anki does.
    if (this.revealAudio === "both") this.player.play([n.sentenceAudioUrl, n.explanationAudioUrl]);
    else if (this.revealAudio === "explanation" && n.explanationAudioUrl) this.player.play([n.explanationAudioUrl]);
    this.render();
  }

  takeRevealFrom() {
    const from = this.revealFrom;
    this.revealFrom = null;
    return from;
  }

  takeIncoming(shown: number) {
    if (this.incomingShown !== shown) return false;
    this.incomingShown = -1;
    return true;
  }

  answer(grade: Grade, fly = true) {
    if (this.side !== "back") return;
    const old = fly && canMove() ? document.querySelector<HTMLElement>(".review .card") : null;
    const rect = old?.getBoundingClientRect();
    const ghost = old?.cloneNode(true) as HTMLElement | undefined;
    // A take still recording stops (and is saved) before the next card's sentence plays.
    this.echo.interrupt();
    const before = this.q.pendingCount;
    const next = this.q.answer(grade, Date.now() - this.shownAt);
    if (this.q.pendingCount > before) {
      this.session?.answered();
      if (next) this.incomingShown = this.q.shown;
      this.ghost?.remove();
      if (ghost && rect) {
        ghost.setAttribute("aria-hidden", "true");
        ghost.inert = true;
        ghost.removeAttribute("id");
        ghost.removeAttribute("data-testid");
        ghost.querySelectorAll("[id], [data-testid], audio, video").forEach((el) => {
          el.removeAttribute("id");
          el.removeAttribute("data-testid");
          if (el.matches("audio, video")) el.remove();
        });
        ghost.classList.add("answer-ghost");
        Object.assign(ghost.style, { position: "fixed", left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px`, pointerEvents: "none", zIndex: "1" });
        // A card scrolled down reaches above its window: keep the copy out of the top bar.
        const cut = Math.max(0, (document.querySelector(".card-scroll")?.getBoundingClientRect().top ?? 0) - rect.top);
        ghost.style.clipPath = `inset(${cut}px 0 0 0)`;
        const tint = document.createElement("i");
        tint.className = `answer-ghost-tint ${answerDirection(grade) < 0 ? "fail" : "pass"}`;
        ghost.appendChild(tint);
        document.querySelector(".review")?.appendChild(ghost);
        this.ghost = ghost;
        void play(ghost, [{ transform: "none", opacity: 1 }, { transform: `translateX(${answerDirection(grade) * 75}%) rotate(${answerDirection(grade) * 5}deg)`, opacity: 0 }], 220, { easing: "ease-in", fill: "forwards" }).then(() => { if (this.ghost === ghost) this.ghost = null; ghost.remove(); });
      }
    }
    this.shownAt = this.answeredAt = Date.now();
    scrollTop();
    if (next) {
      this.played = this.q.shown;
      this.player.play([next.note.sentenceAudioUrl]);
    } else this.player.stop();
  }

  /** The English stays blurred until asked for, on each card. */
  get english() {
    return this.englishShown === this.q.shown;
  }

  toggleEnglish() {
    if (this.side !== "back") return;
    this.englishShown = this.english ? -1 : this.q.shown;
    this.render();
  }

  setSession(v: SessionBar | undefined) {
    this.session = v;
  }

  setRevealAudio(v: RevealAudio) {
    this.revealAudio = v;
  }

  open(modal: "note" | "help" | null) {
    if (modal === "note" && !this.q.current) return;
    this.modal = modal;
    this.render();
  }

  /** Saves the note for the AI (the whole field; empty clears it). A saved note holds the card out of review until
   *  the AI fixes it, so it leaves this session now; with `fail` the Fail is recorded first (the lapse is real, and
   *  the card returns as a relearning card once released). Undo of that Fail also puts the note back as it was before
   *  the save (usually empty), so the card returns now, unless the AI or the editor changed the note for the AI since
   *  the save: then the newer note stays (see restoreAiNote). A plain save is not an answer and Undo does not reverse it.
   *  Resolves to an error message, or null. */
  async saveNote(text: string, fail: boolean): Promise<string | null> {
    const cur = this.q.current;
    const n = cur?.note;
    if (!cur || !n) return "No card";
    const before = n.aiInstructions ?? "";
    const error = await this.patchNote(n, text);
    if (error) return error === "Offline" ? "Offline · not saved" : error;
    this.modal = null;
    // The card may have left the screen while saving (another key, an undo): it is only answered if still shown.
    const failed = fail && this.q.current === cur;
    if (failed) this.answer(1, false);
    const restore = async () => {
      const r = await restoreAiNote(api, n.id, text, before);
      if (typeof r !== "string" && !r.kept) n.aiInstructions = before;
      return r;
    };
    if (text) this.q.drop(cur.card.id, failed ? restore : undefined);
    this.flash(text ? "Saved for the AI · held until it is fixed" : "Note cleared");
    return null;
  }

  /** Sets a note's note for the AI (the whole field); resolves to an error message, or null. */
  private async patchNote(n: NonNullable<ReviewQueue["current"]>["note"], text: string): Promise<string | null> {
    const res = await api(`/api/notes/${n.id}`, { method: "PATCH", json: { ai_instructions: text } }).catch(() => null);
    if (!res) return "Offline";
    if (!res.ok) return res.body.error ?? "Save failed";
    n.aiInstructions = text;
    return null;
  }

  pointerDown(e: PointerEvent) {
    this.down = { x: e.clientX, y: e.clientY, at: Date.now(), touch: e.pointerType === "touch" };
  }

  /** Phone taps on the card itself: either half shows the answer; then the right half passes and the left fails.
   *  Scrolls, long presses, text selection and taps on controls don't count. */
  tapZone(e: MouseEvent) {
    const d = this.down;
    this.down = null;
    if (!d?.touch || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 10 || Date.now() - d.at > 600) return;
    // The path from dispatch time: a control's own handler may already have re-rendered it out of the DOM (the
    // English veil does), and closest() on a detached target finds nothing, so the tap would answer the card.
    const onControl = e.composedPath().some((el) => el instanceof Element && el.matches("button, a, input, textarea, .english, .ai-pending, .echo"));
    if (onControl || getSelection()?.toString()) return;
    if (this.side === "front") return this.revealTap();
    // A quick double tap must not reveal and answer in one go.
    if (Date.now() - this.revealedAt < 300) return;
    const side = e.clientX >= innerWidth / 2 ? "r" : "l";
    this.zoneFlash = { side, n: (this.zoneFlash?.n ?? 0) + 1 };
    clearTimeout(this.zoneTimer);
    this.zoneTimer = setTimeout(() => ((this.zoneFlash = null), this.render()), 400);
    this.answer(side === "r" ? 3 : 1);
  }

  /** The card's own play buttons: the Shadow panel stops first (a take running is kept). */
  play(urls: (string | null | undefined)[]) {
    this.echo.interrupt();
    this.player.play(urls);
  }

  /** On the back only, and only for a card with sentence audio. */
  get canEcho() {
    return this.side === "back" && !!this.q.current?.note.sentenceAudioUrl;
  }

  replay() {
    const n = this.q.current?.note;
    if (n) this.play(this.side === "front" ? [n.sentenceAudioUrl] : [n.sentenceAudioUrl, n.explanationAudioUrl]);
  }

  tapToStart() {
    this.player.needsTap = false;
    this.player.next();
  }

  key(e: KeyboardEvent, mode: ButtonMode) {
    if (this.modal === "help" && (e.key === "Escape" || e.key === "?")) return this.open(null);
    if (this.modal || e.repeat || e.altKey || (e.target as HTMLElement)?.closest?.("input, textarea")) return;
    const k = e.key;
    // ⌘Z / Ctrl+Z undoes like Anki; other modified keys stay with the browser.
    if (e.metaKey || e.ctrlKey) {
      if (k.toLowerCase() === "z" && !e.shiftKey) {
        e.preventDefault();
        void this.q.undo();
      }
      return;
    }
    const n = this.q.current?.note;
    if (k === " " || k === "Enter") {
      e.preventDefault();
      if (this.side === "front") this.reveal();
      else this.answer(3);
    } else if (this.side === "back" && /^[1-4]$/.test(k)) {
      const g = Number(k) as Grade;
      // Fail / Pass mode: 1 fails, 2 passes, 3 and 4 do nothing.
      if (mode === "four") this.answer(g);
      else if (g <= 2) this.answer(g === 1 ? 1 : 3);
    } else if (k === "r") this.replay();
    else if (k === "z") void this.q.undo();
    else if (k === "e" && n) navigate(`/notes/${n.id}`);
    else if (k === "t") this.toggleEnglish();
    else if (k === "s" && this.canEcho) this.echo.press();
    else if (k === "b" && this.canEcho) this.echo.both();
    else if (k === "n") {
      e.preventDefault(); // or the n lands in the sheet's textarea
      this.open("note");
    } else if (k === "?") this.open("help");
  }

  /** Share of the session's peak due count already answered. */
  progress(remaining: number) {
    this.peak = Math.max(this.peak, remaining);
    return this.peak ? Math.max(0, Math.min(1, 1 - remaining / this.peak)) : 0;
  }
}

/** `video`: review only the cards saved from that 見る video (Watch's "Review N now"), then stop. */
export function Reviewer(props: { deckId: string; deckName: string; settings: Settings; initialCard?: string; video?: string; session?: SessionBar }) {
  const [, setTick] = useState(0);
  const [s] = useState(() => new Session(props.deckId, props.initialCard, () => setTick((t) => t + 1), props.video));
  const { q, player } = s;
  const mode = props.settings.buttonMode;
  const cur = q.current;
  const session = props.session;
  useEffect(() => s.setSession(session));
  // A session moves on to its next deck once this one has nothing left (an error stays on screen, below).
  const sessionDone = !!session && q.done && !q.error;

  useEffect(() => s.mount(), [s]);
  useEffect(() => {
    if (sessionDone) s.session?.done();
  }, [s, sessionDone]);
  useEffect(() => s.setRevealAudio(props.settings.revealAudio), [s, props.settings.revealAudio]);
  // Also when the queue runs dry (current → null), so the URL drops ?card= of a card already answered.
  useEffect(() => s.onShown(), [s, q.shown, cur]);
  // Each card shown starts the Shadow panel afresh (a take still recording on the last one is stopped and saved).
  useEffect(() => s.echo.setCard(`${q.shown}:${cur?.card.id ?? ""}`, cur?.note.id, cur?.note.sentenceAudioUrl), [s, q.shown, cur]);
  // advance() shifts the buffer in place, so this keys on the card shown too.
  useEffect(() => preload(cur ? [cur, ...q.buffer] : q.buffer), [cur, q.shown, q.buffer]);
  useEffect(() => {
    const f = (e: KeyboardEvent) => s.key(e, mode);
    addEventListener("keydown", f);
    return () => removeEventListener("keydown", f);
  }, [s, mode]);

  const n = cur?.note;
  const side = s.side;
  const counts = q.displayCounts;
  const progress = s.progress(counts ? counts.new + counts.learning + counts.review : 0);
  const intervals = cur?.intervals;
  const playing = player.playing;
  const undo = () => void q.undo();
  const noted = !!n?.aiInstructions;
  const fromVideo = props.video ? q.video : null;

  useLayoutEffect(() => {
    if (side !== "back" || !n) return;
    const card = document.querySelector<HTMLElement>(".review .card");
    const word = card?.querySelector<HTMLElement>(".word");
    if (!card || !word) return;
    const from = s.takeRevealFrom();
    if (!from) return;
    if (REVEAL === "unfold") {
      const to = word.getBoundingClientRect();
      void play(word, [{ transform: `translate(${from.x + from.width / 2 - to.x - to.width / 2}px, ${from.bottom - to.bottom}px)` }, { transform: "none" }], 240);
      card.querySelectorAll(":scope > :not(.word)").forEach((el, i) => void play(el, [{ opacity: 0, transform: "translateY(10px)" }, { opacity: 1, transform: "none" }], 200, { delay: 60 + i * 35 }));
    } else {
      void play(card, [{ transform: "perspective(1100px) rotateY(-90deg)" }, { transform: "perspective(1100px) rotateY(0)" }], 170, { easing: "ease-out" });
    }
  }, [s, side, q.shown, n]);
  useLayoutEffect(() => {
    if (side !== "front" || !s.takeIncoming(q.shown)) return;
    void play(document.querySelector(".review .card"), [{ transform: "scale(.96)" }, { transform: "none" }], 200, { delay: 60 });
  }, [s, side, q.shown]);

  return (
    <div className="review" data-card-id={cur?.card.id} data-side={side}>
      {props.settings.testDb && <TestBanner />}
      {!session && (
        <div className="progress">
          <i style={{ width: `${progress * 100}%` }} />
        </div>
      )}
      <div className={`topbar${session ? " session-top" : ""}`}>
        {session ? (
          <button className="back session-end" onClick={() => session.end()}>
            <span className="session-end-label">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
              End
            </span>
          </button>
        ) : (
          <a href="/" className="back">
            <BackIcon />
            <span className="t">{props.deckName}{props.video && " · this video"}</span>
          </a>
        )}
        {session && (
          <span className={`session-clock${session.timeUp ? " up" : ""}`} data-testid="session-clock" aria-live="off">
            {session.timeUp ? "Time's up" : `${session.clock} left`}
          </span>
        )}
        <span className="grow" />
        {q.stalled && (
          <span className="sync" title="Answers waiting to reach the server">
            {q.offline ? "Offline" : "Syncing"} · {q.pendingCount}
          </span>
        )}
        {session && (
          <span className="session-cards" data-testid="session-cards">
            {session.cards} card{session.cards === 1 ? "" : "s"}
          </span>
        )}
        {counts && !session && (
          <span className="counts">
            <span className={`c-new${counts.new ? "" : " c-zero"}`}>{counts.new}</span>
            <span className={`c-learn${counts.learning ? "" : " c-zero"}`}>{counts.learning}</span>
            <span className={`c-due${counts.review ? "" : " c-zero"}`}>{counts.review}</span>
          </span>
        )}
        <button className="desk-only" onClick={undo} title="Undo (z or ⌘Z)">
          Undo<K>z</K>
        </button>
        {n && (
          <a className="btn ghost sm" href={`/notes/${n.id}`} title="Edit (e)">
            Edit<K>e</K>
          </a>
        )}
        {n && (
          <button className={`ai-btn desk-only${noted ? " full" : ""}`} onClick={() => s.open("note")} title="Note for the AI (n)">
            <Spark />
            AI<K>n</K>
          </button>
        )}
        <button className="desk-only" onClick={() => s.open("help")} title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts">
          <K>?</K>
        </button>
      </div>
      {session && (
        <div className="progress session-progress">
          <i style={{ width: `${session.progress * 100}%` }} />
        </div>
      )}

      {s.zoneFlash && <div className={`zone-flash ${s.zoneFlash.side}`} key={s.zoneFlash.n} />}
      <div className="card-scroll" onPointerDown={(e) => s.pointerDown(e)} onClick={(e) => s.tapZone(e)}>
        {q.done && props.video && !q.error && (
          <div className="review-done">
            <h1 className="jp">お疲れさま 🎉</h1>
            <p className="sub">
              {fromVideo ? `${fromVideo.total} card${fromVideo.total === 1 ? "" : "s"}` : "Cards"} from this video done.{" "}
              {q.nextLearningAt
                ? `Some come back at ${new Date(q.nextLearningAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}; the rest are scheduled into the deck.`
                : "They are scheduled into the deck and come back with your normal reviews."}
            </p>
          </div>
        )}

        {q.done && !(props.video && !q.error) && !sessionDone && (
          <div className="review-done">
            {q.error ? <h1>Can’t show cards</h1> : <h1 className="jp">お疲れさま 🎉</h1>}
            <p className="sub">
              {props.deckName} · {q.error || (q.nextLearningAt ? `Next learning card at ${new Date(q.nextLearningAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.` : "Nothing else is due today.")}
            </p>
          </div>
        )}

        {!cur && !q.done && (s.waiting > 0 || q.stalled || q.offline || q.retrying) && (
          <div className="done">
            <p>{s.waiting ? `Syncing previous answers · ${s.waiting}` : q.offline ? "Waiting for the connection…" : "Waiting for the server…"}</p>
          </div>
        )}

        {n && side === "front" && (
          <div className="card" key={`front-${q.shown}`}>
            <div className="word front">{n.wordForm ? n.reading || n.wordForm : ""}</div>
            <div>
              <button className={`play big${playing === n.sentenceAudioUrl ? " playing" : ""}`} onClick={() => s.play([n.sentenceAudioUrl])} aria-label="Play sentence" title="Replay (r)">
                <PlayIcon />
                <K>r</K>
              </button>
            </div>
          </div>
        )}

        {n && side === "back" && (
          <div className="card" key={`back-${q.shown}`}>
            <div className="word" data-pattern={primaryPattern(n.pitch)}>
              {n.reading && n.reading !== n.wordForm && <span className="reading">{n.reading}</span>}
              {n.wordForm}
            </div>
            {n.pictureUrl ? <img className="picture" src={n.pictureUrl} alt="" /> : n.pictureText && <div className="picture-text">{n.pictureText}</div>}
            {/* The play button sits on the right, as the explanation's does. */}
            <div className="sentence">
              <span dangerouslySetInnerHTML={{ __html: highlightWord(n.sentenceHtml, n.wordForm) }} />
              {n.sentenceAudioUrl && (
                <button className={`play${playing === n.sentenceAudioUrl ? " playing" : ""}`} onClick={() => s.play([n.sentenceAudioUrl])} aria-label="Play sentence">
                  <PlayIcon />
                </button>
              )}
            </div>
            {n.sentenceAudioUrl && <EchoPanel e={s.echo} />}
            {n.pitch ? <Pitch pitch={n.pitch} /> : n.pitchHtml ? <div className="pitch-html" dangerouslySetInnerHTML={{ __html: n.pitchHtml }} /> : null}
            {(n.explanationHtml || n.explanationAudioUrl) && (
              <div className="explanation">
                {n.explanationAudioUrl && (
                  <button className={`play${playing === n.explanationAudioUrl ? " playing" : ""}`} onClick={() => s.play([n.explanationAudioUrl])} aria-label="Play explanation">
                    <PlayIcon />
                  </button>
                )}
                <span dangerouslySetInnerHTML={{ __html: n.explanationHtml }} />
              </div>
            )}
            {n.englishHtml && (
              <div className={`english${s.english ? " open" : ""}`} role="button" aria-expanded={s.english} title="English (t)" onClick={() => s.toggleEnglish()}>
                <div className="en" aria-hidden={!s.english} dangerouslySetInnerHTML={{ __html: n.englishHtml }} />
                {!s.english && (
                  <div className="veil">
                    Show English<K>t</K>
                  </div>
                )}
              </div>
            )}
            {noted && (
              <div className="ai-pending">
                <div className="meta">
                  <Spark />
                  Note for the AI
                  <span className="grow" />
                  <button className="btn ghost sm" onClick={() => s.open("note")}>Edit</button>
                  <button className="btn ghost sm" onClick={() => void s.saveNote("", false).then((err) => err && s.flash(err))}>Clear</button>
                </div>
                {n.aiInstructions}
              </div>
            )}
          </div>
        )}
      </div>

      {q.done && props.video && !q.error && (
        <div className="wfoot review-done-foot">
          <a className="btn" href="/watch">Back to Watch</a>
          <a className="btn primary" href={`/review/${props.deckId}`}>Back to deck</a>
        </div>
      )}
      {q.done && !(props.video && !q.error) && !sessionDone && (
        <div className="wfoot review-done-foot">
          <a className="btn primary" href="/">Back to decks</a>
        </div>
      )}

      {cur && n && (
        <div className="pill">
          {/* Phones: the tools sit in the bottom bar, in thumb reach; with a keyboard they live in the top bar. */}
          <div className="tools tool-row icon-row touch-only">
            {/* Icons only; each button keeps its name for screen readers and tests. */}
            <button className="btn tonal" onClick={undo} aria-label="Undo">
              <UndoIcon />
            </button>
            {s.canEcho ? (
              // On the back, Shadow takes Replay's place: the sentence's own play button replays it.
              <button
                className={`btn tonal shadow-btn${s.echo.phase === "rec" ? " on" : ""}`}
                onClick={() => s.echo.press()}
                aria-label={s.echo.phase === "rec" ? "Stop" : s.echo.phase === "listen" ? "Speak now" : "Shadow"}
              >
                {s.echo.phase === "rec" ? <StopIcon /> : <MicIcon />}
              </button>
            ) : (
              <button className="btn tonal" onClick={() => s.replay()} aria-label="Replay">
                <ReplayIcon />
              </button>
            )}
            {side === "back" && n.englishHtml && (
              <button className={`btn tonal${s.english ? " on" : ""}`} onClick={() => s.toggleEnglish()} aria-label={s.english ? "Hide English" : "English"} aria-pressed={s.english}>
                <TranslateIcon />
              </button>
            )}
            <button className={`btn tonal ai-btn${noted ? " full" : ""}`} onClick={() => s.open("note")} aria-label="Note">
              <Spark />
            </button>
          </div>
          {side === "front" ? (
            <button className="show" onClick={() => s.revealTap()}>
              Show answer<K>space</K>
            </button>
          ) : mode === "pass_fail" ? (
            <div className="answers two">
              <button className="g1" onClick={() => s.answer(1)}>
                <small>{intervals?.[1]}</small>Fail<K>1</K>
              </button>
              <button className="g3" onClick={() => s.answer(3)}>
                <small>{intervals?.[3]}</small>Pass<K>2</K>
              </button>
            </div>
          ) : (
            <div className="answers four">
              {(["Again", "Hard", "Good", "Easy"] as const).map((label, i) => (
                <button key={label} className={`g${i + 1}`} onClick={() => s.answer((i + 1) as Grade)}>
                  <small>{intervals?.[`${i + 1}` as "1"]}</small>
                  {label}
                  <K>{String(i + 1)}</K>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {s.modal === "note" && n && (
        <AiNote key={cur!.card.id} word={n.wordForm} initial={n.aiInstructions} canFail={side === "back"} save={(text, fail) => s.saveNote(text, fail)} close={() => s.open(null)} />
      )}
      {s.modal === "help" && (
        <div className="ai-layer" onClick={() => s.open(null)}>
          <div className="shortcuts" role="dialog" aria-label="Keyboard shortcuts">
            <h2>Keyboard shortcuts</h2>
            <table>
              <tbody>
                {SHORTCUTS.map(([keys, what]) => (
                  <tr key={what}>
                    <td>
                      {keys.map((k) => (
                        <kbd key={k} className="k">
                          {k}
                        </kbd>
                      ))}
                    </td>
                    <td>{what}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {player.needsTap && (
        <div className="overlay">
          <button className="btn primary lg" onClick={() => s.tapToStart()}>
            Tap to start audio
          </button>
        </div>
      )}
      {s.toast && <div className="toast">{s.toast}</div>}
    </div>
  );
}
