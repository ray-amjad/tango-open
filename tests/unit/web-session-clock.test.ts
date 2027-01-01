import { describe, expect, it } from "vitest";
import { elapsed, extend, fmtClock, goalLine, MINUTE, newClock, pause, pausedLeft, progress, remaining, resumable, resume, snapshot, STALE_MS, timeUp, wholeMinutes, type Saved } from "../../web/src/sessionClock";

// The Daily session's clock: it counts only while running (the page pauses it when hidden), and the home's goal line.
const T = 1_800_000_000_000;

describe("session clock", () => {
  it("counts only while running: a hidden stretch adds nothing", () => {
    let c = resume(newClock(20), T);
    c = pause(c, T + 3 * MINUTE); // tab hidden after 3 min
    expect(elapsed(c, T + 60 * MINUTE)).toBe(3 * MINUTE); // an hour away counts nothing
    c = resume(c, T + 60 * MINUTE);
    expect(elapsed(c, T + 62 * MINUTE)).toBe(5 * MINUTE);
    expect(remaining(c, T + 62 * MINUTE)).toBe(15 * MINUTE);
    expect(progress(c, T + 62 * MINUTE)).toBe(0.25);
  });

  it("pause and resume are idempotent (visibilitychange and pagehide can both fire)", () => {
    const c = resume(newClock(10), T);
    expect(resume(c, T + 5000)).toBe(c);
    const p = pause(c, T + 4000);
    expect(pause(p, T + 9000)).toBe(p);
    expect(p.elapsedMs).toBe(4000);
  });

  it("is up at the length, never negative, and keeps counting the last card", () => {
    const c = resume(newClock(10), T);
    expect(timeUp(c, T + 10 * MINUTE - 1)).toBe(false);
    expect(timeUp(c, T + 10 * MINUTE)).toBe(true);
    expect(remaining(c, T + 12 * MINUTE)).toBe(0);
    expect(progress(c, T + 12 * MINUTE)).toBe(1);
    expect(elapsed(c, T + 12 * MINUTE)).toBe(12 * MINUTE); // the time finishing the last card is real study time
  });

  it("a clock running backwards (a bad device clock) counts nothing rather than less", () => {
    const c = resume(newClock(10), T);
    expect(elapsed(c, T - 5000)).toBe(0);
  });

  it("+5 min more gives five minutes from where the session stands", () => {
    const up = pause(resume(newClock(20), T), T + 21 * MINUTE); // finished the last card at 21:00
    const more = extend(up, T + 30 * MINUTE);
    expect(remaining(more, T)).toBe(5 * MINUTE);
    const early = pause(resume(newClock(20), T), T + 7 * MINUTE); // ended early at 7:00
    expect(pausedLeft(extend(early, T))).toBe(5 * MINUTE);
  });

  it("formats the countdown as m:ss, rounding up", () => {
    expect(fmtClock(7 * MINUTE + 22_000)).toBe("7:22");
    expect(fmtClock(7 * MINUTE + 21_001)).toBe("7:22");
    expect(fmtClock(20 * MINUTE)).toBe("20:00");
    expect(fmtClock(500)).toBe("0:01");
    expect(fmtClock(0)).toBe("0:00");
    expect(fmtClock(-3)).toBe("0:00");
  });
});

describe("goal line", () => {
  it("shows whole minutes against the goal and is met only at the goal", () => {
    expect(goalLine(12 * MINUTE + 59_000, 20 * MINUTE)).toEqual({ met: false, text: "12 / 20 min today", share: (12 * MINUTE + 59_000) / (20 * MINUTE) });
    expect(goalLine(20 * MINUTE - 1, 20 * MINUTE).met).toBe(false);
    expect(goalLine(20 * MINUTE, 20 * MINUTE)).toMatchObject({ met: true, text: "20 / 20 min today", share: 1 });
    expect(goalLine(45 * MINUTE, 20 * MINUTE).share).toBe(1);
    expect(wholeMinutes(-5)).toBe(0);
  });
});

describe("saved session", () => {
  const saved = (o: Partial<Saved> = {}): Saved => ({ id: "01J0000000000000000000000", clock: resume(newClock(20), T), cards: 4, startedAt: T, ended: false, ...o });

  it("a snapshot folds the time so far in and saves it paused", () => {
    const s = snapshot(saved(), T + 90_000);
    expect(s.clock).toEqual({ lengthMs: 20 * MINUTE, elapsedMs: 90_000, since: null });
  });

  it("resumes paused, so time away (editor, reload, evicted tab) never counts", () => {
    const s = resumable(snapshot(saved(), T + 90_000), T + 30 * MINUTE)!;
    expect(s.clock.since).toBeNull();
    expect(elapsed(s.clock, T + 30 * MINUTE)).toBe(90_000);
  });

  it("an ended, missing or stale session is not resumed; one whose time is up is (to finish its card)", () => {
    expect(resumable(null, T)).toBeNull();
    expect(resumable(saved({ ended: true }), T)).toBeNull();
    expect(resumable(saved(), T + STALE_MS + 1)).toBeNull();
    expect(resumable(snapshot(saved(), T + 25 * MINUTE), T + 26 * MINUTE)).not.toBeNull();
  });
});
