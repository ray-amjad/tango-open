// Scheduling parity: our answer() vs Anki's own next states for
// every non-new, non-suspended card, frozen at parity_meta.now_ms.
// Run: pnpm exec vitest run --config tests/parity/vitest.config.ts

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fuzzBounds, type Grade } from "@/lib/fsrs";
import { answer, elapsedDays, learningFuzzSecs, type SchedCard, type SchedConfig } from "@/lib/scheduler";
import { dayNumber } from "@/lib/time";

const OUT = path.resolve(__dirname, "../../import/out");
const present = existsSync(path.join(OUT, "parity.jsonl"));
if (!present) console.warn(`[parity] skipped: ${OUT}/parity.jsonl not found — run import/run.sh first`);

type Json = Record<string, unknown>;
type AnkiState = {
  kind: "review" | "learning" | "relearning";
  stability?: number;
  difficulty?: number;
  lapses?: number;
  scheduled_days?: number;
  elapsed_days?: number;
  formula_days?: number;
  fuzz_bounds?: [number, number];
  scheduled_secs?: number;
  elapsed_secs?: number;
  remaining_steps?: number;
  review_days?: number;
  review_elapsed_days?: number;
};
type Row = { card_id: string; deck_id: string; current: AnkiState; again: AnkiState; hard: AnkiState; good: AnkiState; easy: AnkiState };

const jsonl = <T,>(name: string): T[] =>
  readFileSync(path.join(OUT, name), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as T);

const GRADES = [1, 2, 3, 4] as const;
const NAMES = { 1: "again", 2: "hard", 3: "good", 4: "easy" } as const;
const S_D_TOL = 1e-3;
const rel = (a: number, b: number) => Math.abs(a - b) / Math.max(Math.abs(b), 1e-9);

type Tally = { n: number; kind: number; sd: number; sdBits: number; maxRel: number; exact: number; tolerant: number; steps: number; lapses: number };
const tally = (): Tally => ({ n: 0, kind: 0, sd: 0, sdBits: 0, maxRel: 0, exact: 0, tolerant: 0, steps: 0, lapses: 0 });

function run() {
  const meta = JSON.parse(readFileSync(path.join(OUT, "parity_meta.json"), "utf8")) as { now_ms: number; crt_ms: number; anki_today: number };
  const cards = new Map(jsonl<Json>("cards.jsonl").map((c) => [c.id as string, c]));
  const decks = new Map(jsonl<Json>("decks.jsonl").map((d) => [d.id as string, d]));
  const configs = new Map(
    jsonl<Json>("deck_configs.jsonl").map((c): [string, SchedConfig] => [
      c.id as string,
      {
        learnSteps: JSON.parse(c.learn_steps_json as string),
        relearnSteps: JSON.parse(c.relearn_steps_json as string),
        desiredRetention: c.desired_retention as number,
        fsrsParams: JSON.parse(c.fsrs_params_json as string),
        maxInterval: c.max_interval as number,
        leechThreshold: c.leech_threshold as number,
      },
    ]),
  );
  const ctx = { now: meta.now_ms, crtMs: meta.crt_ms };
  const today = dayNumber(ctx.now, ctx.crtMs);
  const rows = jsonl<Row>("parity.jsonl");
  const per = { 1: tally(), 2: tally(), 3: tally(), 4: tally() } as Record<Grade, Tally>;
  const fails: string[] = [];
  const inexact: string[] = [];
  const current = { n: 0, ok: 0, dueReviews: 0, elapsedAgree: 0, notDueElapsedIsIvl: 0, notDue: 0, fsrsElapsedVsAnkiCurrent: [] as string[] };

  for (const row of rows) {
    const c = cards.get(row.card_id)!;
    const cfg = configs.get(decks.get(row.deck_id)!.config_id as string)!;
    const card: SchedCard = {
      id: c.id as string,
      type: c.type as SchedCard["type"],
      step: c.step as number,
      intervalDays: c.interval_days as number,
      stability: c.stability as number | null,
      difficulty: c.difficulty as number | null,
      lastReviewAt: c.last_review_at as number | null,
      dueDay: c.due_day as number | null,
      dueAt: c.due_at as number | null,
      reps: c.reps as number,
      lapses: c.lapses as number,
    };

    // Anki's "current" state, as rslib's current_card_state() derives it from the card.
    const cur = row.current;
    current.n++;
    let curOk = cur.kind === card.type;
    if (cur.stability != null) curOk &&= rel(card.stability!, cur.stability) < S_D_TOL && rel(card.difficulty!, cur.difficulty!) < S_D_TOL;
    else curOk &&= card.stability == null;
    if (cur.kind === "review") {
      // Anki: elapsed_days = interval - (min(due, today) - today); not the FSRS elapsed time.
      const ankiElapsed = Math.max(0, card.intervalDays - (Math.min(card.dueDay!, today) - today));
      curOk &&= cur.scheduled_days === card.intervalDays && cur.elapsed_days === ankiElapsed && cur.lapses === card.lapses;
      if (card.dueDay! <= today) {
        current.dueReviews++;
        if (cur.elapsed_days === elapsedDays(card, ctx)) current.elapsedAgree++;
        else if (current.fsrsElapsedVsAnkiCurrent.length < 10)
          current.fsrsElapsedVsAnkiCurrent.push(`${card.id} anki=${cur.elapsed_days} ours=${elapsedDays(card, ctx)} ivl=${card.intervalDays} due=${card.dueDay}`);
      } else {
        current.notDue++;
        if (cur.elapsed_days === card.intervalDays) current.notDueElapsedIsIvl++;
      }
    } else {
      const steps = cur.kind === "relearning" ? cfg.relearnSteps : cfg.learnSteps;
      curOk &&= cur.remaining_steps === steps.length - card.step && cur.scheduled_secs === steps[card.step] * 60;
      if (cur.kind === "relearning") curOk &&= cur.review_days === card.intervalDays && cur.lapses === card.lapses;
    }
    if (curOk) current.ok++;
    else if (fails.length < 40) fails.push(`${card.id} current ${JSON.stringify(cur)} vs ${JSON.stringify(card)}`);

    const outs = Object.fromEntries(GRADES.map((g) => [g, answer(card, g, cfg, ctx)])) as Record<Grade, ReturnType<typeof answer>>;
    for (const g of GRADES) {
      const a = row[NAMES[g]];
      const o = outs[g];
      const t = per[g];
      t.n++;
      const why: string[] = [];
      if (o.card.type === a.kind) t.kind++;
      else why.push(`kind ${o.card.type}≠${a.kind}`);
      if (rel(o.card.stability!, a.stability!) < S_D_TOL && rel(o.card.difficulty!, a.difficulty!) < S_D_TOL) t.sd++;
      else why.push(`S ${o.card.stability}/${a.stability} D ${o.card.difficulty}/${a.difficulty}`);
      t.maxRel = Math.max(t.maxRel, rel(o.card.stability!, a.stability!), rel(o.card.difficulty!, a.difficulty!));
      if (o.card.stability === a.stability && o.card.difficulty === a.difficulty) t.sdBits++;
      if ((a.lapses ?? card.lapses) === o.card.lapses) t.lapses++;
      else why.push(`lapses ${o.card.lapses}≠${a.lapses}`);

      if (a.kind === "review") {
        const ours = o.card.intervalDays;
        if (ours === a.scheduled_days) t.exact++;
        else if (inexact.length < 60) inexact.push(`${card.id} ${card.type} ${NAMES[g]}: ours ${ours} anki ${a.scheduled_days} formula ${a.formula_days} ourS ${o.card.stability} ankiS ${a.stability} prevIvl ${card.intervalDays}`);
        // Tolerance independent of our RNG: inside Anki's fuzz range (±1 day for f32 rounding),
        // and the same Hard < Good < Easy / no-shrink constraints Anki applies.
        const [lo, hi] = a.fuzz_bounds!;
        let ok = ours >= Math.min(lo, a.scheduled_days!) - 1 && ours <= Math.max(hi, a.scheduled_days!) + 1;
        if (card.type === "review" && g > 1) {
          if (g > 2) ok &&= ours > outs[(g - 1) as Grade].card.intervalDays;
          const rounded = Math.round(a.formula_days!);
          const [, upper] = fuzzBounds(a.formula_days!, 1, cfg.maxInterval);
          if (rounded > card.intervalDays) ok &&= ours > card.intervalDays;
          else if (card.intervalDays <= upper) ok &&= ours >= card.intervalDays;
        }
        if (card.type !== "review" && g === 4 && outs[3].card.type === "review") ok &&= ours > outs[3].card.intervalDays;
        if (ok) t.tolerant++;
        else why.push(`days ${ours} vs anki ${a.scheduled_days} bounds [${lo},${hi}] formula ${a.formula_days}`);
        if (o.card.dueDay !== today + ours) why.push(`dueDay ${o.card.dueDay}`);
      } else {
        const secs = o.display.value * 60;
        const delay = (o.card.dueAt! - ctx.now) / 1000;
        const okSecs = o.display.unit === "minutes" && secs === a.scheduled_secs && delay >= secs && delay <= secs + Math.min(secs * 0.25, 300);
        const steps = a.kind === "relearning" ? cfg.relearnSteps : cfg.learnSteps;
        const okStep = a.remaining_steps === steps.length - o.card.step;
        const okReview = a.kind !== "relearning" || a.review_days === o.card.intervalDays;
        if (okSecs && okStep && okReview) t.steps++;
        else why.push(`secs ${secs}/${a.scheduled_secs} delay ${delay} step ${o.card.step}/${a.remaining_steps} reviewDays ${o.card.intervalDays}/${a.review_days}`);
      }
      if (why.length && fails.length < 40) fails.push(`${card.id} ${card.type} ${NAMES[g]}: ${why.join("; ")}`);
    }
  }
  // Learning-step fuzz can't be checked against parity.jsonl (scheduled_secs is pre-fuzz), but Anki stored
  // due = answered_at + fuzzed secs, seeded with the reps count before that answer.
  const learnFuzz = { n: 0, ok: 0, off: [] as string[] };
  for (const c of cards.values()) {
    if ((c.type !== "learning" && c.type !== "relearning") || c.last_review_at == null || c.due_at == null) continue;
    const cfg = configs.get(decks.get(c.deck_id as string)!.config_id as string)!;
    const steps = c.type === "learning" ? cfg.learnSteps : cfg.relearnSteps;
    const actual = ((c.due_at as number) - (c.last_review_at as number)) / 1000;
    learnFuzz.n++;
    if (actual === learningFuzzSecs(c.id as string, (c.reps as number) - 1, steps[c.step as number] * 60)) learnFuzz.ok++;
    else learnFuzz.off.push(`${c.id} stored delay ${actual}s`);
  }
  return { rows, per, fails, inexact, current, learnFuzz };
}

describe.skipIf(!present)("scheduling parity with Anki", () => {
  const r = present ? run() : null!;
  const pct = (a: number, b: number) => (b ? ((100 * a) / b).toFixed(2) + "%" : "n/a");

  it("reports per-grade pass rates", () => {
    const lines = GRADES.map((g) => {
      const t = r.per[g];
      const reviewN = r.rows.filter((row) => row[NAMES[g]].kind === "review").length;
      return `${NAMES[g].padEnd(5)} n=${t.n} kind ${pct(t.kind, t.n)} S/D ${pct(t.sd, t.n)} (f32-identical ${pct(t.sdBits, t.n)}, max rel err ${t.maxRel.toExponential(1)}) lapses ${pct(t.lapses, t.n)} ` +
        `days exact ${t.exact}/${reviewN} (${pct(t.exact, reviewN)}) in-tolerance ${pct(t.tolerant, reviewN)} steps ${t.steps}/${t.n - reviewN}`;
    });
    const c = r.current;
    lines.push(
      `current: ${c.ok}/${c.n} match; due reviews: Anki elapsed_days = our elapsedDays() for ${c.elapsedAgree}/${c.dueReviews}; ` +
        `not-due reviews report elapsed_days = interval for ${c.notDueElapsedIsIvl}/${c.notDue}`,
    );
    lines.push(`learning-step fuzz reproduces Anki's stored due for ${r.learnFuzz.ok}/${r.learnFuzz.n} (re)learning cards; off: ${r.learnFuzz.off.join(", ") || "none"}`);
    console.log(["", ...lines, ...(r.fails.length ? ["first mismatches:", ...r.fails] : []), ...c.fsrsElapsedVsAnkiCurrent, ...r.inexact].join("\n"));
    expect(r.rows.length).toBeGreaterThan(0);
  });

  for (const g of GRADES) {
    it(`${NAMES[g]}: kind, S/D and lapses match Anki on every card`, () => {
      const t = r.per[g];
      expect(t.kind).toBe(t.n);
      expect(t.sd).toBe(t.n);
      expect(t.lapses).toBe(t.n);
    });
    it(`${NAMES[g]}: intervals and steps match Anki`, () => {
      const t = r.per[g];
      const reviewN = r.rows.filter((row) => row[NAMES[g]].kind === "review").length;
      expect(t.steps).toBe(t.n - reviewN);
      if (!reviewN) return;
      expect(t.tolerant / reviewN).toBeGreaterThanOrEqual(0.995);
      expect(t.exact / reviewN).toBeGreaterThanOrEqual(0.995);
    });
  }

  it("learning-step fuzz matches Anki", () => {
    expect(r.learnFuzz.ok / r.learnFuzz.n).toBeGreaterThanOrEqual(0.95);
  });

  it("current state agrees with the imported card", () => {
    expect(r.current.ok).toBe(r.current.n);
  });
});
