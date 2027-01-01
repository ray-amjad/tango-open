// FSRS-6 memory model, a line-by-line port of fsrs-rs 6.6 (what Anki runs)
// rather than ts-fsrs: no 0.1 floor on initial stability, elapsed time in whole
// days from our own 04:00-local day numbers, and every operation rounded to f32
// (`f`) in fsrs-rs's order, so stabilities and the long intervals fuzzed from
// them come out bit-identical to Anki's.

export type Grade = 1 | 2 | 3 | 4; // again, hard, good, easy
export type MemoryState = { stability: number; difficulty: number };

export const S_MIN = 0.001;
export const S_MAX = 36500;

const clamp = (x: number, lo: number, hi: number) => Math.min(Math.max(x, lo), hi);
const f = Math.fround;
const exp = (x: number) => f(Math.exp(x));
const pow = (x: number, y: number) => f(Math.pow(x, y));
const fS_MIN = f(S_MIN);

export class Fsrs {
  readonly w: readonly number[];
  readonly decay: number;
  readonly factor: number;

  constructor(params: readonly number[]) {
    if (params.length !== 21) throw new Error(`FSRS-6 needs 21 parameters, got ${params.length}`);
    this.w = params.map(f);
    this.decay = f(-this.w[20]);
    this.factor = f(exp(f(f(Math.log(f(0.9))) / this.decay)) - 1);
  }

  retrievability(elapsedDays: number, stability: number): number {
    return pow(f(f(f(elapsedDays / stability) * this.factor) + 1), this.decay);
  }

  /** Unrounded interval in days at which retrievability falls to `retention`. */
  rawInterval(stability: number, retention: number): number {
    return f(f(f(stability) / this.factor) * f(pow(f(retention), f(1 / this.decay)) - 1));
  }

  initStability(g: Grade): number {
    return Math.max(this.w[g - 1], fS_MIN);
  }

  initDifficulty(g: Grade): number {
    return f(f(this.w[4] - exp(f(this.w[5] * (g - 1)))) + 1);
  }

  nextDifficulty(d: number, g: Grade): number {
    const w = this.w;
    const delta = f(-w[6] * (g - 3));
    const damped = f(d + f(f(f(10 - d) * delta) / 9));
    return clamp(f(f(w[7] * f(this.initDifficulty(4) - damped)) + damped), 1, 10);
  }

  recallStability(d: number, s: number, r: number, g: Grade): number {
    const w = this.w;
    const hard = g === 2 ? w[15] : 1;
    const easy = g === 4 ? w[16] : 1;
    let inc = f(exp(w[8]) * f(11 - d));
    inc = f(inc * pow(s, -w[9]));
    inc = f(inc * f(exp(f(f(1 - r) * w[10])) - 1));
    inc = f(f(f(inc * hard) * easy) + 1);
    return clamp(f(s * inc), fS_MIN, S_MAX);
  }

  forgetStability(d: number, s: number, r: number): number {
    const w = this.w;
    let sf = f(w[11] * pow(d, -w[12]));
    sf = f(sf * f(pow(f(s + 1), w[13]) - 1));
    sf = f(sf * exp(f(f(1 - r) * w[14])));
    // FSRS-6 caps post-lapse stability so it can't exceed what a same-day Again would give.
    const cap = f(s / exp(f(w[17] * w[18])));
    return clamp(Math.min(sf, cap), fS_MIN, S_MAX);
  }

  shortTermStability(s: number, g: Grade): number {
    const w = this.w;
    let sinc = f(exp(f(w[17] * f(g - 3 + w[18]))) * pow(s, -w[19]));
    if (g >= 2) sinc = Math.max(sinc, 1); // a same-day pass never lowers stability
    return clamp(f(s * sinc), fS_MIN, S_MAX);
  }

  /** Next memory state. `prev` null means the card has never been rated. */
  next(prev: MemoryState | null, elapsedDays: number, g: Grade): MemoryState {
    if (!prev) return { stability: clamp(this.w[g - 1], fS_MIN, S_MAX), difficulty: clamp(this.initDifficulty(g), 1, 10) };
    // fsrs-rs clamps the stored state before using it.
    const s = clamp(f(prev.stability), fS_MIN, S_MAX);
    const d = clamp(f(prev.difficulty), 1, 10);
    let ns: number;
    if (elapsedDays === 0) ns = this.shortTermStability(s, g);
    else {
      const r = this.retrievability(elapsedDays, s);
      ns = g === 1 ? this.forgetStability(d, s, r) : this.recallStability(d, s, r, g);
    }
    return { stability: ns, difficulty: this.nextDifficulty(d, g) };
  }
}

// Review fuzz, ported from Anki's rslib/src/scheduler/states/fuzz.rs. Anki does
// this in f32; `f` reproduces that so results agree at .5 rounding boundaries.
const FUZZ_RANGES = [
  { start: 2.5, end: 7, factor: 0.15 },
  { start: 7, end: 20, factor: 0.1 },
  { start: 20, end: 3.4028234663852886e38, factor: 0.05 },
];

function fuzzDelta(interval: number): number {
  if (interval < 2.5) return 0;
  let delta = 1;
  for (const r of FUZZ_RANGES) delta = f(delta + f(f(r.factor) * Math.max(f(Math.min(interval, r.end) - r.start), 0)));
  return delta;
}

/** Anki's `constrained_fuzz_bounds`: the interval is first clamped into [minimum, maximum]. */
export function fuzzBounds(interval: number, minimum: number, maximum: number): [number, number] {
  minimum = Math.min(minimum, maximum);
  const ivl = clamp(f(interval), minimum, maximum);
  const delta = fuzzDelta(ivl);
  const lo = clamp(Math.round(f(ivl - delta)), minimum, maximum);
  let hi = clamp(Math.round(f(ivl + delta)), minimum, maximum);
  if (hi === lo && hi > 2 && hi < maximum) hi = lo + 1;
  return [lo, hi];
}

/** Anki's `with_review_fuzz`; `fuzzFactor` in [0,1) is fixed per card+rep so previews and answers agree. */
export function fuzzedInterval(interval: number, minimum: number, maximum: number, fuzzFactor: number): number {
  const [lo, hi] = fuzzBounds(interval, minimum, maximum);
  return Math.floor(f(lo + f(fuzzFactor * (1 + hi - lo))));
}

/**
 * Anki's `minimum_review_fuzz_interval`: a passing review may not come out
 * shorter than the interval it replaces unless the formula dropped well below it.
 */
export function minimumReviewInterval(interval: number, previous: number, maximum: number): number {
  const rounded = Math.round(f(interval));
  const [, upper] = fuzzBounds(interval, 1, maximum);
  if (rounded > previous) return previous + 1;
  if (previous <= upper) return previous;
  return 0;
}
