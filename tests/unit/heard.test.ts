import { describe, expect, it } from "vitest";
import { coveredShare, joinPlays, MAX_SPAN_MS, mergeRanges, SpanRecorder, type HeardSource, type HeardSpan } from "@/lib/heard";

const CH1: HeardSource = { kind: "book", item: "1", part: "10" };
const CH2: HeardSource = { kind: "book", item: "1", part: "11" };

/** Plays a script against a fake clock, reading the position every 250 ms, and returns the spans as the server would
 *  end up with them (the last version of each id). */
function rig() {
  const spans = new Map<string, HeardSpan>();
  let n = 0;
  let at = 1_000_000;
  let pos = 0;
  const r = new SpanRecorder(() => `span-${++n}`, (s) => spans.set(s.id, s));
  return {
    r,
    play(ms: number, rate = 1, src = CH1, every = 250) {
      r.tick(src, pos, rate, at);
      for (let t = every; t <= ms; t += every) {
        at += every;
        pos += every * rate;
        r.tick(src, pos, rate, at);
      }
    },
    stop: () => r.stop(pos, at),
    wait: (ms: number) => void (at += ms),
    jump: (to: number) => void (pos = to),
    all: () => [...spans.values()],
    plays: () => joinPlays([...spans.values()]).map((p) => [p.fromMs, p.toMs, p.rate]),
  };
}

describe("SpanRecorder", () => {
  it("records exactly what played, not the pauses or the parts skipped over", () => {
    const x = rig();
    x.play(10_000);
    x.stop();
    x.wait(600_000);
    x.play(5_000);
    x.stop();
    x.jump(60_000);
    x.play(3_000);
    x.stop();
    expect(x.plays()).toEqual([[0, 10_000, 1], [10_000, 15_000, 1], [60_000, 63_000, 1]]);
  });
  it("sees an unannounced skip forward and a replay", () => {
    const x = rig();
    x.play(10_000);
    x.jump(30_000);
    x.play(2_000);
    x.jump(5_000);
    x.play(4_000);
    x.stop();
    expect(x.plays()).toEqual([[0, 10_000, 1], [30_000, 32_000, 1], [5_000, 9_000, 1]]);
  });
  it("keeps one stretch when readings are rare (a locked phone) or playback stalls", () => {
    const x = rig();
    x.play(40_000, 1.5, CH1, 10_000);
    x.wait(8_000); // buffering: the clock runs, the position does not
    x.play(2_000, 1.5);
    x.stop();
    expect(x.plays()).toEqual([[0, 63_000, 1.5]]);
  });
  it("cuts long listening into short spans that join back without a hole", () => {
    const x = rig();
    x.play(10 * 60_000);
    x.stop();
    expect(x.all().length).toBeGreaterThanOrEqual(10);
    expect(Math.max(...x.all().map((s) => s.endedAt - s.startedAt))).toBeLessThanOrEqual(MAX_SPAN_MS);
    expect(x.plays()).toEqual([[0, 600_000, 1]]);
  });
  it("splits at a speed change without losing the time around it", () => {
    const x = rig();
    x.play(5_000, 1);
    x.play(4_000, 1.25);
    x.stop();
    expect(x.plays()).toEqual([[0, 5_000, 1], [5_000, 10_000, 1.25]]);
  });
  it("never joins two chapters, and drops a brush of the scrubber", () => {
    const x = rig();
    x.play(5_000);
    x.jump(0);
    x.play(5_000, 1, CH2);
    x.jump(90_000);
    x.play(0, 1, CH2);
    x.stop();
    expect(x.all().map((s) => [s.part, s.fromMs, s.toMs])).toEqual([["10", 0, 5_000], ["11", 0, 5_000]]);
  });
  it("closes a span when the phone's clock jumps back", () => {
    const x = rig();
    x.play(5_000);
    x.wait(-3_600_000);
    x.play(5_000);
    x.stop();
    expect(x.all().every((s) => s.endedAt >= s.startedAt)).toBe(true);
    expect(mergeRanges(x.all())).toEqual([{ fromMs: 0, toMs: 10_000 }]);
  });
});

describe("portions", () => {
  it("unions ranges and measures a sentence's share once however often it was replayed", () => {
    const m = mergeRanges([{ fromMs: 5, toMs: 10 }, { fromMs: 0, toMs: 6 }, { fromMs: 20, toMs: 30 }, { fromMs: 0, toMs: 6 }]);
    expect(m).toEqual([{ fromMs: 0, toMs: 10 }, { fromMs: 20, toMs: 30 }]);
    expect(coveredShare({ startMs: 5, endMs: 25 }, m)).toBe(0.5);
    expect(coveredShare({ startMs: 12, endMs: 18 }, m)).toBe(0);
  });
});
