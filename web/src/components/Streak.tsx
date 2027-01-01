// The home page's streak line and heatmap (16 weeks on a phone, 40 on desktop). Loaded in parallel with the decks and kept in memory, so the
// decks never wait for it and a return to the page draws the last copy at once.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { heatScale, weekdayMon, type HeatmapResponse } from "@/lib/stats";
import { api, requestOrder } from "../api";
import { play } from "../motion";
import { dayTip, HeatGrid, HeatLegend } from "./Charts";
import { Skeleton } from "./Skeleton";

const WEEKS = 16;
// Desktop fills the page width (880px less padding) with more weeks at the same cell size, rather than bigger cells.
const WIDE_WEEKS = 40;
const WIDE = "(min-width: 760px)";
let cached: HeatmapResponse | null = null;
let lastStreak: { day: string; count: number } | null = null;
// The load on arrival and the one after answers land overlap: the later request's answer wins, whatever lands last.
const order = requestOrder();

/** Fetches the heatmap; resolves to the newest copy known (an answer older than the cached one is dropped). */
async function loadHeatmap(): Promise<{ heat: HeatmapResponse | null; error: boolean }> {
  const tag = order.next();
  const res = await api<HeatmapResponse>(`/api/stats/heatmap?days=${WIDE_WEEKS * 7}`).catch(() => null);
  if (res?.ok && order.apply(tag)) cached = res.body;
  return { heat: cached, error: !cached && !res?.ok };
}

export function useHeatmap(reload?: Promise<unknown> | null) {
  const [state, setState] = useState<{ heat: HeatmapResponse | null; error: boolean }>({ heat: cached, error: false });
  useEffect(() => {
    let live = true;
    const load = () => loadHeatmap().then((next) => live && setState(next));
    void load();
    void reload?.then(load);
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per visit, like the deck list
  }, []);
  return state;
}

/** 16 weeks on a phone, 40 on a desktop-wide window; follows a resize. */
function useWeeks() {
  const [wide, setWide] = useState(() => matchMedia(WIDE).matches);
  useEffect(() => {
    const mq = matchMedia(WIDE);
    const on = () => setWide(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return wide ? WIDE_WEEKS : WEEKS;
}

const LETTERS = ["M", "T", "W", "T", "F", "S", "S"];

/** 🔥 N days and this week's Monday–Sunday dots, today outlined. */
export function StreakLine({ heat, error = false }: { heat: HeatmapResponse | null; error?: boolean }) {
  const line = useRef<HTMLDivElement>(null);
  const wd = heat ? weekdayMon(heat.todayIso) : -1;
  const count = (off: number) => (heat ? heat.counts[heat.counts.length - 1 + off] ?? 0 : 0);
  const todayCount = count(0);
  useLayoutEffect(() => {
    if (!heat) return;
    const before = lastStreak;
    lastStreak = { day: heat.todayIso, count: todayCount };
    if (before?.day !== heat.todayIso || before.count !== 0 || todayCount <= 0) return;
    void play(line.current?.querySelector(".week .today"), [{ transform: "scale(.3)" }, { transform: "scale(1.35)", offset: .55 }, { transform: "none" }], 420, { easing: "ease-out" });
    void play(line.current?.querySelector(".streak-n"), [{ opacity: 0, transform: "translateY(8px)" }, { opacity: 1, transform: "none" }], 180);
  }, [heat, todayCount]);
  return (
    <div ref={line} className="mini" data-testid="streak">
      <span>{error ? "Couldn't load study history." : <>🔥 <span className="streak-n">{heat ? heat.streak.current : "–"}</span> day{heat?.streak.current === 1 ? "" : "s"}</>}</span>
      <div className="week">
        {LETTERS.map((l, k) => {
          const off = k - wd;
          const on = heat && off <= 0 && count(off) > 0;
          return (
            <span key={k}>
              {l}
              <i className={`${on ? "on" : ""}${off === 0 ? " today" : ""}${off > 0 ? " future" : ""}`} />
            </span>
          );
        })}
      </div>
    </div>
  );
}

export function HomeHeatmap({ heat, error = false }: { heat: HeatmapResponse | null; error?: boolean }) {
  const [sel, setSel] = useState<number | null>(null);
  const weeks = useWeeks();
  if (!heat) return error ? null : <div className="home-heat"><Skeleton variant="tiles" count={1} /></div>;
  const { today, todayIso, from, counts } = heat;
  // Columns are Monday-first weeks; the last column is this week, drawn up to Sunday (days after today faint).
  const start = today - weekdayMon(todayIso) - (weeks - 1) * 7;
  const end = start + weeks * 7 - 1;
  const count = (day: number) => counts[day - from] ?? 0;
  // Scale on the days drawn, so the hidden weeks of a phone's grid don't set its colours.
  const scale = heatScale(counts.slice(Math.max(0, start - from)));
  return (
    <div className="home-heat">
      <div className="heat-head">
        <span>Last {weeks} weeks</span>
        <a href="/stats" className="chev">Stats ›</a>
      </div>
      <HeatGrid start={start} end={end} today={today} todayIso={todayIso} count={count} scale={scale} cell={17} gap={4} selected={sel} onSelect={setSel} className="fit" />
      <div className="heat-foot">
        <span className="tipline">{sel == null ? "Tap a day" : dayTip(sel, count(sel), today, todayIso)}</span>
        <HeatLegend />
      </div>
    </div>
  );
}
