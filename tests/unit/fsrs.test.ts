import { describe, expect, it } from "vitest";
import { FSRSAlgorithm, generatorParameters } from "ts-fsrs";
import { Fsrs, fuzzBounds, fuzzedInterval, minimumReviewInterval } from "@/lib/fsrs";

// The learner's "Sentence Mining" FSRS-6 parameters.
const W = [0.013533358, 0.22127806, 1.5425553, 16.509474, 6.3252673, 0.5960443, 3.1020138, 0.017474595, 1.9632769, 0.061824236, 0.9419614, 1.4137431, 0.044912793, 0.17713518, 1.7117652, 0.4370513, 1.9076241, 1.249551, 0.6271145, 0.13855267, 0.1];

const ours = new Fsrs(W);
const ref = new FSRSAlgorithm(generatorParameters({ w: W, enable_short_term: true, request_retention: 0.85 }));

describe("FSRS-6 formulas", () => {
  it("keeps tiny initial stability (Anki does not floor w0 at 0.1)", () => {
    expect(ours.next(null, 0, 1).stability).toBeCloseTo(0.013533358, 9);
  });

  // We compute in f32 like fsrs-rs; ts-fsrs uses f64, and exp(x)-1 near r≈1 amplifies f32 rounding.
  it("matches ts-fsrs for every grade on established cards", () => {
    let seed = 1;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let i = 0; i < 2000; i++) {
      const s = 0.2 + rnd() * 300;
      const d = 1 + rnd() * 9;
      const t = Math.floor(rnd() * 400);
      for (const g of [1, 2, 3, 4] as const) {
        const a = ours.next({ stability: s, difficulty: d }, t, g);
        const b = ref.next_state({ stability: s, difficulty: d }, t, g);
        expect(Math.abs(a.stability - b.stability) / b.stability).toBeLessThan(1e-4);
        expect(a.difficulty).toBeCloseTo(b.difficulty, 5);
      }
    }
  });

  it("matches ts-fsrs initial difficulty", () => {
    for (const g of [1, 2, 3, 4] as const) expect(ours.next(null, 0, g).difficulty).toBeCloseTo(ref.next_state(null, 0, g).difficulty, 6);
  });

  it("interval at desired retention equals stability when retention is 0.9", () => {
    expect(ours.rawInterval(10, 0.9)).toBeCloseTo(10, 6);
    expect(ours.rawInterval(10, 0.85)).toBeGreaterThan(10);
  });

  it("fuzz bounds follow Anki's ranges", () => {
    expect(fuzzBounds(2, 1, 36500)).toEqual([2, 2]);
    expect(fuzzBounds(10, 1, 36500)).toEqual([8, 12]); // delta = 1 + 0.15*4.5 + 0.1*3 = 1.975
    expect(fuzzBounds(100, 1, 36500)).toEqual([93, 107]); // delta = 1 + .675 + 1.3 + 4 = 6.975
    // Anki clamps the interval to the minimum before fuzzing around it.
    expect(fuzzBounds(100, 101, 36500)).toEqual([101, 108]);
    expect(fuzzBounds(1.2, 3, 36500)).toEqual([3, 4]);
    expect(fuzzBounds(5000, 1, 4000)).toEqual([3798, 4000]); // clamped to the maximum, then fuzzed below it
  });

  it("fuzzedInterval picks floor(lo + factor * width) like Anki", () => {
    expect(fuzzedInterval(100, 1, 36500, 0)).toBe(93);
    expect(fuzzedInterval(100, 1, 36500, 0.999)).toBe(107);
    expect(fuzzedInterval(1.2, 1, 36500, 0.9)).toBe(1);
  });

  it("a passing review doesn't shrink the previous interval unless the formula fell well below it", () => {
    expect(minimumReviewInterval(120, 100, 36500)).toBe(101); // grew
    expect(minimumReviewInterval(95, 100, 36500)).toBe(100); // shrank within its fuzz range
    expect(minimumReviewInterval(50, 100, 36500)).toBe(0); // shrank a lot (e.g. new params)
  });

  it("returns f32 values like fsrs-rs", () => {
    const n = ours.next({ stability: 192.853, difficulty: 3.893 }, 405, 3);
    expect(Math.fround(n.stability)).toBe(n.stability);
    expect(Math.fround(n.difficulty)).toBe(n.difficulty);
  });
});
