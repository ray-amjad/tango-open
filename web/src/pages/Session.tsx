// The Daily session (/session): a timed run through the decks picked on the Decks home (every deck by default, and
// for a session saved before it kept its decks), started from there. It is the normal reviewer (same queue, same
// scheduler, same daily limits) with a session top bar, taking those decks in the Decks order: when one has nothing left it moves to the next, and after the last it asks for the list again (learning
// cards may have come due). The clock counts only while the page is on screen. When time is up mid-card, that card
// is finished first; then the done screen. Every few seconds, and whenever the page hides or the session ends, the
// running total goes to the server (study_sessions), which sums today's sessions across devices.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { Reviewer, type SessionBar } from "../components/Reviewer";
import { activeSession, saveSession, syncSession } from "../dailySession";
import { loadDecks } from "../decks";
import { navigate } from "../router";
import { elapsed, extend, fmtClock, pause, pausedLeft, progress, remaining, resume, snapshot, timeUp, wholeMinutes, type Saved } from "../sessionClock";
import { sessionDecks } from "../sessionDecks";
import { countUp } from "../motion";
import { DAILY_GOAL_MIN, type StudyToday } from "@/lib/contract";
import type { Deck, Settings } from "../types";

const SYNC_MS = 30_000;
const TICK_MS = 500;
type Reason = "time" | "end" | "empty";

const hasCards = (d: Deck) => d.counts.new + d.counts.learning + d.counts.review > 0;

/** The session's imperative side (clock, deck order, syncing), kept out of hooks like the reviewer's Session. */
class Run {
  finished: Reason | null = null;
  /** The session's decks with cards, in Decks order, for this pass; null while loading. */
  decks: Deck[] | null = null;
  i = 0;
  /** Bumps on every new pass over the decks, so the same deck mounts a fresh reviewer. */
  pass = 0;
  today: StudyToday | null = null;
  private passStartCards = 0;
  private lastSync = 0;
  private timer?: ReturnType<typeof setInterval>;

  constructor(public s: Saved, private render: () => void) {}

  get now() {
    return Date.now();
  }
  get deck() {
    return this.decks?.[this.i] ?? null;
  }

  mount() {
    const onVis = () => (document.visibilityState === "visible" ? this.run() : this.stop());
    document.addEventListener("visibilitychange", onVis);
    addEventListener("pagehide", onVis);
    this.timer = setInterval(() => this.tick(), TICK_MS);
    if (document.visibilityState === "visible") this.run();
    void this.newPass(true);
    return () => {
      clearInterval(this.timer);
      document.removeEventListener("visibilitychange", onVis);
      removeEventListener("pagehide", onVis);
      // Off to the editor, or another page: the session waits, paused, and resumes from the Decks home.
      this.stop();
    };
  }

  /** Resumes the clock (page shown). */
  private run() {
    if (this.finished) return;
    this.s = { ...this.s, clock: resume(this.s.clock, this.now) };
    this.render();
  }

  /** Pauses the clock and saves (page hidden or left). */
  private stop() {
    if (this.s.clock.since == null) return;
    this.s = { ...this.s, clock: pause(this.s.clock, this.now) };
    this.save(true);
  }

  private tick() {
    if (this.finished || this.s.clock.since == null) return;
    this.save(this.now - this.lastSync >= SYNC_MS);
    this.render();
  }

  /** Saves locally (time folded in) and, with `sync`, sends the total to the server. */
  private save(sync: boolean) {
    saveSession(snapshot(this.s, this.now));
    if (!sync) return;
    this.lastSync = this.now;
    return syncSession(this.s.id, elapsed(this.s.clock, this.now), this.s.cards).then((t) => {
      if (t) this.today = t;
      return t;
    });
  }

  /** A fresh pass over the session's decks with cards. The first pass of a session (or after +5 min) always plays out; a later
   *  pass that ends with no answer means nothing is left, so the session ends rather than loop. */
  private async newPass(first = false) {
    // The pass that just ended gave no card: the counts promise cards the queue does not have right now.
    const idle = !first && this.s.cards === this.passStartCards;
    const decks = sessionDecks((await loadDecks()) ?? [], this.s.decks).filter(hasCards);
    if (this.finished) return;
    if (!decks.length || idle) return this.finish(timeUp(this.s.clock, this.now) ? "time" : "empty");
    this.passStartCards = this.s.cards;
    this.decks = decks;
    this.i = 0;
    this.pass++;
    this.render();
  }

  /** One card answered: count it, and if time is up, that was the last one. */
  answered() {
    this.s = { ...this.s, cards: this.s.cards + 1 };
    saveSession(snapshot(this.s, this.now));
    if (timeUp(this.s.clock, this.now)) this.finish("time");
    else this.render();
  }

  /** The deck on screen has nothing left: the next deck, or another pass once all are done. */
  deckDone() {
    if (this.finished) return;
    if (timeUp(this.s.clock, this.now)) return this.finish("time");
    if (this.i + 1 < (this.decks?.length ?? 0)) {
      this.i++;
      this.render();
    } else {
      this.decks = null;
      void this.newPass();
    }
  }

  finish(reason: Reason) {
    if (this.finished) return;
    this.finished = reason;
    this.s = { ...this.s, clock: pause(this.s.clock, this.now), ended: true };
    this.render();
    void this.save(true)?.then(() => this.render());
  }

  /** "+5 min more": five more minutes of the same session (its time and cards add up), over a fresh list of its decks. */
  more() {
    this.s = { ...this.s, clock: resume(extend(this.s.clock, this.now), this.now), ended: false };
    this.finished = null;
    this.decks = null;
    saveSession(snapshot(this.s, this.now));
    this.render();
    void this.newPass(true);
  }

  bar(): SessionBar {
    const now = this.now;
    return {
      clock: fmtClock(remaining(this.s.clock, now)),
      timeUp: timeUp(this.s.clock, now),
      progress: progress(this.s.clock, now),
      cards: this.s.cards,
      end: () => this.finish("end"),
      answered: () => this.answered(),
      done: () => this.deckDone(),
    };
  }
}

export function Session({ settings }: { settings: Settings }) {
  const [saved] = useState(() => activeSession());
  if (!saved) return <NoSession />;
  return <Running saved={saved} settings={settings} />;
}

function NoSession() {
  useEffect(() => navigate("/", true), []);
  return null;
}

function Running({ saved, settings }: { saved: Saved; settings: Settings }) {
  const [, setTick] = useState(0);
  const [r] = useState(() => new Run(saved, () => setTick((t) => t + 1)));
  useEffect(() => r.mount(), [r]);

  if (r.finished) return <Done r={r} />;
  const deck = r.deck;
  if (!deck)
    return (
      <div className="review">
        <div className="done">
          <p>Loading cards…</p>
        </div>
      </div>
    );
  return <Reviewer key={`${r.pass}:${deck.id}`} deckId={deck.id} deckName={deck.name} settings={settings} session={r.bar()} />;
}

function Done({ r }: { r: Run }) {
  const minsRef = useRef<HTMLSpanElement>(null);
  const cardsRef = useRef<HTMLDivElement>(null);
  // The clock is paused once finished, so its time needs no "now".
  const ms = r.s.clock.elapsedMs;
  const mins = wholeMinutes(ms);
  const goalMs = r.today?.goalMs ?? DAILY_GOAL_MIN * 60_000;
  // Today's total from the server once the last sync lands (it includes this session); until then, this session.
  const todayMs = Math.max(r.today?.ms ?? 0, ms);
  const met = todayMs >= goalMs;
  const toGo = Math.max(1, Math.ceil((goalMs - todayMs) / 60_000));
  useLayoutEffect(() => {
    const stopMins = countUp(minsRef.current, 0, mins, 600);
    const stopCards = countUp(cardsRef.current, 0, r.s.cards, 700);
    return () => { stopMins(); stopCards(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one entrance per finished session
  }, []);
  return (
    <div className="session-done" data-testid="session-done">
      <main className="page">
        <h1 className="jp">お疲れさま 🎉</h1>
        <p className="sub">
          {mins} min · {r.s.cards} card{r.s.cards === 1 ? "" : "s"} · {met ? <span className="ok">goal met</span> : `${toGo} min to today's goal`}
        </p>
        <div className="today-big">
          <div>
            <div className="v">
              <span ref={minsRef}>{mins}</span>
              <span className="unit"> min</span>
            </div>
            <div className="k2">this session</div>
          </div>
          <div>
            <div ref={cardsRef} className="v">{r.s.cards}</div>
            <div className="k2">cards</div>
          </div>
          <div>
            <div className={`v${met ? " ok" : ""}`}>
              {wholeMinutes(todayMs)}
              <span className="unit"> / {wholeMinutes(goalMs)}</span>
              {met && " ✓"}
            </div>
            <div className="k2">min today</div>
          </div>
        </div>
        {r.finished === "empty" && (
          <p className="hint">Nothing else is due right now: {r.s.decks ? "the session's decks are" : "every deck is"} done for today.</p>
        )}
        {r.finished === "end" && pausedLeft(r.s.clock) > 0 && <p className="hint">Ended early, with {fmtClock(pausedLeft(r.s.clock))} left.</p>}
      </main>
      <div className="wfoot">
        <a className={`btn lg${r.finished === "empty" ? " primary" : ""}`} href="/">
          Back to decks
        </a>
        {r.finished !== "empty" && (
          <button className="btn primary lg" onClick={() => r.more()}>
            +5 min more
          </button>
        )}
      </div>
    </div>
  );
}
