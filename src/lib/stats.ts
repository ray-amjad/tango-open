// Pure helpers behind the streak heatmap and the stats page, shared by the Worker (src/server/stats.ts) and the
// SPA. Days are scheduler day numbers (src/lib/time.ts): a day starts at the 04:00 JST rollover, so a review at
// 02:00 counts for the day before, exactly as the deck counts do.

import { Fsrs } from "./fsrs";
import { DAY_MS, daysSince } from "./time";

/** Anki's line between young and mature cards, in days. */
export const MATURE_DAYS = 21;

// ---------------------------------------------------------------- streak

export type Streak = {
  /** Consecutive study days ending today, or yesterday when today has no reviews yet. */
  current: number;
  longest: number;
  studiedToday: boolean;
};

/** `counts[i]` is the review count of day `today - (counts.length - 1) + i`; the last entry is today. */
export function streakOf(counts: readonly number[]): Streak {
  const last = counts.length - 1;
  const studiedToday = last >= 0 && counts[last] > 0;
  let current = 0;
  for (let i = studiedToday ? last : last - 1; i >= 0 && counts[i] > 0; i--) current++;
  let longest = 0, run = 0;
  for (const n of counts) {
    run = n > 0 ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  return { current, longest, studiedToday };
}

/** Sparse `{day, n}` rows (any order) → a dense array of counts for `from..to` inclusive. */
export function denseDays(rows: readonly { day: number; n: number }[], from: number, to: number): number[] {
  const out = new Array<number>(Math.max(0, to - from + 1)).fill(0);
  for (const r of rows) if (r.day >= from && r.day <= to) out[r.day - from] += r.n;
  return out;
}

// ---------------------------------------------------------------- heatmap colour scale

/** Thresholds for heat levels 1–4, scaled to the mean of the studied days so a light and a heavy reviewer both get
 *  the full range: level 1 below half the mean, 2 below the mean, 3 below 1.5× the mean, 4 above. */
export function heatScale(counts: readonly number[]): [number, number, number] {
  const studied = counts.filter((n) => n > 0);
  const mean = studied.length ? studied.reduce((a, b) => a + b, 0) / studied.length : 1;
  return [mean * 0.5, mean, mean * 1.5];
}

export function heatLevel(n: number, scale: readonly [number, number, number]): 0 | 1 | 2 | 3 | 4 {
  if (n <= 0) return 0;
  if (n < scale[0]) return 1;
  if (n < scale[1]) return 2;
  if (n < scale[2]) return 3;
  return 4;
}

// ---------------------------------------------------------------- calendar dates

/** The ISO date (YYYY-MM-DD) of `day`, given today's day number and ISO date. Study days are whole calendar days
 *  in JST (no DST), so this is plain date arithmetic. */
export function isoOfDay(day: number, today: number, todayIso: string): string {
  return new Date(Date.parse(`${todayIso}T00:00:00Z`) + (day - today) * DAY_MS).toISOString().slice(0, 10);
}
/** Day number of an ISO date. */
export function dayOfIso(iso: string, today: number, todayIso: string): number {
  return today + Math.round((Date.parse(`${iso}T00:00:00Z`) - Date.parse(`${todayIso}T00:00:00Z`)) / DAY_MS);
}
/** 0 = Monday … 6 = Sunday. */
export const weekdayMon = (iso: string) => (new Date(`${iso}T00:00:00Z`).getUTCDay() + 6) % 7;

// ---------------------------------------------------------------- histogram buckets

/** Upper bounds (days, inclusive) of the interval and stability buckets; the last bucket is open-ended. */
export const DAY_BUCKETS = [1, 2, 3, 7, 14, 21, 31, 62, 92, 183, 365, Infinity] as const;
export const DAY_BUCKET_LABELS = ["1d", "2d", "3d", "1w", "2w", "3w", "1m", "2m", "3m", "6m", "1y", "1y+"] as const;
/** What each bucket holds, for the tap text: "4–7 days". */
export const DAY_BUCKET_RANGES = ["≤1 day", "2 days", "3 days", "4–7 days", "8–14 days", "15–21 days", "22–31 days", "1–2 months", "2–3 months", "3–6 months", "6–12 months", "over 1 year"] as const;

export function dayBucket(days: number): number {
  for (let i = 0; i < DAY_BUCKETS.length; i++) if (days <= DAY_BUCKETS[i]) return i;
  return DAY_BUCKETS.length - 1;
}

/** SQL for `dayBucket(col)` (rounding a fractional stability up, so 1.5 days falls in "2d"). */
export function dayBucketSql(col: string): string {
  const parts = DAY_BUCKETS.slice(0, -1).map((b, i) => `WHEN ${col} <= ${b} THEN ${i}`);
  return `CASE ${parts.join(" ")} ELSE ${DAY_BUCKETS.length - 1} END`;
}

/** FSRS difficulty 1–10 as Anki shows it: (D − 1) / 9, 0–1. */
export const difficultyPct = (d: number) => Math.min(1, Math.max(0, (d - 1) / 9));
/** Ten 10%-wide buckets of a 0–1 value. */
export const tenthBucket = (x: number) => Math.min(9, Math.max(0, Math.floor(x * 10)));

// ---------------------------------------------------------------- retrievability

export type MemoryRow = { configId: string; stability: number; lastReviewAt: number | null };

/** Retrievability today of each card with a memory state, through each deck config's own FSRS forgetting curve,
 *  with elapsed days counted the way the scheduler counts them. A card with no last review counts as 0 days. */
export function retrievabilityStats(rows: readonly MemoryRow[], params: ReadonlyMap<string, readonly number[]>, now: number, crtMs: number) {
  const curves = new Map<string, Fsrs>();
  const buckets = new Array<number>(10).fill(0);
  let sum = 0, n = 0;
  for (const r of rows) {
    const p = params.get(r.configId);
    if (!p || !(r.stability > 0)) continue;
    let curve = curves.get(r.configId);
    if (!curve) curves.set(r.configId, (curve = new Fsrs(p)));
    const elapsed = r.lastReviewAt == null ? 0 : daysSince(r.lastReviewAt, now, crtMs);
    const R = curve.retrievability(elapsed, r.stability);
    buckets[tenthBucket(R)]++;
    sum += R;
    n++;
  }
  return { buckets, avg: n ? sum / n : null, known: sum };
}

// ---------------------------------------------------------------- desired retention

/** The FSRS desired retention behind a scope of decks. `configs` is one entry per deck config in scope, with its
 *  number of cards that have a memory state (the cards true retention measures). One distinct value is shown as is.
 *  Several are `varies`, with the card-weighted average as `value` (null when no card has a memory state). */
export function targetRetention(configs: readonly { dr: number | null; cards: number }[]): { value: number | null; varies: boolean } {
  const known = configs.filter((c): c is { dr: number; cards: number } => c.dr != null);
  const distinct = new Set(known.map((c) => c.dr));
  if (distinct.size === 0) return { value: null, varies: false };
  if (distinct.size === 1) return { value: known[0].dr, varies: false };
  let n = 0, sum = 0;
  for (const c of known) {
    n += c.cards;
    sum += c.dr * c.cards;
  }
  return { value: n ? sum / n : null, varies: true };
}

// ---------------------------------------------------------------- per-day review series

/** One day of reviews, split the way Anki's Reviews graph splits them. `ms` is the time spent. */
export type DayRow = { day: number; learn: number; relearn: number; young: number; mature: number; ms: number };
export const dayTotal = (r: DayRow) => r.learn + r.relearn + r.young + r.mature;

export type Bar = { from: number; to: number; learn: number; relearn: number; young: number; mature: number; ms: number };

/** Dense bars for days `from..to`, merging `per` days into each bar (1 = daily, 7 = weekly …). The last bar ends on
 *  `to`; the first may be partial and starts no earlier than `from`. */
export function reviewBars(rows: readonly DayRow[], from: number, to: number, per = 1): Bar[] {
  const n = Math.max(0, Math.ceil((to - from + 1) / per));
  const bars: Bar[] = Array.from({ length: n }, (_, i) => {
    const end = to - (n - 1 - i) * per;
    return { from: Math.max(from, end - per + 1), to: end, learn: 0, relearn: 0, young: 0, mature: 0, ms: 0 };
  });
  for (const r of rows) {
    if (r.day < from || r.day > to) continue;
    const b = bars[n - 1 - Math.floor((to - r.day) / per)];
    b.learn += r.learn;
    b.relearn += r.relearn;
    b.young += r.young;
    b.mature += r.mature;
    b.ms += r.ms;
  }
  return bars;
}

/** Days per bar so a span fits a phone-width chart: daily up to ~4 months, then weekly, then monthly-ish. */
export const daysPerBar = (span: number) => (span <= 120 ? 1 : span <= 400 ? 7 : 30);

/** Summary lines under the Reviews graph. */
export function reviewSummary(rows: readonly DayRow[], from: number, to: number) {
  let total = 0, ms = 0, studied = 0;
  for (const r of rows) {
    if (r.day < from || r.day > to) continue;
    const n = dayTotal(r);
    if (n > 0) studied++;
    total += n;
    ms += r.ms;
  }
  const span = Math.max(0, to - from + 1);
  return { days: span, studied, total, ms, perStudiedDay: studied ? total / studied : 0, perDay: span ? total / span : 0 };
}

// ---------------------------------------------------------------- true retention

export type Retention = { youngPassed: number; youngFailed: number; maturePassed: number; matureFailed: number };
export const RETENTION_PERIODS = [
  ["today", "Today"],
  ["yesterday", "Yesterday"],
  ["week", "Last week"],
  ["month", "Last month"],
  ["year", "Last year"],
  ["all", "All time"],
] as const;
export type RetentionPeriod = (typeof RETENTION_PERIODS)[number][0];

/** Anki's true-retention windows as [first day, last day] relative to `today` (true_retention.rs). */
export function retentionWindows(today: number): Record<RetentionPeriod, [number, number]> {
  return {
    today: [today, today],
    yesterday: [today - 1, today - 1],
    week: [today - 6, today],
    month: [today - 29, today],
    year: [today - 364, today],
    all: [-Infinity, today],
  };
}

export const pctOf = (part: number, whole: number) => (whole > 0 ? part / whole : null);

// ---------------------------------------------------------------- response shape

export type CardCounts = { new: number; learning: number; relearning: number; young: number; mature: number; suspended: number; buried: number };
export type Hist = { buckets: number[]; avg: number | null };

/** GET /api/stats/heatmap */
export type HeatmapResponse = {
  today: number;
  todayIso: string;
  /** Day number of counts[0]; counts runs to today. */
  from: number;
  counts: number[];
  streak: Streak;
};

/** GET /api/stats */
export type StatsResponse = {
  today: number;
  todayIso: string;
  deck: string | null;
  /** Days in the chosen period; 0 = all history. */
  period: number;
  /** First day with a review in scope, or null. */
  firstDay: number | null;
  decks: { id: string; name: string }[];
  /** The desired retention of the decks in scope (see `targetRetention`). */
  desiredRetention: number | null;
  /** The decks in scope use more than one desired retention: `desiredRetention` is their card-weighted average. */
  desiredRetentionVaries: boolean;
  todayStats: { count: number; ms: number; correct: number; learn: number; review: number; relearn: number; matureCount: number; matureCorrect: number };
  /** Every day with a review in scope, all history (sparse, by day ascending). */
  daily: DayRow[];
  streak: Streak;
  futureDue: { overdue: number; /** index 0 = today */ days: number[]; dailyLoad: number };
  counts: CardCounts;
  intervals: Hist & { max: number | null };
  stability: Hist;
  difficulty: Hist;
  retrievability: Hist & { known: number };
  retention: Record<RetentionPeriod, Retention>;
  hours: { total: number[]; correct: number[] };
  buttons: { learning: number[]; young: number[]; mature: number[] };
  added: { day: number; n: number }[];
};
