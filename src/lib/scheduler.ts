// Card state machine mirroring Anki's v3 scheduler with FSRS enabled
// (rslib/src/scheduler/states/*.rs), for the subset of options the learner uses:
// minute-length (re)learning steps, no filtered decks, no load balancer.

import { Fsrs, fuzzedInterval, minimumReviewInterval, type Grade, type MemoryState } from "./fsrs";
import { dayNumber, dayStartMs, daysSince, secsUntilRollover } from "./time";

export const CARD_TYPES = ["new", "learning", "review", "relearning"] as const;
export type CardType = (typeof CARD_TYPES)[number];

export type SchedCard = {
  id: string;
  type: CardType;
  step: number;
  intervalDays: number;
  stability: number | null;
  difficulty: number | null;
  lastReviewAt: number | null;
  dueDay: number | null;
  dueAt: number | null;
  reps: number;
  lapses: number;
};

export type SchedConfig = {
  learnSteps: number[]; // minutes
  relearnSteps: number[]; // minutes
  desiredRetention: number;
  fsrsParams: number[];
  maxInterval: number;
  leechThreshold: number;
};

export type SchedContext = { now: number; crtMs: number };

export type Outcome = {
  card: SchedCard;
  kind: "learn" | "review" | "relearn";
  /** Shown on the answer button: minutes for (re)learning steps, else days. */
  display: { unit: "minutes" | "days"; value: number };
  leech: boolean;
};

// Anki's fuzz RNG: rand 0.9 `StdRng` (ChaCha12) from `seed_from_u64(card id + reps)`,
// so imported cards ("c_<ankiId>") get exactly the intervals Anki would give.
const big = BigInt;
const MASK64 = (big(1) << big(64)) - big(1);
const rotl = (v: number, n: number) => (v << n) | (v >>> (32 - n));

function fuzzSeed(cardId: string, reps: number): bigint {
  const anki = /^c_(\d+)$/.exec(cardId);
  let base: bigint;
  if (anki) base = big(anki[1]);
  else {
    base = big("0xcbf29ce484222325");
    for (let i = 0; i < cardId.length; i++) base = ((base ^ big(cardId.charCodeAt(i))) * big("0x100000001b3")) & MASK64;
  }
  return (base + big(reps)) & MASK64;
}

function ankiRng(seed: bigint): () => number {
  const MUL = big("6364136223846793005");
  const INC = big("11634580027462260723");
  const s = new Uint32Array(16);
  s.set([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]);
  for (let i = 0; i < 8; i++) {
    seed = (seed * MUL + INC) & MASK64;
    const x = Number((((seed >> big(18)) ^ seed) >> big(27)) & big(0xffffffff)) >>> 0;
    const rot = Number(seed >> big(59));
    s[4 + i] = rot ? (x >>> rot) | (x << (32 - rot)) : x;
  }
  const x = s.slice();
  const qr = (a: number, b: number, c: number, d: number) => {
    x[a] += x[b]; x[d] = rotl(x[d] ^ x[a], 16);
    x[c] += x[d]; x[b] = rotl(x[b] ^ x[c], 12);
    x[a] += x[b]; x[d] = rotl(x[d] ^ x[a], 8);
    x[c] += x[d]; x[b] = rotl(x[b] ^ x[c], 7);
  };
  for (let i = 0; i < 6; i++) {
    qr(0, 4, 8, 12); qr(1, 5, 9, 13); qr(2, 6, 10, 14); qr(3, 7, 11, 15);
    qr(0, 5, 10, 15); qr(1, 6, 11, 12); qr(2, 7, 8, 13); qr(3, 4, 9, 14);
  }
  for (let i = 0; i < 16; i++) x[i] += s[i];
  let i = 0;
  return () => x[i++];
}

/** Anki's review fuzz factor in [0,1), fixed per card and repetition so the preview equals the answer. */
export function fuzzFactor(cardId: string, reps: number): number {
  return (ankiRng(fuzzSeed(cardId, reps))() >>> 9) / 8388608;
}

/** Anki's `learning_ivl_with_fuzz`: up to 25% (at most 5 minutes) extra, uniform in whole seconds. */
export function learningFuzzSecs(cardId: string, reps: number, secs: number): number {
  const upper = secs + Math.floor(Math.min(Math.fround(secs * 0.25), 300));
  if (secs >= upper) return secs;
  const next = ankiRng(fuzzSeed(cardId, reps));
  const range = upper - secs; // Canon's method, as rand 0.9 samples a u32 range
  const prod = next() * range;
  let result = Math.floor(prod / 4294967296);
  const lo = prod % 4294967296;
  if (lo > 4294967296 - range && lo + Math.floor((next() * range) / 4294967296) > 4294967295) result++;
  return secs + result;
}

const DAY_SECS = 86_400;
const stepSecs = (minutes: number) => Math.trunc(Math.fround(Math.fround(minutes) * 60));
const roundInDays = (secs: number) => (secs > DAY_SECS ? Math.round(Math.fround(secs / DAY_SECS)) * DAY_SECS : secs);

/** Anki's Hard delay: the current step, except on the first step: the midpoint of the first two, or 1.5× a lone step (≤ +1 day). */
function hardDelaySecs(steps: number[], step: number): number {
  const cur = stepSecs(steps[step]);
  if (step > 0) return cur;
  if (steps.length >= 2) return roundInDays(Math.floor((cur + stepSecs(steps[1])) / 2));
  return roundInDays(Math.min(Math.floor((cur * 3) / 2), cur + DAY_SECS));
}

/** Days for FSRS: Anki counts from the last review (to the second) up to the next rollover. */
export function elapsedDays(card: SchedCard, ctx: SchedContext): number {
  if (card.lastReviewAt == null) return 0;
  return daysSince(card.lastReviewAt, ctx.now, ctx.crtMs);
}

function memoryOf(card: SchedCard): MemoryState | null {
  if (card.type === "new" || card.stability == null || card.difficulty == null) return null;
  return { stability: card.stability, difficulty: card.difficulty };
}

function isLeech(lapses: number, threshold: number): boolean {
  if (threshold <= 0 || lapses < threshold) return false;
  const every = Math.max(Math.ceil(threshold / 2), 1);
  return (lapses - threshold) % every === 0;
}

const roundDays = (interval: number) => Math.max(Math.round(Math.fround(interval)), 1);

export function answer(card: SchedCard, grade: Grade, cfg: SchedConfig, ctx: SchedContext): Outcome {
  const fsrs = new Fsrs(cfg.fsrsParams);
  const prev = memoryOf(card);
  const elapsed = elapsedDays(card, ctx);
  const state = (g: Grade) => {
    const m = fsrs.next(prev, elapsed, g);
    return { ...m, interval: fsrs.rawInterval(m.stability, cfg.desiredRetention) };
  };
  const memory = state(grade);
  const f = fuzzFactor(card.id, card.reps);
  const today = dayNumber(ctx.now, ctx.crtMs);
  const max = Math.max(cfg.maxInterval, 1);
  const fuzz = (interval: number, minimum: number) => fuzzedInterval(interval, Math.min(Math.max(minimum, 1), max), max, f);

  const base: SchedCard = {
    ...card,
    stability: memory.stability,
    difficulty: memory.difficulty,
    lastReviewAt: ctx.now,
    reps: card.reps + 1,
  };

  const toStep = (type: "learning" | "relearning", step: number, secs: number): SchedCard => {
    const untilRollover = secsUntilRollover(ctx.now, ctx.crtMs);
    // Like Anki, a step that crosses the 04:00 rollover becomes due at the start of a later day.
    const dueAt = secs >= untilRollover
      ? dayStartMs(today + Math.floor((secs - untilRollover) / DAY_SECS) + 1, ctx.crtMs)
      : ctx.now + learningFuzzSecs(card.id, card.reps, secs) * 1000;
    return { ...base, type, step, dueAt, dueDay: null };
  };
  const toReview = (interval: number): SchedCard => ({
    ...base,
    type: "review",
    step: 0,
    intervalDays: interval,
    dueDay: today + interval,
    dueAt: null,
  });
  const minutes = (secs: number): Outcome["display"] => ({ unit: "minutes", value: secs / 60 });
  const days = (c: SchedCard): Outcome["display"] => ({ unit: "days", value: c.intervalDays });

  if (card.type === "review") {
    if (grade === 1) {
      const lapses = card.lapses + 1;
      const leech = isLeech(lapses, cfg.leechThreshold);
      // FSRS fuzzes the post-lapse interval only when the card leaves relearning.
      const intervalDays = roundDays(memory.interval);
      if (cfg.relearnSteps.length) {
        const secs = stepSecs(cfg.relearnSteps[0]);
        const c = { ...toStep("relearning", 0, secs), lapses, intervalDays };
        return { card: c, kind: "review", display: minutes(secs), leech };
      }
      const c = { ...toReview(intervalDays), lapses };
      return { card: c, kind: "review", display: days(c), leech };
    }
    // Hard < Good < Easy, and a pass doesn't shrink the interval it replaces
    // unless the formula fell below that interval's fuzz range.
    const ivl = (g: Grade, floor: number) => {
      const interval = state(g).interval;
      return fuzz(interval, Math.max(minimumReviewInterval(interval, card.intervalDays, max), floor));
    };
    const hard = ivl(2, 1);
    const good = ivl(3, hard + 1);
    const easy = ivl(4, good + 1);
    const c = toReview(grade === 2 ? hard : grade === 3 ? good : easy);
    return { card: c, kind: "review", display: days(c), leech: false };
  }

  const relearning = card.type === "relearning";
  const steps = relearning ? cfg.relearnSteps : cfg.learnSteps;
  const type = relearning ? "relearning" : "learning";
  const kind = relearning ? "relearn" : "learn";
  const step = card.type === "new" ? 0 : Math.min(card.step, Math.max(steps.length - 1, 0));
  const graduate = (interval: number, minimum = 1): Outcome => {
    const c = toReview(fuzz(roundDays(interval), minimum));
    return { card: c, kind, display: days(c), leech: false };
  };

  if (grade === 4) return graduate(memory.interval, fuzz(state(3).interval, 1) + 1);
  if (steps.length === 0) return graduate(memory.interval);
  if (grade === 1) {
    const secs = stepSecs(steps[0]);
    const c = toStep(type, 0, secs);
    if (relearning) c.intervalDays = roundDays(memory.interval);
    return { card: c, kind, display: minutes(secs), leech: false };
  }
  if (grade === 2) {
    const secs = hardDelaySecs(steps, step);
    return { card: toStep(type, step, secs), kind, display: minutes(secs), leech: false };
  }
  if (step + 1 < steps.length) {
    const secs = stepSecs(steps[step + 1]);
    return { card: toStep(type, step + 1, secs), kind, display: minutes(secs), leech: false };
  }
  return graduate(memory.interval);
}

export function preview(card: SchedCard, cfg: SchedConfig, ctx: SchedContext): Record<Grade, Outcome["display"]> {
  return {
    1: answer(card, 1, cfg, ctx).display,
    2: answer(card, 2, cfg, ctx).display,
    3: answer(card, 3, cfg, ctx).display,
    4: answer(card, 4, cfg, ctx).display,
  };
}

export function formatInterval(d: Outcome["display"]): string {
  if (d.unit === "minutes") {
    if (d.value < 1) return "<1m";
    if (d.value < 60) return `${Math.round(d.value)}m`;
    const h = d.value / 60;
    return `${h < 10 ? +h.toFixed(1) : Math.round(h)}h`;
  }
  const v = d.value;
  if (v < 30) return `${v}d`;
  if (v < 365) return `${+(v / 30.4).toFixed(1)}mo`;
  return `${+(v / 365).toFixed(1)}y`;
}
