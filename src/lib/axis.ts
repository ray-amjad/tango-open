// X-axis tick labels for the stats bar charts. Pure, so the web charts and the unit tests share it.
// The chart geometry mirrors `Bars` in web/src/components/Charts.tsx: a 330-unit viewBox whose bars start at x = 30,
// with 9px labels. A label is kept only when its box clears its neighbours, so a narrow phone never shows "+14d+21d".

/** The bar chart's viewBox width and the left edge of its plot (the y axis labels sit left of it). */
export const CHART_W = 330;
export const CHART_L = 30;
/** Rough width of one 9px UI-font character, in viewBox units, and the gap kept between two labels. */
const CHAR_W = 5.4;
const PAD = 6;

/** A label under bar `i`. */
export type Tick = [i: number, label: string];

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Where a label under bar `i` of `n` is drawn: centred on the bar, or end-anchored at the chart's right edge when
 *  centring would clip it (start-anchored at 0 on the left). */
export function labelPlace(i: number, n: number, label: string): { x: number; anchor: "start" | "middle" | "end"; left: number; right: number } {
  const bw = (CHART_W - CHART_L) / Math.max(1, n);
  const cx = CHART_L + (i + 0.5) * bw, w = label.length * CHAR_W;
  if (cx + w / 2 > CHART_W) return { x: CHART_W, anchor: "end", left: CHART_W - w, right: CHART_W };
  if (cx - w / 2 < 0) return { x: 0, anchor: "start", left: 0, right: w };
  return { x: cx, anchor: "middle", left: cx - w / 2, right: cx + w / 2 };
}

/** True when no two labels overlap (ticks in bar order). */
export function ticksFit(ticks: readonly Tick[], n: number): boolean {
  let edge = -Infinity;
  for (const [i, label] of ticks) {
    const p = labelPlace(i, n, label);
    if (p.left < edge + PAD) return false;
    edge = p.right;
  }
  return true;
}

/** The first candidate (densest first) whose labels fit; the sparsest one when none does. */
function firstFit(candidates: Tick[][], n: number): Tick[] {
  return candidates.find((t) => ticksFit(t, n)) ?? candidates[candidates.length - 1] ?? [];
}

/** Future-due labels: bar 0 is "late", bar i ≥ 1 is the bin starting (i - 1) bins from today ("+14d", "+8w", "+6m").
 *  The step grows (7 → 14 → 28 … days) until the labels fit. */
export function futureTicks(bins: number, per: number): Tick[] {
  const unit = per === 1 ? "d" : per === 7 ? "w" : "m";
  const steps = per === 1 ? [7, 14, 28, 56, 91, 182] : per === 7 ? [4, 8, 13, 26, 52] : [3, 6, 12, 24, 60];
  const n = bins + 1;
  return firstFit(
    steps.map((step) => {
      const t: Tick[] = [[0, "late"]];
      for (let k = step; k < bins; k += step) t.push([k + 1, `+${k}${unit}`]);
      return t;
    }),
    n,
  );
}

const monthKey = (iso: string) => Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7)) - 1;
const daysBetween = (a: string, b: string) => (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000;

/** Date-axis labels from each bar's last day (ISO). A month or less of daily bars: the day of the month every week,
 *  counted back from today. Longer: month names at month starts ("Aug"), or "Aug 2025" when the span passes a year,
 *  every 1, 2, 3, 6 or 12 months, whichever is densest and still fits. */
export function dateTicks(ends: readonly string[], per: number): Tick[] {
  const n = ends.length;
  if (n === 0) return [];
  if (per === 1 && n <= 35) {
    return firstFit(
      [7, 14].map((step) => {
        const t: Tick[] = [];
        for (let i = n - 1; i >= 0; i -= step) t.unshift([i, String(Number(ends[i].slice(8, 10)))]);
        return t;
      }),
      n,
    );
  }
  const long = daysBetween(ends[0], ends[n - 1]) > 366;
  const label = (iso: string) => {
    const m = MON[Number(iso.slice(5, 7)) - 1];
    return long ? `${m} ${iso.slice(0, 4)}` : m;
  };
  return firstFit(
    [1, 2, 3, 6, 12, 24, 60].map((k) => {
      const t: Tick[] = [];
      for (let i = 1; i < n; i++) {
        const a = monthKey(ends[i - 1]), b = monthKey(ends[i]);
        if (Math.floor(a / k) !== Math.floor(b / k)) t.push([i, label(ends[i])]);
      }
      return t;
    }),
    n,
  );
}

/** Turn ticks into the `xLabel` callback `Bars` takes. */
export const tickLabeler = (ticks: readonly Tick[]) => {
  const m = new Map(ticks);
  return (i: number) => m.get(i) ?? "";
};
