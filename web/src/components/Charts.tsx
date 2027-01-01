// Hand-rolled inline SVG charts for the home heatmap and the stats page (no chart library). Tap a bar or a cell and
// its value shows in the tip line under the chart.
import { Fragment, type ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { CHART_L, CHART_W, labelPlace } from "@/lib/axis";
import { heatLevel, isoOfDay } from "@/lib/stats";

export const COLORS = { learn: "var(--orange)", relearn: "var(--red)", young: "var(--mint)", mature: "var(--mature)", new: "var(--blue)", suspended: "var(--purple)", buried: "var(--buried)" };
export const BUTTON_COLORS = ["var(--red)", "var(--orange)", "var(--mint)", "var(--blue)"];
const HEAT = ["var(--h0)", "var(--h1)", "var(--h2)", "var(--h3)", "var(--h4)"];

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const fmt = (n: number) => Math.round(n).toLocaleString("en-US");
export const pct = (x: number | null, digits = 1) => (x == null ? "–" : `${(x * 100).toFixed(digits)}%`);
const isoDate = (iso: string) => new Date(`${iso}T00:00:00Z`);
/** "Fri 9 Oct" (with the year when it is not this year). */
export function dayLabel(iso: string, todayIso?: string) {
  const d = isoDate(iso);
  const y = todayIso && iso.slice(0, 4) !== todayIso.slice(0, 4) ? ` ${d.getUTCFullYear()}` : "";
  return `${WD[d.getUTCDay()]} ${d.getUTCDate()} ${MON[d.getUTCMonth()]}${y}`;
}
const monthOf = (iso: string) => MON[isoDate(iso).getUTCMonth()];

// ---------------------------------------------------------------- bar chart

type BarsProps = {
  /** One array of stacked values per bar, bottom first. */
  data: number[][];
  /** Colour of each stack segment, or of each bar (`(bar, seg) => colour`). */
  colors: string[] | ((i: number, k: number) => string);
  height?: number;
  xLabel?: (i: number) => string;
  tip: (i: number) => ComponentChildren;
  idle?: ComponentChildren;
};

export function Bars({ data, colors, height = 130, xLabel = () => "", tip, idle = "Tap a bar" }: BarsProps) {
  const [sel, setSel] = useState<number | null>(null);
  const W = CHART_W, L = CHART_L, T = 6, B = 16, ph = height - T - B, n = Math.max(1, data.length);
  const max = Math.max(0, ...data.map((v) => v.reduce((a, b) => a + b, 0))) || 1;
  const p = 10 ** Math.floor(Math.log10(max));
  const nice = Math.ceil(max / p) * p;
  const bw = (W - L) / n, gap = n > 60 ? 0.6 : n > 25 ? 1.5 : 3;
  const color = (i: number, k: number) => (typeof colors === "function" ? colors(i, k) : colors[k]);
  const axis = (v: number) => (v >= 1000 ? `${+(v / 1000).toFixed(1)}k` : `${+v.toFixed(v < 10 && v % 1 ? 1 : 0)}`);
  const at = sel != null && sel < data.length ? sel : null;
  return (
    <>
      <svg className="chart" viewBox={`0 0 ${W} ${height}`} role="img">
        {[0, 0.5, 1].map((f) => {
          const y = T + ph - f * ph;
          return (
            <g key={f}>
              <line className="grid" x1={L} x2={W} y1={y} y2={y} />
              <text x={L - 5} y={y + 3} text-anchor="end">{axis(nice * f)}</text>
            </g>
          );
        })}
        {data.map((v, i) => {
          let y = T + ph;
          const x = L + i * bw + gap / 2, w = Math.max(0.8, bw - gap), label = xLabel(i);
          return (
            <g key={i}>
              {v.map((val, k) => {
                if (!val) return null;
                const hh = (val / nice) * ph;
                y -= hh;
                return (
                  <rect key={k} x={x} y={y} width={w} height={Math.max(hh - (k < v.length - 1 && n < 60 ? 1 : 0), 0.5)} fill={color(i, k)} rx={n < 40 ? 2 : 0}
                    stroke={i === at ? "var(--text)" : undefined} stroke-width={i === at ? 1 : undefined} />
                );
              })}
              {label && (() => {
                const p = labelPlace(i, n, label);
                return <text x={p.x} y={height - 3} text-anchor={p.anchor}>{label}</text>;
              })()}
              <rect className="hit" x={L + i * bw} y={T} width={bw} height={ph + B} onClick={() => setSel(i)} />
            </g>
          );
        })}
      </svg>
      <div className="tip">{at == null ? idle : tip(at)}</div>
    </>
  );
}

// ---------------------------------------------------------------- donut

export function Donut({ parts, label = "cards" }: { parts: [string, number][]; label?: string }) {
  const tot = parts.reduce((a, p) => a + p[1], 0);
  const R = 60, r = 38, pt = (rr: number, a: number) => `${64 + rr * Math.cos(a)} ${64 + rr * Math.sin(a)}`;
  const shown = parts.filter(([, v]) => v > 0);
  let a0 = -Math.PI / 2;
  return (
    <svg viewBox="0 0 128 128" className="donut">
      {shown.length === 1 && <circle cx={64} cy={64} r={(R + r) / 2} fill="none" stroke={shown[0][0]} stroke-width={R - r} />}
      {shown.length > 1 &&
        shown.map(([c, v], i) => {
          const sweep = (v / tot) * Math.PI * 2;
          const gap = Math.min(0.03, sweep / 3);
          const a1 = a0 + sweep - gap, big = a1 - a0 > Math.PI ? 1 : 0;
          const d = `M${pt(R, a0)} A${R} ${R} 0 ${big} 1 ${pt(R, a1)} L${pt(r, a1)} A${r} ${r} 0 ${big} 0 ${pt(r, a0)}Z`;
          a0 = a1 + gap;
          return <path key={i} d={d} fill={c} />;
        })}
      <text x={64} y={62} text-anchor="middle" className="donut-n">{fmt(tot)}</text>
      <text x={64} y={78} text-anchor="middle">{label}</text>
    </svg>
  );
}

// ---------------------------------------------------------------- small pieces

export const Keys = ({ items }: { items: [string, string][] }) => (
  <div className="keys">
    {items.map(([c, l]) => (
      <span key={l}><i style={{ background: c }} />{l}</span>
    ))}
  </div>
);

export const KV = ({ rows }: { rows: [ComponentChildren, ComponentChildren][] }) => (
  <div className="kv">
    {rows.map(([k, v], i) => (
      <Fragment key={i}>
        <span>{k}</span>
        <b>{v}</b>
      </Fragment>
    ))}
  </div>
);

export const HeatLegend = () => (
  <div className="legend">
    Less {HEAT.map((c) => <i key={c} style={{ background: c }} />)} More
  </div>
);

// ---------------------------------------------------------------- heatmap grid

const WEEKDAY_MARKS: [string, number][] = [["M", 0], ["W", 2], ["F", 4]];

type HeatProps = {
  /** First and last day of the grid; `start` should be a Monday so columns are weeks. */
  start: number;
  end: number;
  /** Days before this one are left blank (a calendar year that starts mid-week). */
  from?: number;
  today: number;
  todayIso: string;
  count: (day: number) => number;
  scale: readonly [number, number, number];
  cell?: number;
  gap?: number;
  weekdays?: boolean;
  selected: number | null;
  onSelect: (day: number) => void;
  className?: string;
};

/** GitHub-style grid: one column per week (Monday on top), one cell per day, today outlined. Days after today are
 *  drawn faint. Month names sit over the first week of each month. */
export function HeatGrid({ start, end, from = start, today, todayIso, count, scale, cell = 13, gap = 3, weekdays = false, selected, onSelect, className = "" }: HeatProps) {
  const step = cell + gap, left = weekdays ? 18 : 0, top = 14;
  const cols = Math.ceil((end - start + 1) / 7);
  const w = left + cols * step - gap, h = top + 7 * step - gap;
  const cells = [];
  const months = [];
  let lastMonth = "", lastLabel = -9;
  for (let k = 0; start + k <= end; k++) {
    const day = start + k, col = Math.floor(k / 7), row = k % 7;
    if (row === 0) {
      // A week's label is the month of its first drawn day; skip one that would crowd the previous label.
      const m = monthOf(isoOfDay(Math.max(day, from), today, todayIso));
      if (m !== lastMonth) {
        if (col - lastLabel >= 3 && col < cols - 1) {
          months.push(<text key={`m${col}`} x={left + col * step} y={9}>{m}</text>);
          lastLabel = col;
        }
        lastMonth = m;
      }
    }
    if (day < from) continue;
    const n = day <= today ? count(day) : 0;
    const cls = `c${day === today ? " today" : ""}${day === selected ? " sel" : ""}${day > today ? " future" : ""}`;
    cells.push(
      <rect key={day} className={cls} x={left + col * step} y={top + row * step} width={cell} height={cell} rx={2.5}
        fill={HEAT[heatLevel(n, scale)]} onClick={day <= today ? () => onSelect(day) : undefined} />,
    );
  }
  return (
    <svg className={`hm ${className}`} width={w} height={h} viewBox={`0 0 ${w} ${h}`} data-testid="heatmap">
      {weekdays && WEEKDAY_MARKS.map(([t, r]) => <text key={t} x={0} y={top + r * step + cell - 3}>{t}</text>)}
      {months}
      {cells}
    </svg>
  );
}

/** The tip line for a tapped heatmap day. */
export function dayTip(day: number, n: number, today: number, todayIso: string) {
  const name = day === today ? "Today" : dayLabel(isoOfDay(day, today, todayIso), todayIso);
  return n ? <>{name}: <b>{fmt(n)}</b> review{n === 1 ? "" : "s"}</> : <>{name}: <b>no reviews</b></>;
}
