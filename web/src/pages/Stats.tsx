// The stats page: Anki's graphs in Anki's order (ts/routes/graphs), minus Card ease (tango is FSRS only). One request
// per deck + period returns every graph; the last answer for each is kept so switching back is instant.
import { TZ_NAME } from "@/lib/time";
import { DEFAULT_STATS_PERIOD, STATS_PERIODS } from "@/lib/contract";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import {
  DAY_BUCKET_LABELS,
  DAY_BUCKET_RANGES,
  RETENTION_PERIODS,
  dayOfIso,
  daysPerBar,
  heatScale,
  isoOfDay,
  pctOf,
  reviewBars,
  reviewSummary,
  weekdayMon,
  type Bar,
  type StatsResponse,
} from "@/lib/stats";
import { dateTicks, futureTicks, tickLabeler } from "@/lib/axis";
import { api, requestOrder } from "../api";
import { BUTTON_COLORS, COLORS, Bars, Donut, HeatGrid, HeatLegend, KV, Keys, dayLabel, dayTip, fmt, pct } from "../components/Charts";
import { SideRow } from "../components/ChipRow";
import { BackIcon, ForwardIcon } from "../components/Icons";
import { Nav } from "../components/Nav";
import { Skeleton } from "../components/Skeleton";
import { answersLanded } from "../answers";
import { cachedDecks } from "../decks";
import { useSegmentMotion } from "../motion";
import type { Settings } from "../types";

const SECS = [
  ["today", "Today", "What you did since the day rolled over at 04:00."],
  ["future", "Future due", "Cards due each day from now."],
  ["calendar", "Calendar", "Every study day of the year, the same grid as the home page."],
  ["reviews", "Reviews", "Cards answered per day, split by card state."],
  ["counts", "Card counts", "Every card in the deck by state."],
  ["intervals", "Review intervals", "Days until each review card is next due."],
  ["stability", "Card stability", "FSRS stability: days until recall falls to 90%."],
  ["difficulty", "Card difficulty", "FSRS difficulty, from easy to hard."],
  ["retrievability", "Card retrievability", "The chance you recall each card today."],
  ["retention", "True retention", "Share of reviews passed (not Again), by period."],
  ["hours", "Hourly breakdown", "When in the day you study."],
  ["buttons", "Answer buttons", "How often you press each button."],
  ["added", "Added", "New cards added per day."],
] as const;
type SecId = (typeof SECS)[number][0];

const PERIOD_LABELS: Record<(typeof STATS_PERIODS)[number], string> = { 30: "1 month", 91: "3 months", 365: "1 year", 0: "All" };
const PERIODS = STATS_PERIODS.map((p) => [p, PERIOD_LABELS[p]] as const);

const store = {
  get: (k: string) => {
    try {
      return localStorage.getItem(`tango.stats.${k}`);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string) => {
    try {
      localStorage.setItem(`tango.stats.${k}`, v);
    } catch {
      /* private mode */
    }
  },
};

const cache = new Map<string, StatsResponse>();
const keyOf = (deck: string | null, days: number) => `${deck ?? ""}|${days}`;
// Loads of one deck + period can overlap (arrival, then once answers land): the later request wins.
const order = requestOrder();

export function Stats({ settings }: { settings: Settings }) {
  const segmentClick = useSegmentMotion();
  const [deck, setDeck] = useState<string | null>(() => store.get("deck") || null);
  const [days, setDays] = useState<number>(() => {
    const v = Number(store.get("days") ?? DEFAULT_STATS_PERIOD);
    return PERIODS.some(([p]) => p === v) ? v : DEFAULT_STATS_PERIOD;
  });
  const [data, setData] = useState<StatsResponse | null>(() => cache.get(keyOf(deck, days)) ?? null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Answers still on their way from the reviewer: load again once the server has them (like the deck list).
  const [landed] = useState(() => answersLanded());
  const landedDone = useRef(false);

  useEffect(() => {
    let live = true;
    let latest = 0;
    const key = keyOf(deck, days);
    if (cache.has(key)) setData(cache.get(key)!);
    const q = new URLSearchParams({ days: String(days) });
    if (deck) q.set("deck", deck);
    const load = () => {
      const tag = (latest = order.next());
      setLoading(true);
      void api<StatsResponse>(`/api/stats?${q}`)
        .catch(() => null)
        .then((res) => {
          // An answer older than one already applied for this deck + period is dropped, from the cache too.
          const fresh = res?.ok && order.apply(tag, key) ? res.body : null;
          if (fresh) cache.set(key, fresh);
          if (!live) return;
          if (fresh) {
            setData(fresh);
            setError(null);
          }
          if (tag !== latest) return; // a later load of this view is still on its way
          setLoading(false);
          if (res?.ok) return;
          if (res?.status === 404 && deck) {
            // A deck that no longer exists: back to all decks.
            store.set("deck", "");
            setDeck(null);
          } else setError(res?.body.error ?? "Could not load stats");
        });
    };
    load();
    if (landed && !landedDone.current) {
      void landed.then(() => {
        landedDone.current = true;
        if (live) load();
      });
    }
    return () => {
      live = false;
    };
  }, [deck, days, landed]);

  const decks = data?.decks ?? cachedDecks() ?? [];
  const pickDeck = (id: string | null) => {
    store.set("deck", id ?? "");
    setDeck(id);
  };
  const pickDays = (n: number) => {
    store.set("days", String(n));
    setDays(n);
  };
  const jump = (id: SecId) => document.getElementById(`s-${id}`)?.scrollIntoView({ behavior: "smooth", block: "start" });

  return (
    <>
      <Nav on="stats" testDb={settings.testDb} />
      <div className="ctl" onClickCapture={segmentClick}>
        <div className="ctl-in">
          <SideRow className="wchips" role="group" aria-label="Deck" chosen={deck}>
            <button className={`wchip${deck == null ? " on" : ""}`} aria-pressed={deck == null} onClick={() => pickDeck(null)}>All decks</button>
            {decks.map((d) => (
              <button key={d.id} className={`wchip${deck === d.id ? " on" : ""}`} aria-pressed={deck === d.id} onClick={() => pickDeck(d.id)}>{d.name}</button>
            ))}
          </SideRow>
          <div className="seg" role="group" aria-label="Period">
            {PERIODS.map(([p, label]) => (
              <button key={p} className={days === p ? "on" : ""} onClick={() => pickDays(p)}>{label}</button>
            ))}
          </div>
          <SideRow className="jump">
            {SECS.map(([id, title]) => (
              <a key={id} href={`#s-${id}`} onClick={(e) => (e.preventDefault(), jump(id))}>{title}</a>
            ))}
          </SideRow>
        </div>
      </div>
      <main className={`page stats-page${loading && data ? " loading" : ""}`} data-testid="stats">
        {error && <p className="error">{error}</p>}
        {!data && !error && <Skeleton variant="tiles" />}
        {data && <Graphs key={keyOf(data.deck, data.period)} s={data} />}
      </main>
    </>
  );
}

function Sec({ id, children }: { id: SecId; children: ComponentChildren }) {
  const [, title, sub] = SECS.find((x) => x[0] === id)!;
  return (
    <section className={`sec sec-${id}`} id={`s-${id}`}>
      <h2>{title}</h2>
      <p className="sub">{sub}</p>
      {children}
    </section>
  );
}

const Empty = ({ children }: { children: ComponentChildren }) => <p className="empty">{children}</p>;

function Graphs({ s }: { s: StatsResponse }) {
  return (
    <div className="stats-grid">
      <Today s={s} />
      <FutureDue s={s} />
      <Calendar s={s} />
      <Reviews s={s} />
      <CardCounts s={s} />
      <Intervals s={s} />
      <Stability s={s} />
      <Difficulty s={s} />
      <Retrievability s={s} />
      <Retention s={s} />
      <Hours s={s} />
      <Buttons s={s} />
      <Added s={s} />
    </div>
  );
}

// ---------------------------------------------------------------- helpers

const iso = (s: StatsResponse, day: number) => isoOfDay(day, s.today, s.todayIso);
const label = (s: StatsResponse, day: number) => (day === s.today ? "Today" : dayLabel(iso(s, day), s.todayIso));
const rangeLabel = (s: StatsResponse, from: number, to: number) => (from === to ? label(s, from) : `${dayLabel(iso(s, from), s.todayIso)} – ${label(s, to)}`);

/** "12 min", "3.4 h". */
const duration = (ms: number) => (ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(ms < 36_000_000 ? 1 : 0)} h`);
/** "4.2 days", "2.1 months", "3.4 years". */
const spanOfDays = (d: number | null) =>
  d == null ? "–" : d < 31 ? `${+d.toFixed(d < 10 ? 1 : 0)} day${d === 1 ? "" : "s"}` : d < 365 ? `${(d / 30.44).toFixed(1)} months` : `${(d / 365.25).toFixed(1)} years`;

/** The period's first day: its start, or the first review for "All". */
const periodFrom = (s: StatsResponse) => (s.period > 0 ? s.today - s.period + 1 : Math.min(s.firstDay ?? s.today, s.today));

/** Labels under day bars (see dateTicks): thinned so they never collide on a phone. */
const barLabeler = (s: StatsResponse, bars: { to: number }[], per: number) => tickLabeler(dateTicks(bars.map((b) => iso(s, b.to)), per));

// ---------------------------------------------------------------- sections

function Today({ s }: { s: StatsResponse }) {
  const t = s.todayStats;
  return (
    <Sec id="today">
      {t.count === 0 ? (
        <Empty>No cards studied today.</Empty>
      ) : (
        <>
          <div className="today-big">
            <div><div className="v">{fmt(t.count)}</div><div className="k2">card{t.count === 1 ? "" : "s"}</div></div>
            <div>
              <div className="v">{Math.round(t.ms / 60_000)}<span className="unit"> min</span></div>
              <div className="k2">{(t.ms / 1000 / t.count).toFixed(1)} s / card</div>
            </div>
            <div><div className="v ok">{pct(t.correct / t.count)}</div><div className="k2">passed</div></div>
          </div>
          <KV
            rows={[
              ["Again", `${fmt(t.count - t.correct)} (${pct((t.count - t.correct) / t.count)})`],
              ["Learn · Review · Relearn", `${t.learn} · ${t.review} · ${t.relearn}`],
              ["Mature cards correct", t.matureCount ? `${t.matureCorrect} / ${t.matureCount} (${pct(t.matureCorrect / t.matureCount)})` : "–"],
            ]}
          />
        </>
      )}
    </Sec>
  );
}

function FutureDue({ s }: { s: StatsResponse }) {
  const { overdue, days, dailyLoad } = s.futureDue;
  const per = days.length <= 93 ? 1 : days.length <= 400 ? 7 : 30;
  const bins: { from: number; to: number; n: number }[] = [];
  for (let off = 0; off < days.length; off += per) {
    const to = Math.min(days.length - 1, off + per - 1);
    bins.push({ from: off, to, n: days.slice(off, to + 1).reduce((a, b) => a + b, 0) });
  }
  const upcoming = days.reduce((a, b) => a + b, 0);
  return (
    <Sec id="future">
      {overdue + upcoming === 0 ? (
        <Empty>No cards due.</Empty>
      ) : (
        <>
          <Bars
            data={[[overdue], ...bins.map((b) => [b.n])]}
            colors={(i) => (i === 0 ? COLORS.relearn : COLORS.new)}
            xLabel={tickLabeler(futureTicks(bins.length, per))}
            tip={(i) => {
              if (i === 0) return <><b>{fmt(overdue)}</b> cards overdue</>;
              const b = bins[i - 1];
              return <>{rangeLabel(s, s.today + b.from, s.today + b.to)}: <b>{fmt(b.n)}</b> due</>;
            }}
          />
          <KV
            rows={[
              ["Total", fmt(overdue + upcoming)],
              ["Average", `${fmt(upcoming / days.length)} / day`],
              ["Due tomorrow", fmt(days[1] ?? 0)],
              ["Daily load", fmt(dailyLoad)],
            ]}
          />
        </>
      )}
    </Sec>
  );
}

function Calendar({ s }: { s: StatsResponse }) {
  const thisYear = Number(s.todayIso.slice(0, 4));
  const firstYear = s.firstDay == null ? thisYear : Number(iso(s, s.firstDay).slice(0, 4));
  const [year, setYear] = useState(thisYear);
  const [sel, setSel] = useState<number | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const counts = new Map(s.daily.map((r) => [r.day, r.learn + r.relearn + r.young + r.mature]));
  const jan1 = dayOfIso(`${year}-01-01`, s.today, s.todayIso);
  const dec31 = dayOfIso(`${year}-12-31`, s.today, s.todayIso);
  const start = jan1 - weekdayMon(`${year}-01-01`);
  const inYear: number[] = [];
  for (let d = jan1; d <= Math.min(dec31, s.today); d++) inYear.push(counts.get(d) ?? 0);
  const studied = inYear.filter((n) => n > 0).length;
  // Open at today: on a phone the year is wider than the screen.
  useLayoutEffect(() => {
    scroller.current?.scrollTo({ left: year === thisYear ? scroller.current.scrollWidth : 0 });
  }, [year, thisYear]);
  return (
    <Sec id="calendar">
      <div className="yrnav">
        <button className="btn sm icon" aria-label="Previous year" disabled={year <= firstYear} onClick={() => (setYear(year - 1), setSel(null))}>
          <BackIcon />
        </button>
        {year}
        <button className="btn sm icon" aria-label="Next year" disabled={year >= thisYear} onClick={() => (setYear(year + 1), setSel(null))}>
          <ForwardIcon />
        </button>
      </div>
      <div className="cal-scroll" ref={scroller}>
        <HeatGrid start={start} from={jan1} end={dec31} today={s.today} todayIso={s.todayIso} count={(d) => counts.get(d) ?? 0}
          scale={heatScale(inYear)} cell={11} gap={2.5} weekdays selected={sel} onSelect={setSel} />
      </div>
      <div className="cal-foot">
        <span className="tip">{sel == null ? "Tap a day" : dayTip(sel, counts.get(sel) ?? 0, s.today, s.todayIso)}</span>
        <HeatLegend />
      </div>
      <KV
        rows={[
          [`Days studied in ${year}`, `${studied} of ${inYear.length} (${pct(pctOf(studied, inYear.length), 0)})`],
          ["Current streak", `${s.streak.current} day${s.streak.current === 1 ? "" : "s"}`],
          ["Longest streak", `${s.streak.longest} day${s.streak.longest === 1 ? "" : "s"}`],
        ]}
      />
    </Sec>
  );
}

function Reviews({ s }: { s: StatsResponse }) {
  const from = periodFrom(s);
  const per = daysPerBar(s.today - from + 1);
  const bars = reviewBars(s.daily, from, s.today, per);
  const sum = reviewSummary(s.daily, from, s.today);
  const parts = (b: Bar) => [b.learn, b.relearn, b.young, b.mature];
  return (
    <Sec id="reviews">
      {sum.total === 0 ? (
        <Empty>No reviews in this period.</Empty>
      ) : (
        <>
          <Keys items={[[COLORS.learn, "Learning"], [COLORS.relearn, "Relearning"], [COLORS.young, "Young"], [COLORS.mature, "Mature"]]} />
          <Bars
            data={bars.map(parts)}
            colors={[COLORS.learn, COLORS.relearn, COLORS.young, COLORS.mature]}
            xLabel={barLabeler(s, bars, per)}
            tip={(i) => {
              const b = bars[i];
              const n = parts(b).reduce((a, x) => a + x, 0);
              return (
                <>
                  {rangeLabel(s, b.from, b.to)}: <b>{fmt(n)}</b>
                  {n ? ` · learn ${b.learn} · relearn ${b.relearn} · young ${b.young} · mature ${b.mature} · ${duration(b.ms)}` : ""}
                </>
              );
            }}
          />
          <KV
            rows={[
              ["Days studied", `${sum.studied} of ${sum.days} (${pct(pctOf(sum.studied, sum.days), 0)})`],
              ["Total", `${fmt(sum.total)} reviews · ${duration(sum.ms)}`],
              ["Average for days studied", `${fmt(sum.perStudiedDay)} / day`],
              ["Average over period", `${fmt(sum.perDay)} / day`],
            ]}
          />
        </>
      )}
    </Sec>
  );
}

function CardCounts({ s }: { s: StatsResponse }) {
  const c = s.counts;
  const parts: [string, number, string][] = [
    [COLORS.new, c.new, "New"],
    [COLORS.learn, c.learning, "Learning"],
    [COLORS.relearn, c.relearning, "Relearning"],
    [COLORS.young, c.young, "Young"],
    [COLORS.mature, c.mature, "Mature"],
    [COLORS.suspended, c.suspended, "Suspended"],
    [COLORS.buried, c.buried, "Buried"],
  ];
  return (
    <Sec id="counts">
      <div className="donut-row">
        <Donut parts={parts.map(([col, n]) => [col, n])} />
        <KV rows={parts.map(([col, n, l]) => [<><i className="sw" style={{ background: col }} />{l}</>, fmt(n)])} />
      </div>
    </Sec>
  );
}

function Hist({ id, buckets, labels, color, tip, rows, empty }: {
  id: SecId;
  buckets: number[];
  labels: (i: number) => string;
  color: string;
  tip: (i: number) => string;
  rows: [ComponentChildren, ComponentChildren][];
  empty: string;
}) {
  const total = buckets.reduce((a, b) => a + b, 0);
  return (
    <Sec id={id}>
      {total === 0 ? (
        <Empty>{empty}</Empty>
      ) : (
        <>
          <Bars data={buckets.map((n) => [n])} colors={[color]} height={110} xLabel={labels}
            tip={(i) => <>{tip(i)}: <b>{fmt(buckets[i])}</b> card{buckets[i] === 1 ? "" : "s"} ({pct(buckets[i] / total, 0)})</>} />
          <KV rows={rows} />
        </>
      )}
    </Sec>
  );
}

const tenths = (i: number) => `${i * 10}–${i * 10 + 10}%`;

const Intervals = ({ s }: { s: StatsResponse }) => (
  <Hist id="intervals" buckets={s.intervals.buckets} labels={(i) => DAY_BUCKET_LABELS[i]} color={COLORS.young} tip={(i) => DAY_BUCKET_RANGES[i]}
    rows={[["Average interval", spanOfDays(s.intervals.avg)], ["Longest", spanOfDays(s.intervals.max)]]} empty="No review cards." />
);

const Stability = ({ s }: { s: StatsResponse }) => (
  <Hist id="stability" buckets={s.stability.buckets} labels={(i) => DAY_BUCKET_LABELS[i]} color={COLORS.mature} tip={(i) => DAY_BUCKET_RANGES[i]}
    rows={[["Average stability", spanOfDays(s.stability.avg)]]} empty="No cards with a memory state." />
);

const Difficulty = ({ s }: { s: StatsResponse }) => (
  <Hist id="difficulty" buckets={s.difficulty.buckets} labels={(i) => (i % 3 === 0 ? `${i * 10}%` : "")} color={COLORS.relearn} tip={tenths}
    rows={[["Average difficulty", pct(s.difficulty.avg, 0)]]} empty="No cards with a memory state." />
);

const Retrievability = ({ s }: { s: StatsResponse }) => (
  <Hist id="retrievability" buckets={s.retrievability.buckets} labels={(i) => (i % 3 === 0 || i === 9 ? `${i * 10}%` : "")} color={COLORS.new} tip={tenths}
    rows={[["Average retrievability", pct(s.retrievability.avg)], ["Estimated total knowledge", `${fmt(s.retrievability.known)} cards`]]}
    empty="No cards with a memory state." />
);

function Retention({ s }: { s: StatsResponse }) {
  const cell = (p: number, f: number) => (p + f ? `${((p / (p + f)) * 100).toFixed(1)}%` : "–");
  const count = (p: number, f: number) => `${fmt(p)} passed, ${fmt(f)} failed`;
  return (
    <Sec id="retention">
      <table className="tr">
        <thead>
          <tr><th /><th>Young</th><th>Mature</th><th>Total</th></tr>
        </thead>
        <tbody>
          {RETENTION_PERIODS.map(([k, name]) => {
            const r = s.retention[k];
            const p = r.youngPassed + r.maturePassed, f = r.youngFailed + r.matureFailed;
            return (
              <tr key={k}>
                <td>{name}</td>
                <td title={count(r.youngPassed, r.youngFailed)}>{cell(r.youngPassed, r.youngFailed)}</td>
                <td title={count(r.maturePassed, r.matureFailed)}>{cell(r.maturePassed, r.matureFailed)}</td>
                <td title={count(p, f)}><b>{cell(p, f)}</b></td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {s.desiredRetentionVaries ? (
        <p className="sub note">
          Your FSRS desired retention varies by deck
          {s.desiredRetention != null && <>: {pct(s.desiredRetention, 0)} on average, weighted by cards studied</>}.
        </p>
      ) : (
        s.desiredRetention != null && <p className="sub note">Your FSRS desired retention is {pct(s.desiredRetention, 0)}.</p>
      )}
    </Sec>
  );
}

function Hours({ s }: { s: StatsResponse }) {
  const { total, correct } = s.hours;
  return (
    <Sec id="hours">
      {total.every((n) => n === 0) ? (
        <Empty>No reviews in this period.</Empty>
      ) : (
        <>
          <Bars data={total.map((n) => [n])} colors={[COLORS.young]} height={110} xLabel={(h) => (h % 6 === 0 ? `${h}:00` : "")}
            tip={(h) => <>{h}:00–{h + 1}:00: <b>{fmt(total[h])}</b> reviews{total[h] ? <> · <b>{pct(correct[h] / total[h])}</b> correct</> : ""}</>} />
          <p className="sub note">Tap an hour for its % correct. Hours are {TZ_NAME}.</p>
        </>
      )}
    </Sec>
  );
}

function Buttons({ s }: { s: StatsResponse }) {
  const groups = [["Learning", s.buttons.learning], ["Young", s.buttons.young], ["Mature", s.buttons.mature]] as const;
  const names = ["Again", "Hard", "Good", "Easy"];
  const flat = groups.flatMap(([, v]) => v);
  return (
    <Sec id="buttons">
      {flat.every((n) => n === 0) ? (
        <Empty>No reviews in this period.</Empty>
      ) : (
        <>
          <Keys items={names.map((n, i) => [BUTTON_COLORS[i], n])} />
          <Bars data={flat.map((n) => [n])} colors={(i) => BUTTON_COLORS[i % 4]} height={120} xLabel={(i) => (i % 4 === 1 ? groups[Math.floor(i / 4)][0] : "")}
            tip={(i) => {
              const [g, v] = groups[Math.floor(i / 4)];
              const t = v.reduce((a, b) => a + b, 0);
              return <>{g} · {names[i % 4]}: <b>{fmt(v[i % 4])}</b> ({pct(pctOf(v[i % 4], t))})</>;
            }} />
          <KV
            rows={groups.map(([g, v]) => {
              const t = v.reduce((a, b) => a + b, 0);
              return [`${g} correct`, t ? `${pct((t - v[0]) / t)} of ${fmt(t)}` : "–"];
            })}
          />
        </>
      )}
    </Sec>
  );
}

function Added({ s }: { s: StatsResponse }) {
  const from = s.period > 0 ? periodFrom(s) : Math.min(s.added[0]?.day ?? s.today, s.today);
  const per = daysPerBar(s.today - from + 1);
  // reviewBars sums any per-day series; "learn" carries the added count.
  const bars = reviewBars(s.added.map((a) => ({ day: a.day, learn: a.n, relearn: 0, young: 0, mature: 0, ms: 0 })), from, s.today, per);
  const total = bars.reduce((a, b) => a + b.learn, 0);
  const span = s.today - from + 1;
  return (
    <Sec id="added">
      {total === 0 ? (
        <Empty>No cards added in this period.</Empty>
      ) : (
        <>
          <Bars data={bars.map((b) => [b.learn])} colors={[COLORS.new]} height={100} xLabel={barLabeler(s, bars, per)}
            tip={(i) => <>{rangeLabel(s, bars[i].from, bars[i].to)}: <b>{fmt(bars[i].learn)}</b> cards added</>} />
          <KV rows={[["Total", `${fmt(total)} cards`], ["Average", `${(total / span).toFixed(1)} / day`]]} />
        </>
      )}
    </Sec>
  );
}
