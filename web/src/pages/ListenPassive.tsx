import { useEffect, useRef, useState } from "preact/hooks";
import type { PassiveToday } from "@/lib/passive";
import { PauseIcon, PlayIcon } from "../components/Icons";
import { Nav } from "../components/Nav";
import { closeRoad, finish, lengthOf, next, openRoad, start, takeOut, useRoad, type RoadStop } from "../listen/passive";
import * as P from "../listen/player";
import type { Settings } from "../types";

// Listen > Passive, "Road ahead": the walk as a road with clock times, before, during and after.

const AHEAD = 5;
const KIND = { book: "Book", podcast: "Podcast", video: "Video" } as const;
const hm = (t: number) => {
  const d = new Date(t);
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const mins = (ms: number) => Math.round(ms / 60_000);
const days = (ms: number) => Math.max(0, Math.round(ms / 86_400_000));
const ago = (t: number) => {
  const n = days(Date.now() - t);
  return n === 0 ? "today" : n === 1 ? "yesterday" : `${n} days ago`;
};

export function ListenPassive({ settings }: { settings: Settings }) {
  const road = useRoad();
  const st = P.useListen();
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => void openRoad(), []);
  // The clock times move on while they get ready.
  useEffect(() => {
    const t = setInterval(() => setClock(Date.now()), 20_000);
    return () => clearInterval(t);
  }, []);
  const { phase, stops } = road;
  useEffect(() => setClock(Date.now()), [phase, road.at, stops.length]);
  return (
    <>
      <Nav on="lpassive" testDb={settings.testDb} phoneTabs={phase !== "walk"} />
      <main className="page ls-road-page">
        <h1 className="vh">Passive</h1>
        {phase === "before" && (
          <>
            {road.error && <p className="error">{road.error}</p>}
            {road.loading && !stops.length && <p className="empty">Loading…</p>}
            {!road.loading && !road.error && !stops.length && <p className="empty">Nothing to hear again yet. Finish a chapter, an episode or a video and it comes back here.</p>}
            {stops.length > 0 && (
              <>
                <div className="ls-road-top">
                  <div>
                    <b>If you leave now</b>
                    <span>Tap × to take a stop out</span>
                  </div>
                  <button className="ls-pp ls-road-go" aria-label="Play" onClick={start}>
                    <PlayIcon />
                  </button>
                </div>
                <RoadList stops={stops.slice(0, AHEAD)} from={clock} canTakeOut />
              </>
            )}
          </>
        )}
        {phase === "walk" && (
          <>
            <RoadList stops={[...stops.filter((s) => s.startedAt), ...stops.slice(road.at + 1).slice(0, AHEAD)]} from={clock} />
            <div className="ls-road-ctl">
              <button className="btn" onClick={finish}>Finish</button>
              <button className="ls-pp ls-road-go" aria-label={st.playing ? "Pause" : "Play"} onClick={P.toggle}>
                {st.playing ? <PauseIcon /> : <PlayIcon />}
              </button>
              <button className="btn" onClick={next}>Next</button>
            </div>
          </>
        )}
        {phase === "after" && <After stops={stops} today={road.today} />}
        {st.toast && <div className="ls-toast">{st.toast}</div>}
      </main>
    </>
  );
}

/** When each stop plays: past ones when they did, the rest one after another from now. */
function timetable(stops: RoadStop[], from: number) {
  let t = from;
  const rows = stops.map((s) => {
    const at = s.startedAt ?? t;
    if (s.state === "now") t += Math.max(0, lengthOf(s) - P.currentMs());
    else if (s.state === "ahead") t += lengthOf(s);
    return { s, at };
  });
  return { rows, end: t };
}

function RoadList({ stops, from, canTakeOut }: { stops: RoadStop[]; from: number; canTakeOut?: boolean }) {
  const ref = useRef<HTMLOListElement>(null);
  const key = stops.find((s) => s.state === "now")?.key;
  useEffect(() => ref.current?.querySelector(".now")?.scrollIntoView({ block: "center" }), [key]);
  const { rows, end } = timetable(stops, from);
  return (
    <ol className="ls-road" ref={ref}>
      {rows.map(({ s, at }) => (
        <li key={s.key} className={`ls-leg ${s.state}`}>
          <time>{hm(at)}</time>
          <div className="m">
            <b>{s.title}</b>
            <span>{s.partTitle}</span>
            <span>{s.state === "skipped" ? skipped(s) : `${Math.max(1, mins(lengthOf(s)))} min · ${KIND[s.kind]} · ${ago(s.lastHeardAt)}`}</span>
            {s.state === "now" && <Progress length={lengthOf(s)} />}
          </div>
          {canTakeOut && stops.length > 1 && (
            <button className="ls-leg-x" aria-label={`Take ${s.title} out`} onClick={() => void takeOut(s.key)}>
              ×
            </button>
          )}
        </li>
      ))}
      <li className="ls-leg on">
        <time>{hm(end)}</time>
        <div className="m">
          <span>and on, until you stop</span>
        </div>
      </li>
    </ol>
  );
}

function Progress({ length }: { length: number }) {
  const bar = useRef<HTMLElement>(null);
  useEffect(() => P.onTime((ms) => void (bar.current && (bar.current.style.width = `${Math.min(100, (ms / length) * 100)}%`))), [length]);
  return (
    <div className="ls-bar thin">
      <i ref={bar} />
    </div>
  );
}

const skipped = (s: RoadStop) => {
  const n = days(s.dueAt - Date.now());
  return `Skipped · comes back ${n > 1 ? `in ${n} days` : "tomorrow"}`;
};
function outcome(s: RoadStop, today: PassiveToday | null) {
  if (s.state === "skipped") return skipped(s);
  const p = today?.parts.find((x) => x.id === s.id);
  if (!p) return "";
  const heard = `${mins(p.heardMs)} min`;
  if (p.repeats <= s.repeats) return `${heard} · not whole, stays next in line`;
  if (p.dueAt === null) return `${heard} · third repeat, done for good`;
  const n = days(p.dueAt - p.lastHeardAt);
  return `${heard} · comes back in ${n} ${n === 1 ? "day" : "days"}`;
}

function After({ stops, today }: { stops: RoadStop[]; today: PassiveToday | null }) {
  const [endedAt] = useState(() => Date.now());
  const first = stops[0]?.startedAt ?? endedAt;
  return (
    <>
      <h2 className="ls-road-h">{`${hm(first)} to ${hm(endedAt)} · ${mins(endedAt - first)} min`}</h2>
      <ol className="ls-road">
        {stops.map((s) => (
          <li key={s.key} className={`ls-leg after ${s.state}`}>
            <time>{hm(s.startedAt!)}</time>
            <div className="m">
              <b>{s.title}</b>
              <span>{s.partTitle}</span>
              <span>{outcome(s, today)}</span>
            </div>
          </li>
        ))}
      </ol>
      {today ? <Day today={today} /> : <p className="hint">Your minutes show here once Tango has them.</p>}
      <button className="btn primary ls-road-done" onClick={closeRoad}>Done</button>
    </>
  );
}

const HOUR = 3_600_000;
/** The day as one strip, 6:00 to 24:00, wider when something was earlier or later. */
function Day({ today }: { today: PassiveToday }) {
  const from = Math.min(today.dayStart + 2 * HOUR, ...today.strip.map((b) => b.from));
  const to = Math.max(today.dayStart + 20 * HOUR, ...today.strip.map((b) => b.to));
  const x = (t: number) => ((t - from) / (to - from)) * 100;
  const p = mins(today.passiveMs);
  const a = mins(today.activeMs);
  const end = hm(to);
  return (
    <>
      <div className="ls-day" role="img" aria-label={`Today: ${p} minutes passive, ${a} active`}>
        {today.strip.map((b) => (
          <i key={b.from} className={b.passive ? "passive" : ""} style={{ left: `${x(b.from)}%`, width: `${Math.max(0.6, x(b.to) - x(b.from))}%` }} />
        ))}
      </div>
      <div className="ls-day-k">
        <span>{hm(from)}</span>
        <span>
          <b className="p">{p} passive</b> · <b className="a">{a} active</b> · {p + a} total
        </span>
        <span>{end === "0:00" ? "24:00" : end}</span>
      </div>
    </>
  );
}
