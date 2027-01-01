// The streak heatmap (home page) and the stats page. Every graph is an aggregate in SQL over `reviews` and `cards`
// (no new tables), except retrievability, which runs each card's FSRS forgetting curve in JS.
// Reviews that count: kinds learn/review/relearn with a rating (import_baseline and manual rows are not reviews).

import { sql } from "drizzle-orm";
import type { Db } from "./env";
import { clampTo, HttpError, type IntRange } from "./errors";
import { rated, raw, type Row } from "./sql";
import { listDecks, type AppSettings } from "./study";
import { dateOfDay, dayNumber, dayStartMs, TZ_OFFSET_MS } from "@/lib/time";
import {
  MATURE_DAYS,
  RETENTION_PERIODS,
  dayBucketSql,
  denseDays,
  retentionWindows,
  retrievabilityStats,
  streakOf,
  targetRetention,
  type CardCounts,
  type DayRow,
  type HeatmapResponse,
  type Retention,
  type StatsResponse,
} from "@/lib/stats";

const num = (v: unknown) => (typeof v === "number" ? v : v == null ? 0 : Number(v));

const RATED = rated("r");
/** Cards whose note was deleted are kept (suspended) for history; they are not part of the collection any more. */
const LIVE_CARD = "c.note_id NOT IN (SELECT id FROM notes WHERE deleted_at IS NOT NULL)";

// SQLite integer division truncates toward zero; shift by a whole number of days so it floors for any time after
// crt − 100,000 days.
const SHIFT_DAYS = 100_000;
/** SQL day number of an epoch-ms column, matching `dayNumber`. `crtMs` comes from settings and is a number. */
export const daySql = (col: string, crtMs: number) => `((${col} - ${Math.trunc(crtMs)} + ${SHIFT_DAYS * 86_400_000}) / 86400000 - ${SHIFT_DAYS})`;
/** Clock hour in the learner's time zone (JST, no DST), like Anki's hourly graph. */
const hourSql = (col: string) => `((${col} + ${TZ_OFFSET_MS}) / 3600000 % 24)`;

/** The heatmap's window; 16 weeks by default. */
export const HEATMAP_DAYS: IntRange = { min: 7, max: 400, default: 112 };

/** Per-day review counts for the last `days` days (all decks) and the current streak. The streak is followed past the
 *  window when it is longer; `streak.longest` covers the window only. */
export async function heatmap(d: Db, s: AppSettings, days?: number, now = Date.now()): Promise<HeatmapResponse> {
  const n = clampTo(HEATMAP_DAYS, days);
  const today = dayNumber(now, s.crtMs);
  const from = today - n + 1;
  const D = raw(d);
  const day = daySql("r.reviewed_at", s.crtMs);
  const rows = (
    await D.prepare(`SELECT ${day} AS day, COUNT(*) AS n FROM reviews r WHERE r.reviewed_at >= ? AND ${RATED} GROUP BY 1`)
      .bind(dayStartMs(from, s.crtMs))
      .all<{ day: number; n: number }>()
  ).results;
  const counts = denseDays(rows, from, today);
  const streak = streakOf(counts);
  // The streak runs off the start of the window: walk the older study days back until the first gap.
  if (streak.current >= n - (streak.studiedToday ? 0 : 1)) streak.current += await studyRunEndingAt(d, s, from - 1);
  return { today, todayIso: dateOfDay(today, s.crtMs), from, counts, streak };
}

/** How many consecutive study days end at `last` (0 if `last` has no review). One query: a recursive walk back a day
 *  at a time, each step an EXISTS probe on the `reviews_time` index, stopping at the first day without a rated
 *  review. It reads a few index entries per streak day, never the older history (a DISTINCT over every older day
 *  scanned and sorted all of it). */
export async function studyRunEndingAt(d: Db, s: AppSettings, last: number): Promise<number> {
  const row = await raw(d).prepare(studyRunSql(s.crtMs)).bind(last).first<{ n: number }>();
  return num(row?.n);
}

/** The query behind `studyRunEndingAt`; `?1` is the last day. */
export function studyRunSql(crtMs: number): string {
  const crt = Math.trunc(crtMs);
  const has = (dayCol: string) =>
    `EXISTS (SELECT 1 FROM reviews r WHERE r.reviewed_at >= ${crt} + ${dayCol} * 86400000 AND r.reviewed_at < ${crt} + (${dayCol} + 1) * 86400000 AND ${RATED})`;
  return `WITH RECURSIVE run(day) AS (
      SELECT CAST(?1 AS INTEGER) WHERE ${has("CAST(?1 AS INTEGER)")}
      UNION ALL
      SELECT day - 1 FROM run WHERE ${has("(day - 1)")}
    ) SELECT COUNT(*) AS n FROM run`;
}


/** Everything the stats page draws, for one deck or all, in one D1 round trip (plus nothing: the deck list rides
 *  along). `period` is in days, 0 = all history. */
export async function stats(d: Db, s: AppSettings, deckId: string | null, period: number, now = Date.now()): Promise<StatsResponse> {
  const today = dayNumber(now, s.crtMs);
  const todayStart = dayStartMs(today, s.crtMs);
  const periodStart = period > 0 ? dayStartMs(today - period + 1, s.crtMs) : Number.MIN_SAFE_INTEGER;
  const D = raw(d);
  const crt = s.crtMs;

  // Review scope: the join to cards is only paid for when one deck is asked for.
  const rFrom = deckId ? "reviews r JOIN cards c ON c.id = r.card_id" : "reviews r";
  const rWhere = deckId ? `${RATED} AND c.deck_id = ?` : RATED;
  const rBind = deckId ? [deckId] : [];
  const cWhere = deckId ? `${LIVE_CARD} AND c.deck_id = ?` : LIVE_CARD;
  const cBind = rBind;
  const day = daySql("r.reviewed_at", crt);
  const young = `(r.last_interval_days < ${MATURE_DAYS})`;

  const windows = retentionWindows(today);
  const retentionCols = RETENTION_PERIODS.flatMap(([p]) => {
    const [a, b] = windows[p];
    const lo = Number.isFinite(a) ? `r.reviewed_at >= ${dayStartMs(a, crt)} AND ` : "";
    const inP = `${lo}r.reviewed_at < ${dayStartMs(b + 1, crt)}`;
    return [
      `SUM(CASE WHEN ${inP} AND ${young} AND r.rating > 1 THEN 1 ELSE 0 END) AS ${p}_yp`,
      `SUM(CASE WHEN ${inP} AND ${young} AND r.rating = 1 THEN 1 ELSE 0 END) AS ${p}_yf`,
      `SUM(CASE WHEN ${inP} AND NOT ${young} AND r.rating > 1 THEN 1 ELSE 0 END) AS ${p}_mp`,
      `SUM(CASE WHEN ${inP} AND NOT ${young} AND r.rating = 1 THEN 1 ELSE 0 END) AS ${p}_mf`,
    ];
  });

  const res = await D.batch<Row>([
    // 0 · every study day, split like Anki's Reviews graph
    D.prepare(`SELECT ${day} AS day,
        SUM(r.kind = 'learn') AS learn, SUM(r.kind = 'relearn') AS relearn,
        SUM(r.kind = 'review' AND ${young}) AS young, SUM(r.kind = 'review' AND NOT ${young}) AS mature,
        SUM(r.duration_ms) AS ms
      FROM ${rFrom} WHERE ${rWhere} GROUP BY 1 ORDER BY 1`).bind(...rBind),
    // 1 · today
    D.prepare(`SELECT COUNT(*) AS count, SUM(r.duration_ms) AS ms, SUM(r.rating > 1) AS correct,
        SUM(r.kind = 'learn') AS learn, SUM(r.kind = 'review') AS review, SUM(r.kind = 'relearn') AS relearn,
        SUM(NOT ${young}) AS matureCount, SUM(NOT ${young} AND r.rating > 1) AS matureCorrect
      FROM ${rFrom} WHERE r.reviewed_at >= ? AND ${rWhere}`).bind(todayStart, ...rBind),
    // 2 · true retention: reviews of cards with an interval of a day or more (true_retention.rs)
    D.prepare(`SELECT ${retentionCols.join(", ")} FROM ${rFrom}
      WHERE ${rWhere} AND (r.kind = 'review' OR r.last_interval_days >= 1)`).bind(...rBind),
    // 3 · hours, in the period
    D.prepare(`SELECT ${hourSql("r.reviewed_at")} AS hour, COUNT(*) AS n, SUM(r.rating > 1) AS correct
      FROM ${rFrom} WHERE r.reviewed_at >= ? AND ${rWhere} GROUP BY 1`).bind(periodStart, ...rBind),
    // 4 · answer buttons, in the period: 0 learning (learn + relearn), 1 young, 2 mature
    D.prepare(`SELECT CASE WHEN r.kind <> 'review' THEN 0 WHEN ${young} THEN 1 ELSE 2 END AS grp, r.rating AS rating, COUNT(*) AS n
      FROM ${rFrom} WHERE r.reviewed_at >= ? AND ${rWhere} AND r.rating <= 4 GROUP BY 1, 2`).bind(periodStart, ...rBind),
    // 5 · card counts
    D.prepare(`SELECT CASE
        WHEN c.queue = 'suspended' THEN 'suspended' WHEN c.queue = 'buried' THEN 'buried' WHEN c.queue = 'new' THEN 'new'
        WHEN c.queue = 'learning' AND c.type = 'relearning' THEN 'relearning' WHEN c.queue = 'learning' THEN 'learning'
        WHEN c.interval_days < ${MATURE_DAYS} THEN 'young' ELSE 'mature' END AS k, COUNT(*) AS n
      FROM cards c WHERE ${cWhere} GROUP BY 1`).bind(...cBind),
    // 6 · review intervals (Anki: review and relearning cards)
    D.prepare(`SELECT ${dayBucketSql("c.interval_days")} AS b, COUNT(*) AS n, SUM(c.interval_days) AS sum, MAX(c.interval_days) AS max
      FROM cards c WHERE c.type IN ('review','relearning') AND ${cWhere} GROUP BY 1`).bind(...cBind),
    // 7 · stability
    D.prepare(`SELECT ${dayBucketSql("c.stability")} AS b, COUNT(*) AS n, SUM(c.stability) AS sum
      FROM cards c WHERE c.type <> 'new' AND c.stability IS NOT NULL AND ${cWhere} GROUP BY 1`).bind(...cBind),
    // 8 · difficulty, as Anki's 0–100%
    D.prepare(`SELECT MIN(9, MAX(0, CAST((c.difficulty - 1) / 9.0 * 10 AS INTEGER))) AS b, COUNT(*) AS n, SUM((c.difficulty - 1) / 9.0) AS sum
      FROM cards c WHERE c.type <> 'new' AND c.difficulty IS NOT NULL AND ${cWhere} GROUP BY 1`).bind(...cBind),
    // 9 · memory states for retrievability (FSRS curve per deck config, in JS)
    D.prepare(`SELECT dk.config_id AS cfg, c.stability AS s, c.last_review_at AS at
      FROM cards c JOIN decks dk ON dk.id = c.deck_id WHERE c.type <> 'new' AND c.stability > 0 AND ${cWhere}`).bind(...cBind),
    // 10 · future due: review cards by due day, learning cards by the day of their due time
    D.prepare(`SELECT c.due_day AS day, COUNT(*) AS n, SUM(1.0 / MAX(c.interval_days, 1)) AS load
        FROM cards c WHERE c.queue = 'review' AND c.due_day IS NOT NULL AND ${cWhere} GROUP BY 1
      UNION ALL
      SELECT ${daySql("c.due_at", crt)} AS day, COUNT(*) AS n, 0 AS load
        FROM cards c WHERE c.queue = 'learning' AND c.due_at IS NOT NULL AND ${cWhere} GROUP BY 1`).bind(...cBind, ...cBind),
    // 11 · cards added per day, in the period
    D.prepare(`SELECT ${daySql("n.created_at", crt)} AS day, COUNT(*) AS n
      FROM cards c JOIN notes n ON n.id = c.note_id
      WHERE n.deleted_at IS NULL AND n.created_at >= ?${deckId ? " AND c.deck_id = ?" : ""} GROUP BY 1 ORDER BY 1`).bind(periodStart, ...cBind),
    // 12 · decks and their configs
    D.prepare("SELECT dk.id, dk.name, dk.config_id AS cfg, dc.desired_retention AS dr, dc.fsrs_params_json AS params FROM decks dk LEFT JOIN deck_configs dc ON dc.id = dk.config_id ORDER BY dk.position"),
  ]);
  const R = (i: number) => res[i].results;

  const deckRows = R(12);
  if (deckId && !deckRows.some((r) => r.id === deckId)) throw new HttpError(404, `No deck ${deckId}`);

  const daily: DayRow[] = R(0).map((r) => ({ day: num(r.day), learn: num(r.learn), relearn: num(r.relearn), young: num(r.young), mature: num(r.mature), ms: num(r.ms) }));
  const firstDay = daily.length ? daily[0].day : null;
  const studyCounts = firstDay == null ? [] : denseDays(daily.map((r) => ({ day: r.day, n: r.learn + r.relearn + r.young + r.mature })), Math.min(firstDay, today), today);

  const t = R(1)[0] ?? {};
  const ret = R(2)[0] ?? {};
  const retention = Object.fromEntries(
    RETENTION_PERIODS.map(([p]) => [p, { youngPassed: num(ret[`${p}_yp`]), youngFailed: num(ret[`${p}_yf`]), maturePassed: num(ret[`${p}_mp`]), matureFailed: num(ret[`${p}_mf`]) } satisfies Retention]),
  ) as StatsResponse["retention"];

  const hours = { total: new Array<number>(24).fill(0), correct: new Array<number>(24).fill(0) };
  for (const r of R(3)) {
    const h = num(r.hour);
    if (h >= 0 && h < 24) {
      hours.total[h] = num(r.n);
      hours.correct[h] = num(r.correct);
    }
  }

  const buttons = { learning: [0, 0, 0, 0], young: [0, 0, 0, 0], mature: [0, 0, 0, 0] };
  for (const r of R(4)) {
    const g = (["learning", "young", "mature"] as const)[num(r.grp)];
    const k = num(r.rating) - 1;
    if (g && k >= 0 && k < 4) buttons[g][k] += num(r.n);
  }

  const counts: CardCounts = { new: 0, learning: 0, relearning: 0, young: 0, mature: 0, suspended: 0, buried: 0 };
  for (const r of R(5)) counts[r.k as keyof CardCounts] = num(r.n);

  const hist = (rows: Row[], size: number) => {
    const buckets = new Array<number>(size).fill(0);
    let n = 0, sum = 0;
    for (const r of rows) {
      buckets[Math.min(size - 1, Math.max(0, num(r.b)))] += num(r.n);
      n += num(r.n);
      sum += num(r.sum);
    }
    return { buckets, avg: n ? sum / n : null };
  };
  const intervals = { ...hist(R(6), 12), max: R(6).length ? Math.max(...R(6).map((r) => num(r.max))) : null };

  const params = new Map<string, number[]>();
  for (const r of deckRows) if (r.cfg && typeof r.params === "string") params.set(r.cfg as string, JSON.parse(r.params));
  const memory = R(9).map((r) => ({ configId: r.cfg as string, stability: num(r.s), lastReviewAt: r.at == null ? null : num(r.at) }));
  const retrievability = retrievabilityStats(memory, params, now, crt);

  let overdue = 0, dailyLoad = 0;
  const due = new Map<number, number>();
  for (const r of R(10)) {
    const dd = num(r.day);
    dailyLoad += num(r.load);
    if (dd < today) overdue += num(r.n);
    else due.set(dd - today, (due.get(dd - today) ?? 0) + num(r.n));
  }
  // "All" runs to the last due card, capped at 10 years (FSRS can schedule up to the 100-year max interval).
  const horizon = period > 0 ? period : Math.min(3650, Math.max(0, ...due.keys()));
  const futureDays = new Array<number>(horizon + 1).fill(0);
  for (const [off, n] of due) if (off <= horizon) futureDays[off] += n;

  // The target retention of the decks in scope. All decks: one shared value as is, several weighted by the cards with
  // a memory state under each config (the rows of query 9, already scoped).
  const cardsPerCfg = new Map<string, number>();
  for (const m of memory) cardsPerCfg.set(m.configId, (cardsPerCfg.get(m.configId) ?? 0) + 1);
  const cfgDr = new Map<string, number | null>();
  for (const r of deckRows) {
    if ((deckId == null || r.id === deckId) && typeof r.cfg === "string") cfgDr.set(r.cfg, r.dr == null ? null : num(r.dr));
  }
  const target = targetRetention([...cfgDr].map(([cfg, dr]) => ({ dr, cards: cardsPerCfg.get(cfg) ?? 0 })));
  return {
    today,
    todayIso: dateOfDay(today, crt),
    deck: deckId,
    period,
    firstDay,
    decks: deckRows.map((r) => ({ id: r.id as string, name: r.name as string })),
    desiredRetention: target.value,
    desiredRetentionVaries: target.varies,
    todayStats: {
      count: num(t.count), ms: num(t.ms), correct: num(t.correct), learn: num(t.learn), review: num(t.review), relearn: num(t.relearn),
      matureCount: num(t.matureCount), matureCorrect: num(t.matureCorrect),
    },
    daily,
    streak: streakOf(studyCounts),
    futureDue: { overdue, days: futureDays, dailyLoad },
    counts,
    intervals,
    stability: hist(R(7), 12),
    difficulty: hist(R(8), 10),
    retrievability: { buckets: retrievability.buckets, avg: retrievability.avg, known: retrievability.known },
    retention,
    hours,
    buttons,
    added: R(11).map((r) => ({ day: num(r.day), n: num(r.n) })),
  };
}

/** The MCP get_stats tool: per-deck counts and retention, and reviews per day for the last `days` days. */
export async function getStats(d: Db, s: AppSettings, days = 30, now = Date.now()) {
  const today = dayNumber(now, s.crtMs);
  const since = dayStartMs(today - days + 1, s.crtMs);
  const deckRows = await listDecks(d, s);
  const totals = await d.all<{ deck_id: string; type: string; queue: string; n: number }>(sql`
    SELECT c.deck_id, c.type, c.queue, COUNT(*) AS n FROM cards c JOIN notes n ON n.id = c.note_id
    WHERE n.deleted_at IS NULL GROUP BY 1, 2, 3`);
  const perDay = await d.all<{ day: number; n: number; passed: number }>(sql`
    SELECT ${sql.raw(daySql("r.reviewed_at", s.crtMs))} AS day, COUNT(*) AS n, SUM(r.rating > 1) AS passed
    FROM reviews r WHERE r.reviewed_at >= ${since} AND ${sql.raw(RATED)} GROUP BY 1 ORDER BY 1`);
  const retention = await d.all<{ deck_id: string; mature: number; n: number; passed: number }>(sql`
    SELECT c.deck_id, r.last_interval_days >= ${MATURE_DAYS} AS mature, COUNT(*) AS n, SUM(r.rating > 1) AS passed
    FROM reviews r JOIN cards c ON c.id = r.card_id
    WHERE r.reviewed_at >= ${since} AND r.kind = 'review' AND r.rating > 0 GROUP BY 1, 2`);

  const pct = (p: number, n: number) => (n ? Math.round((1000 * p) / n) / 10 : null);
  const ret = (rows: typeof retention) => {
    const sum = (f: (r: (typeof retention)[number]) => boolean) =>
      rows.filter(f).reduce((a, r) => ({ n: a.n + r.n, passed: a.passed + r.passed }), { n: 0, passed: 0 });
    const all = sum(() => true), young = sum((r) => !r.mature), mature = sum((r) => !!r.mature);
    return { reviews: all.n, retention_pct: pct(all.passed, all.n), young_pct: pct(young.passed, young.n), mature_pct: pct(mature.passed, mature.n) };
  };
  return {
    today: dateOfDay(today, s.crtMs),
    decks: deckRows.map((deck) => {
      const t = totals.filter((r) => r.deck_id === deck.id);
      const count = (f: (r: (typeof t)[number]) => boolean) => t.filter(f).reduce((a, r) => a + r.n, 0);
      return {
        id: deck.id,
        name: deck.name,
        due_today: deck.counts,
        cards: {
          total: count(() => true),
          new: count((r) => r.type === "new"),
          learning: count((r) => r.type === "learning" || r.type === "relearning"),
          review: count((r) => r.type === "review"),
          suspended: count((r) => r.queue === "suspended"),
          buried: count((r) => r.queue === "buried"),
        },
        [`last_${days}_days`]: ret(retention.filter((r) => r.deck_id === deck.id)),
      };
    }),
    [`last_${days}_days`]: ret(retention),
    reviews_per_day: perDay.map((r) => ({ date: dateOfDay(r.day, s.crtMs), reviews: r.n, passed: r.passed })),
  };
}
