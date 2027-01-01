import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TakeMeta, UploadResult } from "../../web/src/shadow";

// The reviewer's inline Shadow (web/src/echo.ts) with the browser stubbed out: an <audio> element whose `ended` the
// test fires, a MediaRecorder that hands over one blob on stop, and getUserMedia. Uploads go to a fake uploader.
const audios: FakeAudio[] = [];
class FakeAudio extends EventTarget {
  preload = "";
  src = "";
  currentTime = 0;
  duration = 2; // a 2 s sentence
  error = null;
  played: string[] = [];
  paused = true;
  constructor() {
    super();
    audios.push(this);
  }
  getAttribute() {
    return this.src || null;
  }
  removeAttribute() {
    this.src = "";
  }
  load() {}
  pause() {
    this.paused = true;
  }
  play() {
    this.paused = false;
    this.played.push(this.src);
    return Promise.resolve();
  }
  end() {
    this.paused = true;
    this.dispatchEvent(new Event("ended"));
  }
}
class FakeRecorder {
  state: "inactive" | "recording" = "inactive";
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(
    _stream: unknown,
    readonly opts: { mimeType: string },
  ) {
    recorders.push(this);
  }
  get mimeType() {
    return this.opts.mimeType;
  }
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    // Like the browser: the data and the stop event come later, as tasks.
    setTimeout(() => {
      this.ondataavailable?.({ data: new Blob(["take-bytes"], { type: this.opts.mimeType }) });
      this.onstop?.();
    }, 0);
  }
}
let recorders: FakeRecorder[] = [];
const tracks = { stopped: 0 };
let micAnswer: () => Promise<unknown> = async () => ({ getTracks: () => [{ stop: () => tracks.stopped++ }] });

vi.stubGlobal("Audio", FakeAudio);
vi.stubGlobal("MediaRecorder", FakeRecorder);
vi.stubGlobal("navigator", { userAgent: "test", mediaDevices: { getUserMedia: () => micAnswer() } });
vi.stubGlobal("requestAnimationFrame", () => 0);
vi.stubGlobal("cancelAnimationFrame", () => {});
// The native waveform's fetch: answered, then decoding fails (no OfflineAudioContext in node): a flat lane.
vi.stubGlobal("fetch", async () => new Response("ID3"));

const { Echo, echoLimitMs, GAP_MS } = await import("../../web/src/echo");
const { tickToday, uploadBookTake } = await import("../../web/src/shadow-today");

let uploads: TakeMeta[] = [];
let uploadAnswer: (m: TakeMeta) => UploadResult | Promise<UploadResult> = (m) => ({ ok: true, id: `rec_${m.noteId}_${m.take}` });
let stops = 0;

function echo(mime: string | null = "audio/webm;codecs=opus") {
  const e = new Echo(
    () => {},
    () => stops++,
    async (_blob, m) => {
      uploads.push(m);
      return uploadAnswer(m);
    },
    mime,
  );
  e.setCard("1:c1", "n1", "/m/media/n1.mp3");
  return { e, el: audios[audios.length - 1] };
}
const flush = (ms = 1) => vi.advanceTimersByTimeAsync(ms);

/** Press Shadow, let the sentence end, and let the mic open: the echo is recording. */
async function toRecording(e: InstanceType<typeof Echo>, el: FakeAudio) {
  e.press();
  await flush();
  el.end();
  await flush(GAP_MS + 1);
}

beforeEach(() => {
  vi.useFakeTimers();
  audios.length = 0;
  recorders = [];
  uploads = [];
  stops = 0;
  tracks.stopped = 0;
  uploadAnswer = (m) => ({ ok: true, id: `rec_${m.noteId}_${m.take}` });
  micAnswer = async () => ({ getTracks: () => [{ stop: () => tracks.stopped++ }] });
});
afterEach(() => vi.useRealTimers());

describe("Echo", () => {
  it("opens the microphone immediately when asked, without the original lead-in", async () => {
    const saved = vi.fn();
    const e = new Echo(() => {}, () => {}, async () => ({ ok: true, id: "take" }), "audio/webm", { immediate: true, onSaved: saved });
    e.setCard("today-1", "n1", "/m/native.mp3");
    e.press();
    await flush();
    expect(e.phase).toBe("rec");
    expect(audios.at(-1)?.played).toEqual([]);
    e.stopTake();
    await flush();
    expect(saved).toHaveBeenCalledOnce();
    e.dispose();
  });

  it("plays only a book range and uses its length for the recording limit", async () => {
    const posts: string[] = [];
    vi.stubGlobal("fetch", async (path: string) => { posts.push(path); return Response.json({ recording: { id: "book-take" } }); });
    const e = new Echo(() => {}, () => {}, (blob, meta) => uploadBookTake(blob, 47, meta.durationMs), "audio/webm", { immediate: true });
    e.setCard("today-book", "book:1", "/api/listen/audio/4", { from: 10000, to: 15000 });
    const el = audios.at(-1)!;
    e.toggleNative();
    expect(el.played).toEqual(["/api/listen/audio/4#t=10.000"]);
    el.currentTime = 15;
    el.dispatchEvent(new Event("timeupdate"));
    expect(e.playing).toBeNull();
    expect(el.paused).toBe(true);
    e.press();
    await flush();
    await flush(echoLimitMs(5000) + 2000 - 10); // 2 s more: it starts at the tap
    expect(e.phase).toBe("rec");
    await flush(20);
    expect(e.phase).toBe("idle");
    expect(posts).toEqual(["/api/listen/shadowing"]);
    expect(e.takes[0].id).toBe("book-take");
    e.dispose();
  });

  it("reports a take that could not be saved after its screen closed, and saves it on a later retry", async () => {
    let up = false;
    const failed: import("../../web/src/echo").EchoTake[] = [], saved: import("../../web/src/echo").EchoTake[] = [];
    const e = new Echo(() => {}, () => {}, async () => (up ? { ok: true, id: "r1" } : { ok: false, status: null }), "audio/webm", { immediate: true, onFailed: (t) => failed.push(t), onSaved: (t) => saved.push(t) });
    e.setCard("today-1", "n1", "/m/n1.mp3");
    e.press();
    await flush();
    e.dispose();
    await flush(5000);
    expect([failed.length, saved.length]).toEqual([1, 0]);
    up = true;
    e.retry(failed[0]);
    await flush();
    expect(saved).toEqual(failed);
  });

  it("saves and reports a take when the practise screen closes during recording", async () => {
    const saved = vi.fn();
    const ticks: string[] = [];
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => { if (init?.method === "PUT") ticks.push(path); return Response.json({ ok: true }); });
    const e = new Echo(() => {}, () => {}, async () => ({ ok: true, id: "take-after-close" }), "audio/webm", { immediate: true, onSaved: (take) => { saved(take); void tickToday(2); } });
    e.setCard("today-2", "n2", "/m/native.mp3");
    e.press();
    await flush();
    e.dispose();
    await flush();
    expect(saved).toHaveBeenCalledWith(expect.objectContaining({ noteId: "n2", id: "take-after-close", state: "saved" }));
    expect(ticks).toEqual(["/api/shadow/today/2"]);
  });

  it("gives the echo the sentence's length ×1.4, and at least 2.5 s", () => {
    expect(echoLimitMs(2000)).toBe(2800);
    expect(echoLimitMs(5000)).toBe(7000);
    expect(echoLimitMs(500)).toBe(2500);
  });

  it("plays the sentence, then records the echo, stops it after ×1.4 and saves it as a review take", async () => {
    const { e, el } = echo();
    e.press();
    expect(e.phase).toBe("listen");
    expect(stops).toBe(1); // the reviewer's own audio stopped
    expect(el.played).toEqual(["/m/media/n1.mp3"]);
    expect(recorders).toHaveLength(0); // no mic while the sentence plays
    await flush();
    el.end();
    expect(e.phase).toBe("listen");
    await flush(GAP_MS + 1);
    expect(e.phase).toBe("rec");
    expect(recorders[0].state).toBe("recording");
    expect(recorders[0].mimeType).toBe("audio/webm;codecs=opus");

    await flush(echoLimitMs(2000) - 10);
    expect(e.phase).toBe("rec"); // not before the limit
    await flush(20);
    expect(e.phase).toBe("idle");
    expect(recorders[0].state).toBe("inactive");
    expect(tracks.stopped).toBe(1); // the mic is closed after the take
    expect(e.takes.map((t) => [t.n, t.state, t.id])).toEqual([[1, "saved", "rec_n1_1"]]);
    expect(e.sel).toBe(1);
    expect(uploads).toEqual([{ noteId: "n1", durationMs: expect.any(Number), take: 1, speed: 1, mode: "repeat", source: "review" }]);
    expect(e.pendingCount).toBe(0);
  });

  it("starts recording at once when pressed during the sentence, and stops on the next press", async () => {
    const { e } = echo();
    e.press();
    await flush();
    e.press(); // during the sentence: speak now
    await flush();
    expect(e.phase).toBe("rec");
    e.press(); // stop
    await flush();
    expect(e.phase).toBe("idle");
    expect(e.takes).toHaveLength(1);
  });

  it("records another take with Again and switches between this card's takes", async () => {
    const { e, el } = echo();
    await toRecording(e, el);
    e.press();
    await flush();
    await toRecording(e, el);
    e.press();
    await flush();
    expect(e.takes.map((t) => t.n)).toEqual([1, 2]);
    expect(e.sel).toBe(2);
    expect(uploads.map((u) => u.take)).toEqual([1, 2]);
    e.pick(1);
    expect(e.selected?.n).toBe(1);
    e.pick(9);
    expect(e.selected?.n).toBe(1);
  });

  it("plays native, then the selected take (b)", async () => {
    const { e, el } = echo();
    await toRecording(e, el);
    e.press();
    await flush();
    el.played = [];
    e.both();
    expect(e.playing).toBe("native");
    el.end();
    expect(e.playing).toBe(1);
    expect(el.played).toEqual(["/m/media/n1.mp3", e.takes[0].url]);
    el.end();
    expect(e.playing).toBeNull();
  });

  it("says so when the mic is blocked, and records nothing", async () => {
    micAnswer = async () => {
      throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
    };
    const { e, el } = echo();
    await toRecording(e, el);
    expect(e.phase).toBe("idle");
    expect(e.error).toMatch(/^Microphone blocked/);
    expect(recorders).toHaveLength(0);
    expect(uploads).toHaveLength(0);
  });

  it("says so in a browser that can't record, without playing anything", () => {
    const { e, el } = echo(null);
    e.press();
    expect(e.phase).toBe("idle");
    expect(e.error).toMatch(/can't record/);
    expect(el.played).toEqual([]);
  });

  it("keeps a take still recording when the card is answered, saved against that card's note", async () => {
    const { e, el } = echo();
    await toRecording(e, el);
    e.interrupt(); // Pass, Fail, Replay
    e.setCard("2:c2", "n2", "/m/media/n2.mp3");
    await flush();
    expect(uploads.map((u) => [u.noteId, u.take])).toEqual([["n1", 1]]);
    expect(e.takes).toEqual([]); // the new card starts afresh
    expect(e.noteId).toBe("n2");
  });

  it("never opens the mic for a sentence cut short by another card", async () => {
    const { e, el } = echo();
    e.press();
    await flush();
    e.setCard("2:c2", "n2", "/m/media/n2.mp3");
    el.end();
    await flush(GAP_MS + 1);
    expect(e.phase).toBe("idle");
    expect(recorders).toHaveLength(0);
  });

  it("retries a failed upload, then offers Retry", async () => {
    let n = 0;
    uploadAnswer = () => (++n < 3 ? { ok: false, status: 503 } : { ok: false, status: null });
    const { e, el } = echo();
    await toRecording(e, el);
    e.press();
    await flush();
    expect(e.takes[0].state).toBe("saving");
    expect(e.pendingCount).toBe(1);
    await flush(1000 + 3000 + 10);
    expect(uploads).toHaveLength(3);
    expect(e.takes[0]).toMatchObject({ state: "failed", error: "offline" });
    expect(e.pendingCount).toBe(0);
    uploadAnswer = () => ({ ok: true, id: "rec_late" });
    e.retry(e.takes[0]);
    await flush();
    expect(e.takes[0]).toMatchObject({ state: "saved", id: "rec_late" });
  });

  it("does not retry a take the server refuses", async () => {
    uploadAnswer = () => ({ ok: false, status: 415, error: "Body is not audio/webm audio" });
    const { e, el } = echo();
    await toRecording(e, el);
    e.press();
    await flush(5000);
    expect(uploads).toHaveLength(1);
    expect(e.takes[0]).toMatchObject({ state: "failed", error: "Body is not audio/webm audio" });
  });
});
