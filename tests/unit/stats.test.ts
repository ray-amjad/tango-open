import { describe, expect, it } from "vitest";
import {
  dayBucket,
  dayOfIso,
  daysPerBar,
  denseDays,
  difficultyPct,
  heatLevel,
  heatScale,
  isoOfDay,
  retentionWindows,
  retrievabilityStats,
  reviewBars,
  reviewSummary,
  streakOf,
  targetRetention,
  tenthBucket,
  weekdayMon,
  type DayRow,
} from "@/lib/stats";
import { Fsrs } from "@/lib/fsrs";
import { dayStartMs } from "@/lib/time";
import { daySql } from "@/server/stats";

const W = [0.2172, 1.1771, 3.2602, 16.1507, 7.0114, 0.57, 2.0966, 0.0069, 1.5261, 0.112, 1.0178, 1.849, 0.1133, 0.3127, 2.2934, 0.2191, 3.0004, 0.7536, 0.3332, 0.1437, 0.2];
const CRT = 1698001200000; // 2023-10-23 04:00 JST

describe("desired retention of a scope", () => {
  it("shows one shared value as is, whatever the card counts", () => {
    expect(targetRetention([{ dr: 0.9, cards: 0 }])).toEqual({ value: 0.9, varies: false });
    expect(targetRetention([{ dr: 0.9, cards: 3 }, { dr: 0.9, cards: 0 }, { dr: null, cards: 5 }])).toEqual({ value: 0.9, varies: false });
  });
  it("weights several values by cards with a memory state", () => {
    const t = targetRetention([{ dr: 0.9, cards: 30 }, { dr: 0.8, cards: 10 }, { dr: 0.95, cards: 0 }]);
    expect(t.varies).toBe(true);
    expect(t.value).toBeCloseTo(0.875, 10);
  });
  it("has no average when no card has a memory state, and nothing when no config is known", () => {
    expect(targetRetention([{ dr: 0.9, cards: 0 }, { dr: 0.8, cards: 0 }])).toEqual({ value: null, varies: true });
    expect(targetRetention([])).toEqual({ value: null, varies: false });
    expect(targetRetention([{ dr: null, cards: 4 }])).toEqual({ value: null, varies: false });
  });
});

describe("streak", () => {
  it("counts back from today when today has reviews", () => {
    expect(streakOf([5, 0, 3, 4, 1])).toEqual({ current: 3, longest: 3, studiedToday: true });
  });
  it("still counts through yesterday before today's first review", () => {
    expect(streakOf([5, 0, 3, 4, 0])).toEqual({ current: 2, longest: 2, studiedToday: false });
  });
  it("is 0 once a whole day was missed", () => {
    expect(streakOf([5, 6, 7, 0, 0])).toEqual({ current: 0, longest: 3, studiedToday: false });
  });
  it("handles empty and all-studied histories", () => {
    expect(streakOf([])).toEqual({ current: 0, longest: 0, studiedToday: false });
    expect(streakOf([1, 1, 1, 1])).toEqual({ current: 4, longest: 4, studiedToday: true });
  });
});

describe("day bucketing", () => {
  it("fills a dense range from sparse rows and drops days outside it", () => {
    expect(denseDays([{ day: 12, n: 4 }, { day: 10, n: 1 }, { day: 9, n: 7 }, { day: 15, n: 2 }], 10, 13)).toEqual([1, 0, 4, 0]);
  });

  it("the SQL day number floors like dayNumber, at the 04:00 JST rollover", () => {
    // Evaluate the generated SQL arithmetic in JS (integer division truncates like SQLite's).
    const sqlDay = (ms: number) => {
      const expr = daySql("x", CRT).replace(/\//g, "|");
      const [, a, b, c] = /\(\(x - (\d+) \+ (\d+)\) \| 86400000 - (\d+)\)/.exec(expr)!;
      return Math.trunc((ms - Number(a) + Number(b)) / 86400000) - Number(c);
    };
    const day1077 = dayStartMs(1077, CRT); // 2026-10-04 04:00 JST
    expect(sqlDay(day1077)).toBe(1077);
    expect(sqlDay(day1077 - 1)).toBe(1076); // 03:59:59.999 belongs to the day before
    expect(sqlDay(CRT - 1)).toBe(-1); // floors below crt, where plain division would give 0
  });

  it("maps day numbers to calendar dates and weekdays", () => {
    expect(isoOfDay(1077, 1082, "2026-10-09")).toBe("2026-10-04");
    expect(isoOfDay(1082 - 9, 1082, "2026-10-09")).toBe("2026-09-30");
    expect(dayOfIso("2026-01-01", 1082, "2026-10-09")).toBe(1082 - 281);
    expect(weekdayMon("2026-10-09")).toBe(4); // a Friday
    expect(weekdayMon("2026-10-05")).toBe(0); // a Monday
  });
});

describe("heat levels", () => {
  it("scale to the mean of studied days", () => {
    const scale = heatScale([0, 100, 200, 300, 0]);
    expect(scale).toEqual([100, 200, 300]);
    expect([0, 50, 100, 150, 250, 400].map((n) => heatLevel(n, scale))).toEqual([0, 1, 2, 2, 3, 4]);
  });
});

describe("histogram buckets", () => {
  it("puts intervals in the right day buckets", () => {
    expect([0, 1, 2, 3, 4, 7, 8, 21, 22, 31, 32, 365, 366, 36500].map(dayBucket)).toEqual([0, 0, 1, 2, 3, 3, 4, 5, 6, 6, 7, 10, 11, 11]);
  });
  it("shows difficulty as Anki's 0–100%", () => {
    expect(difficultyPct(1)).toBe(0);
    expect(difficultyPct(10)).toBe(1);
    expect(difficultyPct(5.5)).toBe(0.5);
    expect([0, 0.05, 0.1, 0.999, 1].map(tenthBucket)).toEqual([0, 0, 1, 9, 9]);
  });
});

describe("retrievability", () => {
  it("runs each card through its config's FSRS curve with scheduler elapsed days", () => {
    const now = dayStartMs(1000, CRT) + 10 * 3600_000;
    const rows = [
      { configId: "a", stability: 10, lastReviewAt: dayStartMs(990, CRT) + 3600_000 }, // 10 days ago
      { configId: "a", stability: 100, lastReviewAt: now - 3600_000 }, // today → R = 1
      { configId: "missing", stability: 5, lastReviewAt: now },
    ];
    const out = retrievabilityStats(rows, new Map([["a", W]]), now, CRT);
    const r10 = new Fsrs(W).retrievability(10, 10);
    expect(r10).toBeCloseTo(0.9, 2); // stability is the 90% point
    expect(out.buckets.reduce((a, b) => a + b, 0)).toBe(2);
    expect(out.buckets[9]).toBe(1);
    expect(out.buckets[tenthBucket(r10)]).toBeGreaterThan(0);
    expect(out.known).toBeCloseTo(1 + r10, 6);
    expect(out.avg).toBeCloseTo((1 + r10) / 2, 6);
  });
});

describe("review series", () => {
  const row = (day: number, learn: number, young: number, mature: number, ms = 1000): DayRow => ({ day, learn, relearn: 0, young, mature, ms });
  const rows = [row(1, 1, 0, 0), row(5, 2, 3, 4), row(6, 0, 1, 0), row(9, 0, 0, 2)];

  it("makes one bar per day, zero-filled", () => {
    const bars = reviewBars(rows, 4, 9);
    expect(bars.map((b) => b.from)).toEqual([4, 5, 6, 7, 8, 9]);
    expect(bars.map((b) => b.learn + b.young + b.mature)).toEqual([0, 9, 1, 0, 0, 2]);
  });

  it("merges days into weekly bars that end on the last day", () => {
    const bars = reviewBars(rows, 0, 9, 7);
    expect(bars.map((b) => [b.from, b.to])).toEqual([[0, 2], [3, 9]]);
    expect(bars.map((b) => b.learn + b.young + b.mature)).toEqual([1, 12]);
    expect(daysPerBar(91)).toBe(1);
    expect(daysPerBar(365)).toBe(7);
    expect(daysPerBar(1100)).toBe(30);
  });

  it("summarises days studied and averages", () => {
    expect(reviewSummary(rows, 4, 9)).toEqual({ days: 6, studied: 3, total: 12, ms: 3000, perStudiedDay: 4, perDay: 2 });
  });

  it("uses Anki's true-retention windows", () => {
    const w = retentionWindows(100);
    expect(w.today).toEqual([100, 100]);
    expect(w.yesterday).toEqual([99, 99]);
    expect(w.week).toEqual([94, 100]);
    expect(w.month).toEqual([71, 100]);
    expect(w.year).toEqual([-264, 100]);
  });
});
