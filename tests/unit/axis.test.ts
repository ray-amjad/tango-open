import { describe, expect, it } from "vitest";
import { CHART_W, dateTicks, futureTicks, labelPlace, ticksFit } from "../../src/lib/axis";

/** ISO dates of `n` bars, `per` days apart, ending on `last`. */
const ends = (n: number, per: number, last = "2026-10-09") =>
  Array.from({ length: n }, (_, i) => new Date(Date.parse(`${last}T00:00:00Z`) - (n - 1 - i) * per * 86_400_000).toISOString().slice(0, 10));

describe("futureTicks", () => {
  it("thins 3 months of daily bars past every 7 days so labels never collide", () => {
    const t = futureTicks(92, 1);
    expect(t[0]).toEqual([0, "late"]);
    expect(t.map(([, l]) => l)).toEqual(["late", "+14d", "+28d", "+42d", "+56d", "+70d", "+84d"]);
    expect(ticksFit(t, 93)).toBe(true);
  });

  it("keeps every 7 days for a month", () => {
    expect(futureTicks(31, 1).map(([, l]) => l)).toEqual(["late", "+7d", "+14d", "+21d", "+28d"]);
  });

  it("keeps every label inside the chart", () => {
    for (const [bins, per] of [[31, 1], [92, 1], [53, 7], [13, 30]] as const) {
      for (const [i, l] of futureTicks(bins, per)) expect(labelPlace(i, bins + 1, l).right).toBeLessThanOrEqual(CHART_W);
    }
  });
});

describe("dateTicks", () => {
  it("labels a month of daily bars with weekly day numbers, ending today", () => {
    const t = dateTicks(ends(30, 1), 1);
    expect(t.at(-1)).toEqual([29, "9"]);
    expect(t.map(([, l]) => l)).toEqual(["11", "18", "25", "2", "9"]);
  });

  it("labels weekly bars with month names, not day numbers", () => {
    // "All" spanning ~7 months: weekly bars (the bug showed "3", "21", "9").
    const t = dateTicks(ends(30, 7), 7);
    expect(t.length).toBeGreaterThan(3);
    for (const [, l] of t) expect(l).toMatch(/^[A-Z][a-z]{2}$/);
    expect(t.map(([, l]) => l)).toContain("Aug");
    expect(ticksFit(t, 30)).toBe(true);
  });

  it("labels 3 months of daily bars with month names", () => {
    expect(dateTicks(ends(91, 1), 1).map(([, l]) => l)).toEqual(["Aug", "Sep", "Oct"]);
  });

  it("uses Mon YYYY and thins months for spans over a year", () => {
    const t = dateTicks(ends(60, 30), 30);
    for (const [, l] of t) expect(l).toMatch(/^[A-Z][a-z]{2} \d{4}$/);
    expect(ticksFit(t, 60)).toBe(true);
    expect(t.length).toBeGreaterThan(1);
  });

  it("returns nothing for no bars", () => {
    expect(dateTicks([], 1)).toEqual([]);
  });
});
