import { describe, expect, it } from "vitest";
import { lengthWithHelp, visibleSegments, type HelpSegment, type HelpTrack } from "../../src/lib/contract";
import { ageLabel, lastChoiceWins, channelColour, channelLine, channelInitial, clock, cueAt, dueSegment, feedChips, feedUrl, HELP_LEVEL, loadFeedKind, markWords, SPEEDS, scrubTicks, summarySource, timeline, trackPosition, upNext, lineScrollTarget, startClip, WatchedBuffer, watchedFraction, youtubeUrl, type ClipMedia } from "../../web/src/watch";
import type { VideoSummary } from "../../src/lib/contract";

const seg = (id: string, at: number, level: 1 | 2 | 3, duration_s = 5, replay: HelpSegment["replay"] = null): HelpSegment => ({
  id,
  kind: replay ? "replay" : at === 0 ? "primer" : "next",
  at,
  level,
  title: id,
  body_html: "",
  keywords: [],
  image_key: null,
  narration_key: null,
  duration_s,
  replay,
});
// primer at 0 (level 1), next at 10 (level 2), a replay of 10–14 at 0.5 at 20 (level 3).
const track: HelpTrack = { segments: [seg("c", 20, 3, 0, { start: 10, end: 14, rate: 0.5 }), seg("a", 0, 1), seg("b", 10, 2)] };

describe("help levels", () => {
  it("shows more segments the more help is asked for, none at なし", () => {
    expect(visibleSegments(track, 3).map((s) => s.id)).toEqual(["a", "b", "c"]);
    expect(visibleSegments(track, 2).map((s) => s.id)).toEqual(["a", "b"]);
    expect(visibleSegments(track, 0)).toEqual([]);
    expect(lengthWithHelp(30, track, 3)).toBe(30 + 5 + 5 + 8);
    expect(lengthWithHelp(30, track, 0)).toBe(30);
  });
  it("plays one fixed amount of help: levels 1 and 2, never 3", () => {
    expect(HELP_LEVEL).toBe(2);
    expect(visibleSegments(track, HELP_LEVEL).map((s) => s.id)).toEqual(["a", "b"]);
  });
  it("offers 0.5× to 2× in 0.25 steps", () => {
    expect([...SPEEDS]).toEqual([0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]);
  });
});

describe("timeline", () => {
  it("interleaves source stretches and segments", () => {
    expect(timeline(30, track, 3)).toEqual([
      { kind: "primer", len: 5, id: "a" },
      { kind: "src", len: 10 },
      { kind: "next", len: 5, id: "b" },
      { kind: "src", len: 10 },
      { kind: "replay", len: 8, id: "c" },
      { kind: "src", len: 10 },
    ]);
    expect(timeline(30, track, 0)).toEqual([{ kind: "src", len: 30 }]);
  });
  it("places the marker by source time plus segments passed", () => {
    expect(trackPosition(30, track, 2, 0)).toBe(0);
    expect(trackPosition(30, track, 2, 0, "a", 2.5)).toBeCloseTo(2.5 / 40);
    expect(trackPosition(30, track, 2, 15)).toBeCloseTo((15 + 10) / 40);
    expect(trackPosition(30, track, 2, 30)).toBe(1);
  });
});

describe("scrubTicks", () => {
  it("places each visible segment on the source scrubber", () => {
    expect(scrubTicks(40, track, HELP_LEVEL)).toEqual([
      { id: "a", kind: "primer", at: 0 },
      { id: "b", kind: "next", at: 0.25 },
    ]);
    expect(scrubTicks(0, track, HELP_LEVEL)).toEqual([]);
  });
});

const vs = (id: string, o: Partial<VideoSummary> = {}): VideoSummary => ({
  id,
  kind: "hybrid",
  youtubeId: id,
  sourceLang: "ja",
  sourceTitle: null,
  sourceChannel: null,
  narrator: null,
  title: id,
  channel: "ちゃんねる",
  durationS: 100,
  domain: "",
  coverage: 80,
  speed: "",
  speakers: 1,
  difficulty: "easy",
  thumbUrl: null,
  createdAt: 0,
  today: false,
  helpS: { "3": 0, "2": 0 },
  cardsReady: 0,
  cardsAdded: 0,
  positionS: 0,
  maxPositionS: 0,
  watchedS: 0,
  completedAt: null,
  rating: null,
  stars: null,
  expiresAt: 0,
  expired: false,
  ...o,
});

describe("feed", () => {
  const feed = [vs("a", { today: true, domain: "仕事" }), vs("b", { completedAt: 5, domain: "旅行" }), vs("c", { domain: "仕事" })];
  it("offers Today · N · one chip per domain (no Unwatched: Home is unwatched only) from the server's facets (after the kind chips)", () => {
    expect(feedChips({ today: 1, domains: ["仕事", "旅行"] }).map((c) => [c.key, c.label, c.n])).toEqual([
      ["today", "Today", 1],
      ["domain:仕事", "仕事", undefined],
      ["domain:旅行", "旅行", undefined],
    ]);
  });
  it("Mark watched / unwatched: one request at a time, the last tap wins, a failure reverts to what was saved", async () => {
    const sent: boolean[] = [];
    const settled: [boolean, boolean][] = [];
    let release: (ok: boolean) => void = () => {};
    const s = lastChoiceWins<null>(
      false,
      (on) => {
        sent.push(on);
        return new Promise((r) => (release = r));
      },
      (state, ok) => void settled.push([state, ok]),
    );
    const tick = () => new Promise((r) => setTimeout(r, 0));
    s.set(true, null); // Mark watched: the request goes.
    s.set(false, null); // Undo while it is out: nothing more is sent yet.
    s.set(true, null);
    s.set(false, null);
    expect(sent).toEqual([true]);
    release(true);
    await tick();
    // Once it lands, the latest choice (unwatched) goes, alone.
    expect(sent).toEqual([true, false]);
    expect(settled).toEqual([]);
    release(true);
    await tick();
    expect(settled).toEqual([[false, true]]);
    // Choosing what is already saved sends nothing.
    s.set(false, null);
    await tick();
    expect(sent).toHaveLength(2);
    // A failure settles back to the saved state.
    s.set(true, null);
    release(false);
    await tick();
    expect(settled.at(-1)).toEqual([false, false]);
  });
  it("shows a summary's source line in place of the channel", () => {
    expect(channelLine(vs("s", { kind: "summary", sourceTitle: "How X works", sourceLang: "en" }))).toBe("Summary · from How X works (EN)");
    expect(channelLine(vs("h"))).toBe("ちゃんねる");
  });
  it("lists Up next without the current video or watched ones", () => {
    expect(upNext(feed, "a").map((v) => v.id)).toEqual(["c"]);
  });
  it("derives the avatar and the progress bar", () => {
    expect(channelInitial(" 𠮷野家ch")).toBe("𠮷");
    expect(channelColour("ちゃんねるKOJI")).toBe(channelColour("ちゃんねるKOJI"));
    expect(channelColour("x")).toMatch(/^var\(--/);
    expect(watchedFraction(vs("p", { maxPositionS: 25 }))).toBe(0.25);
    expect(watchedFraction(vs("p", { maxPositionS: 25, completedAt: 1 }))).toBe(1);
  });
  it("labels the age by calendar day", () => {
    const now = new Date(2026, 10, 22, 9).getTime();
    expect(ageLabel(new Date(2026, 10, 22, 1).getTime(), now)).toBe("today");
    expect(ageLabel(new Date(2026, 10, 21, 23).getTime(), now)).toBe("yesterday");
    expect(ageLabel(new Date(2026, 10, 19, 12).getTime(), now)).toBe("3 days ago");
  });
});

describe("dueSegment", () => {
  it("fires each reached segment once, and skips ones seeked past", () => {
    const shown = new Set<string>();
    expect(dueSegment(track, 3, 0, 0, shown)?.id).toBe("a");
    shown.add("a");
    expect(dueSegment(track, 3, 9.9, 0, shown)).toBeNull();
    expect(dueSegment(track, 3, 10, 0, shown)?.id).toBe("b");
    // Seeked to 15: b (at 10) is behind the arm point, c fires at 20.
    expect(dueSegment(track, 3, 16, 15, new Set(["a"]))).toBeNull();
    expect(dueSegment(track, 3, 20, 15, new Set(["a"]))?.id).toBe("c");
    expect(dueSegment(track, 0, 20, 0, new Set())).toBeNull();
  });
});

describe("transcript", () => {
  const cues = [0, 4, 9, 15].map((start, i) => ({ i, start, end: start + 3, text: "", speaker: null }));
  it("finds the cue playing", () => {
    expect(cueAt(cues, -1)).toBe(-1);
    expect(cueAt(cues, 0)).toBe(0);
    expect(cueAt(cues, 8.99)).toBe(2);
    expect(cueAt(cues, 100)).toBe(3);
    expect(cueAt([], 3)).toBe(-1);
  });
  it("marks staged words, longest first", () => {
    expect(markWords("決算書と決算", ["決算", "決算書"])).toEqual([
      ["決算書", true],
      ["と", false],
      ["決算", true],
    ]);
    expect(markWords("a.b", [])).toEqual([["a.b", false]]);
    expect(markWords("1+1", ["+"])).toEqual([
      ["1", false],
      ["+", true],
      ["1", false],
    ]);
  });
  it("formats clocks", () => {
    expect(clock(75)).toBe("1:15");
    expect(clock(3725)).toBe("1:02:05");
    expect(clock(-3)).toBe("0:00");
  });
});

describe("WatchedBuffer", () => {
  it("keeps the seconds when a progress POST fails, and never sends them twice", async () => {
    const b = new WatchedBuffer();
    b.add(10);
    expect(await b.flush(async () => false)).toBe(false); // e.g. a 503
    expect(b.pending).toBe(10);
    expect(
      await b.flush(async () => {
        throw new Error("offline");
      }),
    ).toBe(false);
    expect(b.pending).toBe(10);
    const sent: number[] = [];
    // Seconds added while a POST is in flight go with the next one, not this one.
    const p = b.flush(async (d) => (sent.push(d), b.add(3), true));
    expect(await p).toBe(true);
    expect(sent).toEqual([10]);
    expect(b.pending).toBe(3);
    // Over the server's per-POST cap: sent in parts.
    b.add(200);
    await b.flush(async (d) => (sent.push(d), true), 120);
    expect(sent.at(-1)).toBe(120);
    expect(b.pending).toBe(83);
  });
});

describe("lineScrollTarget", () => {
  // A 440 px pane whose top is 340 px down the page (as at 390×844), scrolled 0.
  const box = { top: 340 };
  it("leaves a visible line alone", () => {
    expect(lineScrollTarget(box, { top: 400, height: 40 }, 0, 440)).toBeNull();
  });
  it("brings a line below the pane up to 30% down, measured from the pane (not the page)", () => {
    // The line is 900 px into the content: its rect top is 340 + 900.
    expect(lineScrollTarget(box, { top: 1240, height: 40 }, 0, 440)).toBe(900 - 132);
  });
  it("works after a hand scroll, and for a line above the view", () => {
    // Scrolled to 1000; the line at content 300 is above the view (rect top 340 + 300 - 1000).
    expect(lineScrollTarget(box, { top: -360, height: 40 }, 1000, 440)).toBe(168);
    expect(lineScrollTarget(box, { top: 400, height: 40 }, 1000, 440)).toBeNull();
  });
});

describe("startClip", () => {
  // A fake media element. play() logs at once and settles like a real one: when metadata is in (`load()`), or with
  // the error of `fail()` / `deny()`. A seek lands on `settle()`. `t0` is where the load puts it (the #t= fragment).
  const fake = (readyState = 0, t0 = 0) => {
    const on = new Map<string, Set<() => void>>();
    const fire = (e: string) => [...(on.get(e) ?? [])].forEach((f) => f());
    const log: string[] = [];
    const pending: [() => void, (e: Error) => void][] = [];
    let t = readyState >= 1 ? t0 : 0;
    const m: ClipMedia & { load(): void; settle(): void; fail(): void; deny(): void; log: string[] } = {
      readyState,
      seeking: false,
      error: null,
      log,
      get currentTime() {
        return t;
      },
      set currentTime(v: number) {
        if (this.readyState < 1) log.push("seek-before-metadata");
        t = v;
        this.seeking = true;
        log.push(`seek ${v}`);
      },
      play() {
        log.push(`play at ${t}`);
        if (this.readyState >= 1) return Promise.resolve();
        return new Promise<void>((res, rej) => void pending.push([res, rej]));
      },
      addEventListener: (e, f) => void on.set(e, (on.get(e) ?? new Set()).add(f)),
      removeEventListener: (e, f) => void on.get(e)?.delete(f),
      load() {
        this.readyState = 3;
        t = t0;
        fire("loadedmetadata");
        pending.splice(0).forEach(([res]) => res());
      },
      settle() {
        this.seeking = false;
        fire("seeked");
      },
      fail() {
        this.error = { code: 4 };
        fire("error");
        pending.splice(0).forEach(([, rej]) => rej(Object.assign(new Error("unsupported"), { name: "NotSupportedError" })));
      },
      deny() {
        pending.splice(0).forEach(([, rej]) => rej(Object.assign(new Error("gesture"), { name: "NotAllowedError" })));
      },
    };
    return m;
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it("calls play() synchronously, inside the tap, even before metadata", () => {
    const m = fake();
    void startClip(m, 15);
    expect(m.log).toEqual(["play at 0"]);
  });

  it("before metadata: plays, then seeks to the start when the load didn't put it there", async () => {
    const m = fake();
    const p = startClip(m, 15);
    m.load();
    await tick();
    expect(m.log).toEqual(["play at 0", "seek 15"]);
    m.settle();
    await p;
    expect(m.log).not.toContain("seek-before-metadata");
  });

  it("before metadata: no extra seek when the #t= fragment already put it at the start", async () => {
    const m = fake(0, 15);
    const p = startClip(m, 15);
    m.load();
    await p;
    expect(m.log).toEqual(["play at 0"]);
  });

  it("reuses a loaded element: seeks, then plays, both inside the tap", async () => {
    const m = fake(4, 8);
    const p = startClip(m, 27);
    expect(m.log).toEqual(["seek 27", "play at 27"]);
    await p;
  });

  it("rejects on a media error instead of hanging", async () => {
    const m = fake();
    const p = startClip(m, 8);
    m.fail();
    await expect(p).rejects.toThrow("media error 4");
  });

  it("rejects a gesture refusal at once", async () => {
    const m = fake();
    const p = startClip(m, 8);
    m.deny();
    await expect(p).rejects.toMatchObject({ name: "NotAllowedError" });
  });

  it("times out when nothing loads", async () => {
    await expect(startClip(fake(), 8, 20)).rejects.toThrow("timed out");
  });
});

describe("kinds", () => {
  it("the feed's chips: all fetches every kind, the others ?kind=; no localStorage means all", () => {
    expect(feedUrl("all")).toBe("/api/videos");
    expect(feedUrl("summary")).toBe("/api/videos?kind=summary");
    // The filter chips are asked of the server too.
    expect(feedUrl("all", "unwatched")).toBe("/api/videos?filter=unwatched");
    expect(feedUrl("hybrid", "domain:車・お金")).toBe(`/api/videos?kind=hybrid&filter=${encodeURIComponent("domain:車・お金")}`);
    expect(feedUrl("hybrid")).toBe("/api/videos?kind=hybrid");
    expect(loadFeedKind()).toBe("all");
  });
  it("a summary names its source under the title; a hybrid shows nothing extra", () => {
    expect(summarySource({ kind: "summary", sourceTitle: "Proton just launched…", sourceLang: "en" })).toBe("Summary · from Proton just launched… (EN)");
    expect(summarySource({ kind: "summary", sourceTitle: null, sourceLang: "en" })).toBe("Summary · EN");
    expect(summarySource({ kind: "hybrid", sourceTitle: null, sourceLang: "ja" })).toBeNull();
    expect(youtubeUrl("abcDEF12345")).toBe("https://www.youtube.com/watch?v=abcDEF12345");
  });
});
