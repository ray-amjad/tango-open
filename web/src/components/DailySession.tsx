// The Decks home's "Daily session" card: today's minutes toward the goal, which decks to run through (a chip per
// deck, all in at first), what is waiting in them, a 10 / 20 / 30 min choice (both choices remembered on this device)
// and the button that starts a timed session (pages/Session.tsx).
import { SESSION_LENGTHS, DAILY_GOAL_MIN } from "@/lib/contract";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { activeSession, excludedDecks, sessionLength, setExcludedDecks, setSessionLength, startSession, useStudyToday } from "../dailySession";
import { navigate } from "../router";
import { fmtClock, goalLine, pausedLeft } from "../sessionClock";
import { pickedDecks, toggleExcluded, waiting } from "../sessionDecks";
import { countUp, play, useSegmentMotion } from "../motion";
import { PlayIcon } from "./Icons";
import type { Deck } from "../types";

let lastDaily: { ms: number; due: number; fresh: number; share: number; met: boolean } | null = null;

export function DailySession({ decks }: { decks: Deck[] | null }) {
  const today = useStudyToday();
  const [min, setMin] = useState(sessionLength);
  const [excluded, setExcluded] = useState(excludedDecks);
  const [active] = useState(() => activeSession());
  const goal = goalLine(today?.ms ?? 0, today?.goalMs ?? DAILY_GOAL_MIN * 60_000);
  const picked = decks ? pickedDecks(decks, excluded) : [];
  const { due, fresh } = waiting(picked);
  const none = !!decks && decks.length > 0 && picked.length === 0;
  const empty = !!decks && due + fresh === 0;
  const barRef = useRef<HTMLElement>(null);
  const todayRef = useRef<HTMLElement>(null);
  const dueRef = useRef<HTMLElement>(null);
  const freshRef = useRef<HTMLElement>(null);
  const segmentClick = useSegmentMotion();
  useLayoutEffect(() => {
    if (!today || !decks) return;
    const now = { ms: today.ms, due, fresh, share: goal.share, met: goal.met };
    const old = lastDaily;
    lastDaily = now;
    const stops: (() => void)[] = [];
    if (old) {
      if (old.share !== now.share) void play(barRef.current, [{ transform: `scaleX(${old.share / (now.share || 1)})` }, { transform: "none" }], 600);
      if (old.ms !== now.ms) stops.push(countUp(todayRef.current, Math.floor(old.ms / 60_000), Math.floor(now.ms / 60_000), 500, (n) => `${n} / ${Math.floor((today.goalMs ?? DAILY_GOAL_MIN * 60_000) / 60_000)} min today`));
      if (old.due !== due) stops.push(countUp(dueRef.current, old.due, due, 500));
      if (old.fresh !== fresh) stops.push(countUp(freshRef.current, old.fresh, fresh, 500));
    }
    // Only on reaching it: opening the page later the same day stays still.
    if (goal.met && old && !old.met) {
      void play(todayRef.current, [{ transform: "scale(1)" }, { transform: "scale(1.09)", offset: .4 }, { transform: "none" }], 320);
      const shine = document.createElement("i");
      shine.className = "daily-shine";
      const track = barRef.current?.parentElement;
      track?.appendChild(shine);
      void play(shine, [{ transform: "translateX(-80px)" }, { transform: "translateX(400px)" }], 650, { easing: "ease-in-out", fill: "forwards" }).then(() => shine.remove());
    }
    return () => stops.forEach((stop) => stop());
  }, [today, decks, due, fresh, goal.share, goal.met]);
  const pick = (m: number) => {
    setMin(m);
    setSessionLength(m);
  };
  const toggle = (id: string) => {
    if (!decks) return;
    const next = toggleExcluded(excluded, id, decks);
    setExcluded(next);
    setExcludedDecks(next);
  };
  const start = () => {
    // A paused session needs no deck list; a new one does.
    if (!active && !decks) return;
    if (!active) startSession(min, picked.map((d) => d.id));
    navigate("/session");
  };
  return (
    <section className="daily" data-testid="daily-session">
      <div className="daily-head">
        <h2>Daily session</h2>
        <span ref={todayRef} className={`daily-today${goal.met ? " met" : ""}`} data-testid="daily-today">
          {today ? goal.text : `– / ${DAILY_GOAL_MIN} min today`}
          {goal.met && " ✓"}
        </span>
      </div>
      <div className="daily-bar" aria-hidden="true">
        <i ref={barRef} style={{ width: `${goal.share * 100}%` }} />
      </div>
      <p className="daily-waiting" data-testid="daily-waiting">
        {decks ? (
          <>
            <span ref={freshRef} className="c-new">{fresh}</span> new · <span ref={dueRef} className="c-due">{due}</span> due
          </>
        ) : (
          "…"
        )}
      </p>
      {active ? (
        <button className="btn primary lg block" onClick={start}>
          <PlayIcon />Resume session · {pausedLeft(active.clock) ? `${fmtClock(pausedLeft(active.clock))} left` : "last card"}
        </button>
      ) : (
        <>
          {!!decks?.length && (
            <div className="daily-decks" role="group" aria-label="Decks in the session">
              {decks.map((d) => {
                const on = !excluded.includes(d.id);
                const w = waiting([d]);
                return (
                  <button key={d.id} type="button" className={`daily-deck${on ? " on" : ""}`} aria-pressed={on} onClick={() => toggle(d.id)} data-testid="daily-deck">
                    <span className="name">{d.name}</span>
                    <span className="n">
                      <span className={`c-new${w.fresh ? "" : " c-zero"}`}>{w.fresh}</span> <span className={`c-due${w.due ? "" : " c-zero"}`}>{w.due}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          <div className="seg even" role="radiogroup" aria-label="Session length" onClickCapture={segmentClick}>
            {SESSION_LENGTHS.map((m) => (
              <button key={m} role="radio" aria-checked={m === min} className={m === min ? "on" : ""} onClick={() => pick(m)}>
                {m} min
              </button>
            ))}
          </div>
          <button className="btn primary lg block" onClick={start} disabled={!decks || none || empty}>
            {!decks ? "Loading decks…" : none ? "Pick a deck to start" : empty ? "Nothing due right now" : <><PlayIcon />Start {min}-min session</>}
          </button>
        </>
      )}
    </section>
  );
}
