import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PassiveStop } from "@/lib/passive";

// The walk (web/src/listen/passive.ts) on the app's one audio element, with the browser stubbed out. What matters most:
// the next part starts inside `ended`, before the handler returns, or a locked iPhone goes silent.
class FakeAudio extends EventTarget {
  paused = true;
  ended = false;
  muted = false;
  seeking = false;
  error: object | null = null;
  currentTime = 0;
  duration = 500;
  playbackRate = 1;
  defaultPlaybackRate = 1;
  plays = 0;
  private url = "";
  get src() {
    return this.url;
  }
  set src(v: string) {
    this.url = v;
    this.currentTime = 0;
    this.error = null;
    this.paused = true;
  }
  setAttribute() {}
  removeAttribute() {
    this.url = "";
  }
  load() {}
  play() {
    this.plays++;
    this.paused = false;
    this.dispatchEvent(new Event("play"));
    this.dispatchEvent(new Event("playing"));
    return Promise.resolve();
  }
  pause() {
    if (this.paused) return;
    this.paused = true;
    this.dispatchEvent(new Event("pause"));
  }
  finish() {
    this.paused = true;
    this.dispatchEvent(new Event("ended"));
  }
  at(ms: number) {
    this.currentTime = ms / 1000;
    this.dispatchEvent(new Event("timeupdate"));
  }
}

const MIN = 60_000;
const stop = (id: number): PassiveStop => ({ id, kind: "book", item: String(id), part: `t${id}`, fromMs: 8 * MIN, toMs: 16 * MIN, title: `本${id}`, partTitle: "一 · 2 of 2", coverUrl: null, lastHeardAt: 0, dueAt: 0, repeats: 0, old: false });
let el: FakeAudio;
let remote: Record<string, ((d: object) => void) | null>;
let asked: string[];
let batches: PassiveStop[][];
let P: typeof import("../../web/src/listen/player");
let W: typeof import("../../web/src/listen/passive");
const flush = () => new Promise((r) => setTimeout(r, 5));

beforeEach(async () => {
  vi.resetModules();
  el = new FakeAudio();
  remote = {};
  asked = [];
  batches = [[1, 2, 3, 4, 5, 6].map(stop), [7, 8].map(stop)];
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible", createElement: () => el, body: { appendChild() {} } }));
  vi.stubGlobal("addEventListener", () => {});
  vi.stubGlobal("window", { setTimeout });
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("navigator", { onLine: true, userAgent: "iPhone", mediaSession: { setActionHandler: (a: string, f: ((d: object) => void) | null) => (remote[a] = f), setPositionState() {} } });
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(String(url));
    if (url.startsWith("/api/passive/next")) return Response.json({ stops: batches.shift() ?? [] });
    if (url.startsWith("/api/passive/audio")) return new Response("sound");
    if (url === "/api/passive/today") return Response.json({ passiveMs: 0, activeMs: 0, dayStart: 0, strip: [], parts: [] });
    if (url === "/api/listen/books/9") return Response.json({ book: { id: 9, title: "Book", author: null, coverUrl: null, tracks: [{ id: 1, title: "1", durationMs: 100_000 }] } });
    return Response.json({ progress: null, sentences: [] });
  });
  P = await import("../../web/src/listen/player");
  W = await import("../../web/src/listen/passive");
  await W.openRoad();
  W.start();
});

const states = () => W.getRoad().stops.map((s) => s.state);
const skips = () => asked.filter((a) => a.endsWith("/skip"));

describe("before leaving", () => {
  it("takes a stop out, and asks for more only once the server knows", async () => {
    W.finish();
    batches = [[1, 2, 3].map(stop), [stop(4)]];
    W.closeRoad();
    await flush();
    asked = [];
    await W.takeOut(W.getRoad().stops[1].key);
    await flush();
    expect(asked[0]).toBe("/api/passive/parts/2/skip");
    expect(asked[1]).toMatch(/next\?exclude=2%2C1%2C3/);
    expect(W.getRoad().stops.map((s) => s.id)).toEqual([1, 3, 4]);
  });
});

describe("a walk", () => {
  it("starts on one press and goes on by itself, inside `ended`", async () => {
    expect([el.src, el.paused]).toEqual(["/api/passive/audio/1", false]);
    el.at(6 * MIN); // the next one is fetched while this one plays
    await flush();
    expect(asked).toContain("/api/passive/audio/2");
    el.finish();
    // No waiting in between: already playing, from the phone.
    expect([el.src.startsWith("blob:"), el.paused, el.plays]).toEqual([true, false, 2]);
    expect(states().slice(0, 3)).toEqual(["heard", "now", "ahead"]);
    el.finish(); // not fetched in time: straight from the server
    expect([el.src, el.paused]).toEqual(["/api/passive/audio/3", false]);
    await flush();
    expect(W.getRoad().stops.map((s) => s.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(skips()).toEqual([]);
  });

  it("never ends: with nothing new it goes round again", async () => {
    for (let i = 0; i < 30; i++) {
      el.finish();
      await flush();
      expect(el.paused).toBe(false);
    }
  });

  it("plays on when everything was skipped faster than more could come", () => {
    for (let i = 0; i < 9; i++) {
      remote.nexttrack!({});
      expect(el.paused).toBe(false);
    }
    expect(W.getRoad().phase).toBe("walk");
  });

  it("Next on the earphones skips and tells the server; near the end it counts as heard", () => {
    expect([remote.seekforward, remote.seekbackward]).toEqual([null, null]);
    el.at(MIN);
    remote.nexttrack!({});
    expect([el.src, el.paused]).toEqual(["/api/passive/audio/2", false]);
    expect(skips()).toEqual(["/api/passive/parts/1/skip"]);
    for (let s = 0; s <= 7 * 60; s++) el.at(s * 1000);
    remote.nexttrack!({});
    expect(states().slice(0, 3)).toEqual(["skipped", "heard", "now"]);
    expect(skips()).toHaveLength(1);
    el.at(7 * MIN); // jumped there: not heard
    remote.nexttrack!({});
    expect(states()[2]).toBe("skipped");
  });

  it("carries on past a recording that is gone, but waits when it stops in the middle", () => {
    el.error = {};
    el.dispatchEvent(new Event("error"));
    expect([el.src, el.paused]).toEqual(["/api/passive/audio/2", false]);
    el.at(3 * MIN);
    el.error = {};
    el.dispatchEvent(new Event("error"));
    expect([el.src, el.paused]).toEqual(["/api/passive/audio/2", true]);
    P.play();
    el.dispatchEvent(new Event("loadedmetadata"));
    expect([el.src, el.currentTime, el.paused]).toEqual(["/api/passive/audio/2", 180, false]);
  });

  it("Finish shows the walk; a book opened meanwhile takes the player and its buttons back", async () => {
    el.finish();
    W.finish();
    expect(el.paused).toBe(true);
    expect(W.getRoad().phase).toBe("after");
    expect(W.getRoad().stops.map((s) => [s.id, s.state])).toEqual([[1, "heard"], [2, "ahead"]]);
    expect(P.getState().guest).toBeNull();
    expect(remote.nexttrack).toBeNull();
    expect(remote.seekforward).not.toBeNull();

    W.closeRoad();
    await flush();
    batches = [[stop(1), stop(2)]];
    await W.openRoad();
    W.start();
    expect(W.getRoad().phase).toBe("walk");
    await P.openBook(9, { autoplay: true });
    expect(W.getRoad().phase).toBe("after");
    expect(el.src).toBe("/api/listen/audio/1");
    expect(P.getState().book?.id).toBe(9);
  });
});
