import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CRT, startD1, type D1Proxy } from "./support/d1";
import { ulid } from "ulid";
import { db, type Db } from "@/server/env";
import { loadSettings, type AppSettings } from "@/server/study";
import { heatmap, stats, studyRunEndingAt, studyRunSql } from "@/server/stats";
import { dayNumber, dayStartMs } from "@/lib/time";

// Streak heatmap and stats aggregates against an in-memory D1 (wrangler's platform proxy, nothing persisted).
const NOW = dayStartMs(1082, CRT) + 8 * 3600_000; // 2026-10-09 12:00 JST
const TODAY = dayNumber(NOW, CRT);
const H = 3600_000;

let proxy: D1Proxy;
let d: Db;
let s: AppSettings;

const run = (q: string, ...binds: unknown[]) => proxy.env.DB.prepare(q).bind(...binds).run();

async function addCard(deck: string, fields: Record<string, unknown> = {}, note: Record<string, unknown> = {}) {
  const noteId = ulid();
  const id = ulid();
  const n = { id: noteId, word_form: "w", reading: "w", sentence: "s", created_at: 0, updated_at: 0, ...note };
  await run(`INSERT INTO notes (${Object.keys(n).join(", ")}) VALUES (${Object.keys(n).map(() => "?").join(", ")})`, ...Object.values(n));
  const cols = { id, note_id: noteId, deck_id: deck, type: "new", queue: "new", updated_at: 0, ...fields };
  await run(`INSERT INTO cards (${Object.keys(cols).join(", ")}) VALUES (${Object.keys(cols).map(() => "?").join(", ")})`, ...Object.values(cols));
  return id;
}

async function review(cardId: string, at: number, kind: string, rating: number, lastIvl = 0, ms = 5000) {
  await run(
    "INSERT INTO reviews (id, card_id, kind, rating, reviewed_at, duration_ms, last_interval_days, source) VALUES (?, ?, ?, ?, ?, ?, ?, 'web')",
    ulid(), cardId, kind, rating, at, ms, lastIvl,
  );
}

let a1: string, a2: string, b1: string;

beforeAll(async () => {
  proxy = await startD1();
  const DB = proxy.env.DB;
  const params = JSON.stringify([0.2172, 1.1771, 3.2602, 16.1507, 7.0114, 0.57, 2.0966, 0.0069, 1.5261, 0.112, 1.0178, 1.849, 0.1133, 0.3127, 2.2934, 0.2191, 3.0004, 0.7536, 0.3332, 0.1437, 0.2]);
  await DB.batch([
    DB.prepare("INSERT INTO settings VALUES ('crt_ms', ?)").bind(String(CRT)),
    DB.prepare("INSERT INTO deck_configs VALUES ('dc_1','c',10,9999,'[1,10]','[10]',0.9,?,36500,5,0)").bind(params),
    DB.prepare("INSERT INTO decks (id, name, config_id, position) VALUES ('d_a','A','dc_1',0), ('d_b','B','dc_1',1)"),
  ]);
  d = db();
  s = await loadSettings(d);

  a1 = await addCard("d_a", { type: "review", queue: "review", due_day: TODAY - 2, interval_days: 30, stability: 30, difficulty: 5.5, last_review_at: NOW - 28 * 86_400_000 }, { created_at: NOW - 2 * H });
  a2 = await addCard("d_a", { type: "review", queue: "review", due_day: TODAY + 3, interval_days: 5, stability: 5, difficulty: 1, last_review_at: NOW - 2 * 86_400_000 });
  b1 = await addCard("d_b", { type: "relearning", queue: "learning", due_at: NOW + 600_000, interval_days: 1, stability: 0.5, difficulty: 10, last_review_at: NOW });
  await addCard("d_b"); // new
  await addCard("d_b", { type: "review", queue: "suspended", interval_days: 50, stability: 60, difficulty: 3 });
  // A deleted note's card is out of every card graph.
  await addCard("d_b", { type: "review", queue: "suspended", interval_days: 50, stability: 60, difficulty: 3 }, { deleted_at: 1 });

  // A streak from 3 days ago to yesterday, nothing yet today; a gap 4 days ago; one older day.
  const at = (day: number, hour: number) => dayStartMs(day, CRT) + hour * H; // hour after 04:00 JST
  await review(a1, at(TODAY - 1, 1), "review", 3, 25); // 05:00 JST, mature pass
  await review(a1, at(TODAY - 1, 23.5), "review", 1, 25); // 03:30 JST the next morning: still yesterday, mature fail
  await review(a2, at(TODAY - 2, 3), "review", 3, 3); // young pass
  await review(b1, at(TODAY - 3, 4), "learn", 3); // learning
  await review(b1, at(TODAY - 3, 5), "relearn", 1, 1);
  await review(b1, at(TODAY - 6, 4), "review", 4, 10);
  // Not reviews: a manual reschedule and the import baseline.
  await review(a2, at(TODAY - 4, 2), "manual", 0);
  await review(a2, at(TODAY - 4, 2), "import_baseline", 0);
  await review(a2, NOW - H, "review", 3, 5); // today, young pass
}, 60_000);

afterAll(async () => {
  await proxy?.dispose();
});

describe("heatmap", () => {
  it("buckets by study day and ignores manual and baseline rows", async () => {
    const h = await heatmap(d, s, 7, NOW);
    expect(h.today).toBe(TODAY);
    expect(h.todayIso).toBe("2026-10-09");
    expect(h.from).toBe(TODAY - 6);
    expect(h.counts).toEqual([1, 0, 0, 2, 1, 2, 1]);
    expect(h.streak).toEqual({ current: 4, longest: 4, studiedToday: true });
  });
});

describe("stats", () => {
  it("aggregates every graph for all decks", async () => {
    const r = await stats(d, s, null, 30, NOW);
    expect(r.decks.map((x) => x.id)).toEqual(["d_a", "d_b"]);
    // daily rows: learn/relearn/young/mature by day
    const byDay = Object.fromEntries(r.daily.map((x) => [x.day - TODAY, [x.learn, x.relearn, x.young, x.mature]]));
    expect(byDay).toEqual({ "-6": [0, 0, 1, 0], "-3": [1, 1, 0, 0], "-2": [0, 0, 1, 0], "-1": [0, 0, 0, 2], "0": [0, 0, 1, 0] });
    expect(r.firstDay).toBe(TODAY - 6);
    expect(r.streak).toMatchObject({ current: 4, longest: 4, studiedToday: true });
    expect(r.todayStats).toMatchObject({ count: 1, correct: 1, review: 1, learn: 0, matureCount: 0 });

    expect(r.counts).toEqual({ new: 1, learning: 0, relearning: 1, young: 1, mature: 1, suspended: 1, buried: 0 });
    // intervals: review + relearning cards (deleted note excluded): 30 → 1m, 5 → 1w, 1 → 1d, 50 (suspended) → 2m
    expect(r.intervals.buckets).toEqual([1, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 0]);
    expect(r.intervals.max).toBe(50);
    expect(r.difficulty.buckets[0]).toBe(1);
    expect(r.difficulty.buckets[9]).toBe(1);
    expect(r.retrievability.buckets.reduce((a, b) => a + b, 0)).toBe(4);

    // future due: a1 overdue, b1 learning later today, a2 in 3 days
    expect(r.futureDue.overdue).toBe(1);
    expect(r.futureDue.days.length).toBe(31);
    expect(r.futureDue.days[0]).toBe(1);
    expect(r.futureDue.days[3]).toBe(1);

    // true retention: kind review, or relearn with last interval ≥ 1
    expect(r.retention.yesterday).toEqual({ youngPassed: 0, youngFailed: 0, maturePassed: 1, matureFailed: 1 });
    expect(r.retention.week).toEqual({ youngPassed: 3, youngFailed: 1, maturePassed: 1, matureFailed: 1 });
    expect(r.retention.today).toEqual({ youngPassed: 1, youngFailed: 0, maturePassed: 0, matureFailed: 0 });

    // hours are JST clock hours: 04:00 + 1 h = 05:00, 04:00 + 23.5 h = 03:30
    expect(r.hours.total[5]).toBe(1);
    expect(r.hours.total[3]).toBe(1);
    expect(r.hours.correct[3]).toBe(0);
    expect(r.hours.total.reduce((a, b) => a + b, 0)).toBe(7);

    expect(r.buttons.learning).toEqual([1, 0, 1, 0]);
    expect(r.buttons.young).toEqual([0, 0, 2, 1]);
    expect(r.buttons.mature).toEqual([1, 0, 1, 0]);
    expect(r.added.find((x) => x.day === TODAY)?.n).toBe(1);
    expect(r.desiredRetention).toBe(0.9);
    expect(r.desiredRetentionVaries).toBe(false);
  });

  it("narrows to one deck", async () => {
    const r = await stats(d, s, "d_b", 0, NOW);
    expect(r.daily.map((x) => x.day - TODAY)).toEqual([-6, -3]);
    expect(r.counts).toMatchObject({ new: 1, relearning: 1, young: 0, mature: 0, suspended: 1 });
    expect(r.streak.current).toBe(0);
    await expect(stats(d, s, "nope", 30, NOW)).rejects.toThrow(/No deck/);
  });
});

describe("desired retention", () => {
  it("is the card-weighted average for all decks when deck configs differ, and each deck's own value", async () => {
    await run("INSERT INTO deck_configs SELECT 'dc_2', 'c2', new_per_day, reviews_per_day, learn_steps_json, relearn_steps_json, 0.8, fsrs_params_json, max_interval, leech_threshold, updated_at FROM deck_configs WHERE id = 'dc_1'");
    await run("UPDATE decks SET config_id = 'dc_2' WHERE id = 'd_b'");
    try {
      // Cards with a memory state: d_a has a1 and a2 (90%), d_b has b1 and its suspended card (80%).
      const all = await stats(d, s, null, 30, NOW);
      expect(all.desiredRetentionVaries).toBe(true);
      expect(all.desiredRetention).toBeCloseTo(0.85, 10);
      const b = await stats(d, s, "d_b", 30, NOW);
      expect(b).toMatchObject({ desiredRetention: 0.8, desiredRetentionVaries: false });
    } finally {
      await run("UPDATE decks SET config_id = 'dc_1' WHERE id = 'd_b'");
      await run("DELETE FROM deck_configs WHERE id = 'dc_2'");
    }
  });
});

describe("long streaks", () => {
  it("follow the streak back past the start of the window", async () => {
    for (const k of [4, 5, 7, 8]) await review(a2, dayStartMs(TODAY - k, CRT) + 6 * H, "learn", 3);
    const h = await heatmap(d, s, 7, NOW);
    expect(h.counts.every((n) => n > 0)).toBe(true);
    expect(h.streak).toEqual({ current: 9, longest: 7, studiedToday: true });
  });

  it("walk back day by day to the first gap, past many windows, ignoring unrated rows", async () => {
    // Days TODAY-9 … TODAY-600 studied too: a 601-day run. A manual row on TODAY-601 is not a review, so the gap
    // there ends it even though TODAY-602 has a review.
    const DB = proxy.env.DB;
    const ins = DB.prepare("INSERT INTO reviews (id, card_id, kind, rating, reviewed_at, duration_ms, last_interval_days, source) VALUES (?, ?, 'review', 3, ?, 1000, 5, 'web')");
    const rows = [];
    for (let k = 9; k <= 600; k++) rows.push(ins.bind(ulid(), a2, dayStartMs(TODAY - k, CRT) + (k % 20) * H));
    rows.push(ins.bind(ulid(), a2, dayStartMs(TODAY - 602, CRT) + H));
    await DB.batch(rows);
    await review(a2, dayStartMs(TODAY - 601, CRT) + H, "manual", 0);

    expect(await studyRunEndingAt(d, s, TODAY)).toBe(601);
    expect(await studyRunEndingAt(d, s, TODAY - 600)).toBe(1);
    expect(await studyRunEndingAt(d, s, TODAY - 601)).toBe(0);
    expect(await studyRunEndingAt(d, s, TODAY - 602)).toBe(1);
    expect(await studyRunEndingAt(d, s, TODAY - 603)).toBe(0);
    const h = await heatmap(d, s, 7, NOW);
    expect(h.streak).toEqual({ current: 601, longest: 7, studiedToday: true });
    const yesterdayOnly = await heatmap(d, s, 7, dayStartMs(TODAY + 1, CRT) + H); // nothing yet on TODAY+1
    expect(yesterdayOnly.streak).toMatchObject({ current: 601, studiedToday: false });
  });

  it("probe the reviews_time index rather than scanning reviews", async () => {
    const plan = await proxy.env.DB.prepare(`EXPLAIN QUERY PLAN ${studyRunSql(CRT)}`).bind(TODAY).all<{ detail: string }>();
    const detail = plan.results.map((x) => x.detail);
    expect(detail.some((x) => /USING INDEX reviews_time/.test(x))).toBe(true);
    expect(detail.some((x) => /^SCAN r\b/.test(x))).toBe(false);
  });
});
