import { beforeEach, describe, expect, it, vi } from "vitest";

// The audiobook under a page with its own sound (web/src/listen/player.ts `hold`), with the browser stubbed out: one
// <audio> element, the Media Session's handlers (lock screen, headphones) and the API.
class FakeAudio extends EventTarget {
  paused = true;
  currentTime = 0;
  duration = 100;
  playbackRate = 1;
  setAttribute() {}
  removeAttribute() {}
  load() {}
  /** What the element does itself, whoever asks: also how the browser resumes it. */
  play() {
    this.paused = false;
    this.dispatchEvent(new Event("play"));
    return Promise.resolve();
  }
  pause() {
    if (this.paused) return;
    this.paused = true;
    this.dispatchEvent(new Event("pause"));
  }
}

let el: FakeAudio;
let remote: Record<string, (d: object) => void>;
let P: typeof import("../../web/src/listen/player");
const track = (id: number) => ({ id, index: id - 1, title: String(id), durationMs: 100_000 });
const answers: Record<string, unknown> = {
  "/api/listen/books/1": { book: { id: 1, title: "Book", author: null, coverUrl: null, tracks: [track(1), track(2)] } },
  "/api/listen/progress": { progress: null },
};
const flush = () => new Promise((r) => setTimeout(r, 0));
const loaded = () => el.dispatchEvent(new Event("loadedmetadata"));

beforeEach(async () => {
  vi.resetModules();
  el = new FakeAudio();
  remote = {};
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible", createElement: () => el, body: { appendChild() {} } }));
  vi.stubGlobal("addEventListener", () => {});
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("navigator", { mediaSession: { setActionHandler: (a: string, f: (d: object) => void) => (remote[a] = f), setPositionState() {} } });
  vi.stubGlobal("fetch", async (url: string) => Response.json(answers[String(url).split("?")[0]] ?? { trackId: 1, sentences: [], highlights: [], translations: {}, known: [] }));
  P = await import("../../web/src/listen/player");
});

describe("the audiobook while a page with its own sound is open", () => {
  const playing = async () => {
    await P.openBook(1, { autoplay: true });
    loaded();
    expect(el.paused).toBe(false);
  };

  it("stops, and stays stopped when the page is left, until Play", async () => {
    await playing();
    P.hold(true);
    expect(el.paused).toBe(true);
    P.hold(false);
    expect(el.paused).toBe(true);
    P.play();
    expect(el.paused).toBe(false);
  });

  it("is not started by the browser on return, the lock screen or headphones", async () => {
    await playing();
    P.hold(true);
    await el.play(); // the browser's own resume
    expect(el.paused).toBe(true);
    expect(P.getState().playing).toBe(false);
    remote.play({});
    remote.nexttrack({});
    await flush();
    loaded();
    expect(el.paused).toBe(true);
    expect(P.getState().track?.id).toBe(1); // their place is kept
  });

  it("does not start when it finishes loading there, nor after leaving", async () => {
    const opening = P.openBook(1, { autoplay: true });
    P.hold(true);
    await opening;
    loaded();
    expect(el.paused).toBe(true);
    P.hold(false);
    expect(el.paused).toBe(true);
  });

  it("the lock screen and the browser can resume it anywhere else", async () => {
    await playing();
    remote.pause({});
    expect(el.paused).toBe(true);
    remote.play({});
    expect(el.paused).toBe(false);
    el.pause(); // a phone call
    await el.play();
    expect(el.paused).toBe(false);
  });
});
