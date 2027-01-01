import { describe, expect, it } from "vitest";
import { addDays, CARD_FLOOR, cardRadius, cardReport, DOMAIN_EN, domainLabel, domainList, labelLines, domainReport, MIN_WEEKS, scoreDomains, WATCH_DOMAINS, weakestFirst, weekEnds, type CardSnapshot, type DomainAnswer, type DomainVideo } from "@/lib/domains";
import { DAY_MS, dayOfDate, dayStartMs } from "@/lib/time";
import { cardChangeLabel, changeLabel, dmShortDate, isoShortDate, radarPoint, sparkPath, weekStartLabel } from "../../web/src/watch";

const CRT = 1698001200000; // 2023-10-23 04:00 JST, as in tests/unit/support/d1.ts
const H = 3600_000;
/** 12:00 JST on a calendar date. */
const at = (date: string, hour = 12) => dayStartMs(dayOfDate(date, CRT), CRT) + (hour - 4) * H;
const NOW = at("2026-11-22"); // a Sunday

const video = (o: Partial<DomainVideo> = {}): DomainVideo => ({ domain: "銀行・お金", difficulty: "medium", createdAt: at("2026-11-20"), startedAt: null, completedAt: null, ...o });
let qi = 0;
const answer = (o: Partial<DomainAnswer> = {}): DomainAnswer => ({ quizItemId: `q${qi++}`, domain: "銀行・お金", difficulty: "medium", selfRating: "got_it", answeredAt: at("2026-11-21"), ...o });
const one = (videos: DomainVideo[], answers: DomainAnswer[] = [], cutoff = NOW + 1, domain = "銀行・お金") => scoreDomains(videos, answers, cutoff).find((d) => d.domain === domain)!;

describe("domain list", () => {
  it("is the 12 pipeline domains in order, then other non-empty domains; empty is ignored", () => {
    expect(domainList([])).toEqual([...WATCH_DOMAINS]);
    expect(WATCH_DOMAINS).toHaveLength(12);
    expect(domainList(["料理", "", "  ", "旅行", "アニメ", "旅行 "])).toEqual([...WATCH_DOMAINS, "アニメ", "旅行"]);
  });
});

describe("scoreDomains", () => {
  it("gives every domain 0 with no data, marked as no data (never a guess)", () => {
    const s = scoreDomains([], [], NOW);
    expect(s).toHaveLength(12);
    expect(s.every((d) => d.score === 0 && !d.hasData && d.quiz === null && d.finished === null)).toBe(true);
  });

  it("does not count a video that was never started: finished share is completed ÷ started", () => {
    const done = video({ startedAt: at("2026-11-20"), completedAt: at("2026-11-20", 13) });
    const s = one([done, video(), video(), video()]);
    expect(s).toMatchObject({ score: 100, hasData: true, videos: 4, started: 1, completed: 1, finished: 1, quiz: null });
  });

  it("only unstarted videos is still no data", () => {
    expect(one([video(), video()])).toMatchObject({ score: 0, hasData: false, videos: 2, started: 0 });
  });

  it("started but unfinished, no answers: finished share only (0), but it is data", () => {
    expect(one([video({ startedAt: at("2026-11-21") })])).toMatchObject({ score: 0, hasData: true, finished: 0, quiz: null });
  });

  it("weights each answer by the video's difficulty: 70% quiz + 30% finished", () => {
    const v = video({ startedAt: at("2026-11-20"), completedAt: at("2026-11-20", 13) });
    // hard got_it = 1.0, easy missed = 0 → quiz 0.5; finished 1 → 100 × (0.35 + 0.3) = 65
    expect(one([v], [answer({ difficulty: "hard" }), answer({ difficulty: "easy", selfRating: "missed" })])).toMatchObject({ score: 65, quiz: 0.5, answers: 2 });
    // medium partly = 0.4 → 100 × (0.28 + 0.3) = 58
    expect(one([v], [answer({ selfRating: "partly" })]).score).toBe(58);
    // easy got_it can't reach 100: 100 × (0.7 × 0.6 + 0.3) = 72
    expect(one([v], [answer({ difficulty: "easy" })]).score).toBe(72);
    // hard got_it, finished: 100
    expect(one([v], [answer({ difficulty: "hard" })]).score).toBe(100);
  });

  it("counts only the latest answer to each question as of the cutoff", () => {
    const v = video({ startedAt: at("2026-11-18"), completedAt: at("2026-11-18", 13), createdAt: at("2026-11-17") });
    const first = answer({ quizItemId: "qa", difficulty: "hard", selfRating: "missed", answeredAt: at("2026-11-18") });
    const retry = answer({ quizItemId: "qa", difficulty: "hard", selfRating: "got_it", answeredAt: at("2026-11-21") });
    expect(one([v], [first, retry])).toMatchObject({ answers: 1, quiz: 1, score: 100 });
    expect(one([v], [first, retry], at("2026-11-20"))).toMatchObject({ answers: 1, quiz: 0, score: 30 });
  });

  it("ignores videos and events after the cutoff", () => {
    const v = video({ createdAt: at("2026-11-10"), startedAt: at("2026-11-12"), completedAt: at("2026-11-19") });
    expect(one([v], [], at("2026-11-11"))).toMatchObject({ hasData: false, videos: 1, started: 0 });
    expect(one([v], [], at("2026-11-15"))).toMatchObject({ hasData: true, score: 0, started: 1, completed: 0 });
    expect(one([v], [], at("2026-11-20"))).toMatchObject({ score: 100, completed: 1 });
  });

  it("keeps domains apart and gives an unknown domain its own spoke", () => {
    const s = scoreDomains([video({ domain: "旅行", startedAt: at("2026-11-20"), completedAt: at("2026-11-20") }), video({ domain: "" , startedAt: at("2026-11-20") })], [], NOW);
    expect(s.map((d) => d.domain)).toEqual([...WATCH_DOMAINS, "旅行"]);
    expect(s.find((d) => d.domain === "旅行")!.score).toBe(100);
    expect(s.filter((d) => d.hasData)).toHaveLength(1);
  });
});

describe("weeks", () => {
  it("are Monday–Sunday weeks in Japan time, the last one cut at now, at least MIN_WEEKS of them", () => {
    const w = weekEnds(null, NOW, CRT);
    expect(w).toHaveLength(MIN_WEEKS);
    expect(w.map((x) => x.end)).toEqual(["2026-10-25", "2026-11-01", "2026-11-08", "2026-11-15", "2026-11-22"]);
    expect(w[4].at).toBe(NOW);
    expect(w[3].at).toBe(at("2026-11-16", 4)); // Monday 04:00 JST
    // Mid-week: the current week runs Mon 23 Nov to Sun 29 Nov.
    expect(weekEnds(null, at("2026-11-25"), CRT, 2).map((x) => x.end)).toEqual(["2026-11-22", "2026-11-29"]);
  });
  it("go back to the first video's week, at most 26", () => {
    expect(weekEnds(at("2026-08-01"), NOW, CRT)).toHaveLength(17);
    expect(weekEnds(at("2020-01-01"), NOW, CRT)).toHaveLength(26);
  });
});

describe("domainReport", () => {
  it("gives now, 4 weeks ago and a weekly series per domain", () => {
    const old = video({ domain: "料理", createdAt: at("2026-10-01"), startedAt: at("2026-10-02"), completedAt: at("2026-10-02", 13) });
    const late = video({ domain: "料理", createdAt: at("2026-11-17"), startedAt: at("2026-11-18") });
    const r = domainReport([old, late], [answer({ domain: "料理", difficulty: "hard", answeredAt: at("2026-11-18") })], { now: NOW, crtMs: CRT });
    expect(r.thenAt).toBe(NOW - 28 * DAY_MS);
    expect(r.weeks).toHaveLength(8); // week of 1 Oct … week of 22 Nov
    const c = r.domains.find((d) => d.domain === "料理")!;
    // Then: one video started and finished, no answers → 100. Now: 1/2 finished, quiz 1 → 100 × (0.7 + 0.15) = 85.
    expect(c).toMatchObject({ score: 85, then: 100, started: 2, completed: 1, answers: 1 });
    expect(c.series).toEqual([100, 100, 100, 100, 100, 100, 100, 85]);
    const empty = r.domains.find((d) => d.domain === "保険")!;
    expect(empty).toMatchObject({ score: 0, hasData: false, then: null });
    expect(empty.series.every((v) => v === null)).toBe(true);
    expect(r.formula).toMatch(/70% quiz/);
  });

  it("looks sensible with today's real data: 5 videos, 0 answers, a little watching", () => {
    const vs = ["銀行・お金", "料理", "保険", "仕事・会議", "車・免許"].map((domain, i) => video({ domain, createdAt: at("2026-11-21"), startedAt: i < 2 ? at("2026-11-21", 20) : null }));
    const r = domainReport(vs, [], { now: NOW, crtMs: CRT });
    expect(r.weeks).toHaveLength(MIN_WEEKS);
    expect(r.domains.filter((d) => d.hasData).map((d) => d.domain)).toEqual(["銀行・お金", "料理"]);
    expect(r.domains.every((d) => d.score === 0 && d.then === null)).toBe(true);
    expect(r.domains.find((d) => d.domain === "保険")).toMatchObject({ videos: 1, started: 0, hasData: false });
  });
});

describe("weakestFirst", () => {
  it("puts no-data domains first, then the lowest scores", () => {
    const rows = scoreDomains(
      [
        video({ domain: "料理", startedAt: at("2026-11-20"), completedAt: at("2026-11-20") }),
        video({ domain: "保険", startedAt: at("2026-11-20") }),
      ],
      [],
      NOW,
    );
    const order = weakestFirst(rows);
    expect(order.slice(-2)).toEqual(["保険", "料理"]);
    expect(order).toHaveLength(12);
  });
});

describe("page helpers", () => {
  it("radarPoint starts at the top and goes clockwise", () => {
    expect(radarPoint(0, 4, 10, 50, 50)).toEqual([50, 40]);
    expect(radarPoint(1, 4, 10, 50, 50)).toEqual([60, 50]);
  });
  it("sparkPath breaks at weeks with no data", () => {
    expect(sparkPath([null, null], 100, 20, 0)).toBe("");
    expect(sparkPath([0, 100, null, 50], 30, 20, 0)).toBe("M0 20L10 0M30 10");
  });
  it("dmShortDate is in Japan time", () => {
    expect(dmShortDate(Date.parse("2026-11-21T16:00:00Z"))).toBe("22 Nov");
  });
  it("weekStartLabel names the Monday of the first weekly point", () => {
    const w = weekEnds(null, NOW, CRT);
    expect(w[0].end).toBe("2026-10-25");
    expect(weekStartLabel(w[0].end)).toBe("19 Oct");
    expect(weekStartLabel("2026-11-01")).toBe("26 Oct");
  });
  it("changeLabel shows ±0, new, or nothing without data", () => {
    expect(changeLabel({ hasData: true, score: 50, then: 50 })).toEqual({ text: "±0", cls: "flat" });
    expect(changeLabel({ hasData: true, score: 50, then: null })).toEqual({ text: "new", cls: "flat" });
    expect(changeLabel({ hasData: true, score: 60, then: 50 })).toEqual({ text: "+10", cls: "up" });
    expect(changeLabel({ hasData: true, score: 40, then: 50 })).toEqual({ text: "−10", cls: "down" });
    expect(changeLabel({ hasData: false, score: 0, then: null })).toBeNull();
  });
});

describe("card coverage", () => {
  const snap = (date: string, coverage: number, domain = "銀行・お金"): CardSnapshot => ({ date, domain, coverage, videos: 13, missing: [{ word: "口座", count: 9, videos: 4 }] });
  const doms = [...WATCH_DOMAINS];

  it("has a row per spoke, empty with no snapshots", () => {
    const r = cardReport([], doms);
    expect(r.latest).toBeNull();
    expect(r.floor).toBe(CARD_FLOOR);
    expect(r.domains).toHaveLength(12);
    expect(r.domains.every((c) => c.coverage === null && c.then === null && c.history.length === 0)).toBe(true);
  });

  it("takes the latest snapshot, compares with the last one at least 4 weeks back, and keeps 56 days of history", () => {
    const r = cardReport(
      [snap("2026-11-22", 95.4), snap("2026-09-01", 90), snap("2026-10-24", 94.6), snap("2026-10-26", 94.8), snap("2026-11-20", 95.1)],
      doms,
    );
    const bank = r.domains.find((c) => c.domain === "銀行・お金")!;
    expect(r.latest).toBe("2026-11-22");
    expect(bank).toMatchObject({ coverage: 95.4, date: "2026-11-22", videos: 13, then: 94.6, thenDate: "2026-10-24", full: true });
    expect(bank.missing[0].word).toBe("口座");
    expect(bank.history.map((h) => h.date)).toEqual(["2026-10-24", "2026-10-26", "2026-11-20", "2026-11-22"]);
    expect(r.domains.find((c) => c.domain === "料理")!.coverage).toBeNull();
  });

  it("compares with the first snapshot (full false) before 4 weeks of history; one snapshot has nothing to compare", () => {
    const r = cardReport([snap("2026-11-15", 94.9), snap("2026-11-22", 95.4), snap("2026-11-22", 96, "料理")], doms);
    expect(r.domains.find((c) => c.domain === "銀行・お金")).toMatchObject({ then: 94.9, thenDate: "2026-11-15", full: false });
    expect(r.domains.find((c) => c.domain === "料理")).toMatchObject({ coverage: 96, then: null, thenDate: null, full: false });
  });

  it("keeps a domain's latest snapshot as current however old; only history is cut to the 56-day window", () => {
    const r = cardReport([snap("2026-11-22", 95.4), snap("2026-06-01", 93, "保険"), snap("2026-08-30", 94.1, "保険")], doms);
    expect(r.domains.find((c) => c.domain === "保険")).toMatchObject({ coverage: 94.1, date: "2026-08-30", then: 93, thenDate: "2026-06-01", full: true, history: [] });
  });

  it("maps 90% to the centre and 100% to the edge, clamped", () => {
    expect(cardRadius(90)).toBe(0);
    expect(cardRadius(95)).toBe(50);
    expect(cardRadius(100)).toBe(100);
    expect(cardRadius(80)).toBe(0);
  });

  it("adds days across months", () => {
    expect(addDays("2026-11-22", -28)).toBe("2026-10-25");
    expect(addDays("2026-02-28", 1)).toBe("2026-03-01");
  });

  it("labels the change in points, 1 dp", () => {
    expect(cardChangeLabel({ coverage: 95.4, then: 94.6 })).toEqual({ text: "+0.8", cls: "up" });
    expect(cardChangeLabel({ coverage: 94.6, then: 95.4 })).toEqual({ text: "−0.8", cls: "down" });
    expect(cardChangeLabel({ coverage: 95, then: 95 })).toEqual({ text: "±0", cls: "flat" });
    expect(cardChangeLabel({ coverage: 95, then: null })).toBeNull();
    expect(isoShortDate("2026-11-22")).toBe("22 Nov");
  });

  it("puts card-only domains on the spider chart too", () => {
    const r = domainReport([], [], { now: NOW, crtMs: CRT, extraDomains: ["旅行"] });
    expect(r.domains.map((d) => d.domain)).toEqual([...WATCH_DOMAINS, "旅行"]);
  });
});

describe("English domain names (display only)", () => {
  it("has an English name for every pipeline domain", () => {
    expect(WATCH_DOMAINS.map(domainLabel)).toEqual([
      "Housing & renting", "Banking & money", "City hall, visa & tax", "Doctor & dentist", "Phone calls", "Shopping & electronics",
      "Work & meetings", "Law & contracts", "News", "Insurance", "Cars & driving", "Cooking",
    ]);
    expect(Object.keys(DOMAIN_EN)).toEqual([...WATCH_DOMAINS]);
    expect(domainLabel(" 料理 ")).toBe("Cooking");
  });
  it("falls back to the stored Japanese for an unknown domain", () => {
    expect(domainLabel("旅行")).toBe("旅行");
    expect(domainLabel("")).toBe("");
    for (const d of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      expect(domainLabel(d)).toBe(d);
      expect(labelLines(domainLabel(d))).toEqual([d]);
    }
  });
  it("wraps chart labels onto at most two lines, never starting a line with &", () => {
    expect(WATCH_DOMAINS.map((d) => labelLines(domainLabel(d)))).toEqual([
      ["Housing &", "renting"], ["Banking &", "money"], ["City hall,", "visa & tax"], ["Doctor &", "dentist"], ["Phone calls"],
      ["Shopping &", "electronics"], ["Work &", "meetings"], ["Law &", "contracts"], ["News"], ["Insurance"], ["Cars &", "driving"], ["Cooking"],
    ]);
    expect(labelLines("家電量販店・買い物")).toEqual(["家電量販店", "買い物"]);
    expect(labelLines("旅行")).toEqual(["旅行"]);
  });
});
