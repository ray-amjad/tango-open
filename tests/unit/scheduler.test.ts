import { describe, expect, it } from "vitest";
import { answer, elapsedDays, formatInterval, preview, type SchedCard, type SchedConfig } from "@/lib/scheduler";
import { dayNumber, dayStartMs } from "@/lib/time";

const W = [0.013533358, 0.22127806, 1.5425553, 16.509474, 6.3252673, 0.5960443, 3.1020138, 0.017474595, 1.9632769, 0.061824236, 0.9419614, 1.4137431, 0.044912793, 0.17713518, 1.7117652, 0.4370513, 1.9076241, 1.249551, 0.6271145, 0.13855267, 0.1];
const cfg: SchedConfig = { learnSteps: [1, 10], relearnSteps: [10], desiredRetention: 0.85, fsrsParams: W, maxInterval: 36500, leechThreshold: 5 };
const CRT = Date.UTC(2023, 9, 22, 19); // 2023-10-23 04:00 JST
const at = (y: number, m: number, d: number, h: number, min = 0) => Date.UTC(y, m - 1, d, h - 9, min); // JST wall clock

const fresh = (over: Partial<SchedCard> = {}): SchedCard => ({
  id: "c_1", type: "new", step: 0, intervalDays: 0, stability: null, difficulty: null,
  lastReviewAt: null, dueDay: null, dueAt: null, reps: 0, lapses: 0, ...over,
});

describe("day numbers", () => {
  it("roll over at 04:00 JST", () => {
    expect(dayNumber(at(2023, 10, 23, 4), CRT)).toBe(0);
    expect(dayNumber(at(2023, 10, 24, 3, 59), CRT)).toBe(0);
    expect(dayNumber(at(2023, 10, 24, 4), CRT)).toBe(1);
    expect(dayNumber(at(2026, 10, 4, 12), CRT)).toBe(1077); // Anki's "today" on 2026-10-04
  });
});

describe("learning steps", () => {
  const ctx = { now: at(2026, 10, 4, 12), crtMs: CRT };
  it("new → Good goes to the 10m step, Again to 1m, Hard to the 5.5m midpoint", () => {
    const p = preview(fresh(), cfg, ctx);
    expect(p[1]).toEqual({ unit: "minutes", value: 1 });
    expect(p[2]).toEqual({ unit: "minutes", value: 5.5 });
    expect(p[3]).toEqual({ unit: "minutes", value: 10 });
    expect(p[4].unit).toBe("days");
  });
  it("Good on the last step graduates to review with a due day", () => {
    const o1 = answer(fresh(), 3, cfg, ctx);
    expect(o1.card).toMatchObject({ type: "learning", step: 1 });
    const o2 = answer(o1.card, 3, cfg, { ...ctx, now: ctx.now + 11 * 60_000 });
    expect(o2.card.type).toBe("review");
    expect(o2.card.dueDay).toBe(1077 + o2.card.intervalDays);
    expect(o2.card.intervalDays).toBeGreaterThanOrEqual(1);
  });
  it("learning delays get at most +25% fuzz, capped at 5 minutes", () => {
    const o = answer(fresh(), 3, cfg, ctx);
    const delay = o.card.dueAt! - ctx.now;
    expect(delay).toBeGreaterThanOrEqual(600_000);
    expect(delay).toBeLessThanOrEqual(750_000);
  });
});

describe("reviews", () => {
  const review = fresh({ type: "review", stability: 20, difficulty: 6, intervalDays: 20, lastReviewAt: at(2026, 9, 14, 10), dueDay: 1077, reps: 8 });
  const ctx = { now: at(2026, 10, 4, 12), crtMs: CRT };
  it("orders Hard < Good < Easy", () => {
    const p = preview(review, cfg, ctx);
    expect(p[2].value).toBeLessThan(p[3].value);
    expect(p[3].value).toBeLessThan(p[4].value);
  });
  it("Again lapses into the 10m relearning step and counts a lapse", () => {
    const o = answer(review, 1, cfg, ctx);
    expect(o.card).toMatchObject({ type: "relearning", step: 0, lapses: 1 });
    expect(o.display).toEqual({ unit: "minutes", value: 10 });
    const back = answer(o.card, 3, cfg, { ...ctx, now: ctx.now + 15 * 60_000 });
    expect(back.card.type).toBe("review");
  });
  it("flags a leech at the threshold and every half-threshold after", () => {
    expect(answer({ ...review, lapses: 4 }, 1, cfg, ctx).leech).toBe(true);
    expect(answer({ ...review, lapses: 5 }, 1, cfg, ctx).leech).toBe(false);
    expect(answer({ ...review, lapses: 6 }, 1, cfg, ctx).leech).toBe(false);
    expect(answer({ ...review, lapses: 7 }, 1, cfg, ctx).leech).toBe(true);
  });
  it("preview equals the actual answer (deterministic fuzz)", () => {
    for (const g of [1, 2, 3, 4] as const) expect(answer(review, g, cfg, ctx).display).toEqual(preview(review, cfg, ctx)[g]);
  });
});

// Real cards with Anki 26.09's own next states (import/out/parity.jsonl) at Anki day 1077.
describe("matches Anki on real cards", () => {
  const ctx = { now: 1791093352800, crtMs: CRT };
  const W_DEFERRED = [0.049586438, 0.22849864, 0.6606543, 4.147532, 6.502663, 0.44234285, 2.5366678, 0.004750787, 1.4386926, 0.0401435, 0.44014943, 1.4286944, 0.097289115, 0.3083059, 1.6808244, 0.33800614, 1.3202308, 0.4046838, 0.005602573, 0.14170964, 0.37290686];
  const deferred: SchedConfig = { ...cfg, fsrsParams: W_DEFERRED, leechThreshold: 6 };
  const expectState = (o: ReturnType<typeof answer>, s: number, d: number) => {
    expect(o.card.stability).toBeCloseTo(s, 4);
    expect(o.card.difficulty).toBeCloseTo(d, 5);
  };

  it("review card: exact fuzzed intervals, unfuzzed post-lapse interval", () => {
    const card = fresh({ id: "c_1609230047668", type: "review", intervalDays: 683, stability: 192.853, difficulty: 3.893, lastReviewAt: 1756047445000, dueDay: 1354, reps: 4 });
    const [again, hard, good, easy] = ([1, 2, 3, 4] as const).map((g) => answer(card, g, cfg, ctx));
    expect(again.card).toMatchObject({ type: "relearning", intervalDays: 6, lapses: 1 });
    expect(again.display).toEqual({ unit: "minutes", value: 10 });
    expectState(again, 2.6401290893554688, 7.98472261428833);
    expect([hard, good, easy].map((o) => o.card.intervalDays)).toEqual([1488, 2834, 5007]);
    expectState(good, 1243.9014892578125, 3.8485093116760254);
  });

  it("tiny-stability review card: Hard/Good/Easy forced apart (1/2/3) above formula intervals < 1 day", () => {
    const card = fresh({ id: "c_1729512371774", type: "review", intervalDays: 1, stability: 0.0411, difficulty: 9.632, lastReviewAt: 1790847362000, dueDay: 1075, reps: 11, lapses: 3 });
    expect(([2, 3, 4] as const).map((g) => answer(card, g, cfg, ctx).card.intervalDays)).toEqual([1, 2, 3]);
  });

  it("never-answered learning card with null S/D starts like a new card", () => {
    const card = fresh({ id: "c_1780576310452", type: "learning", dueAt: 1780577819000 });
    const [again, hard, good, easy] = ([1, 2, 3, 4] as const).map((g) => answer(card, g, deferred, ctx));
    expectState(again, 0.04958643764257431, 6.5026631355285645);
    expect(hard.display).toEqual({ unit: "minutes", value: 5.5 });
    expect(good.card).toMatchObject({ type: "learning", step: 1 });
    expectState(good, 0.6606543064117432, 5.080440521240234);
    expect(easy.card).toMatchObject({ type: "review", intervalDays: 5 });
    expectState(easy, 4.147531986236572, 3.7328383922576904);
  });

  it("relearning card: same-day stability, Hard = 1.5x the lone step, graduation fuzz", () => {
    const card = fresh({ id: "c_1721124332475", type: "relearning", intervalDays: 1, stability: 0.3188, difficulty: 9.665, lastReviewAt: 1791076101000, dueAt: 1791076848000, reps: 13, lapses: 4 });
    const [again, hard, good, easy] = ([1, 2, 3, 4] as const).map((g) => answer(card, g, cfg, ctx));
    expect(again.card).toMatchObject({ type: "relearning", lapses: 4, intervalDays: 1 });
    expectState(again, 0.06718605756759644, 9.746538162231445);
    expect(hard.display).toEqual({ unit: "minutes", value: 15 });
    expectState(hard, 0.3188000023365021, 9.633092880249023);
    expect(good.card).toMatchObject({ type: "review", intervalDays: 2 });
    expect(easy.card).toMatchObject({ type: "review", intervalDays: 5 });
  });
});

describe("Anki day boundaries", () => {
  it("FSRS elapsed days run from the last review to the next 04:00 rollover", () => {
    const card = fresh({ type: "review", stability: 5, difficulty: 5, lastReviewAt: at(2026, 10, 3, 3, 59) });
    expect(elapsedDays(card, { now: at(2026, 10, 3, 4, 1), crtMs: CRT })).toBe(1);
    expect(elapsedDays({ ...card, lastReviewAt: at(2026, 10, 3, 4, 1) }, { now: at(2026, 10, 4, 3, 59), crtMs: CRT })).toBe(0);
    // Anki counts whole seconds to the next rollover, so a review exactly at 04:00 is a full day old by 03:59.
    expect(elapsedDays({ ...card, lastReviewAt: at(2026, 10, 3, 4) }, { now: at(2026, 10, 4, 3, 59), crtMs: CRT })).toBe(1);
    expect(elapsedDays({ ...card, lastReviewAt: null }, { now: at(2026, 10, 4, 12), crtMs: CRT })).toBe(0);
  });
  it("a learning step that crosses the rollover is due at the start of the next day", () => {
    const now = at(2026, 10, 5, 3, 55);
    const o = answer(fresh(), 3, cfg, { now, crtMs: CRT });
    expect(o.card.dueAt).toBe(dayStartMs(dayNumber(now, CRT) + 1, CRT));
    expect(o.display).toEqual({ unit: "minutes", value: 10 });
  });
});

describe("formatInterval", () => {
  it("formats like Anki", () => {
    expect(formatInterval({ unit: "minutes", value: 10 })).toBe("10m");
    expect(formatInterval({ unit: "days", value: 9 })).toBe("9d");
    expect(formatInterval({ unit: "days", value: 61 })).toBe("2mo");
    expect(formatInterval({ unit: "days", value: 400 })).toBe("1.1y");
  });
});
