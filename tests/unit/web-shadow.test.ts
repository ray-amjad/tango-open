import { afterEach, describe, expect, it, vi } from "vitest";
import { baseType, foldLevels, isAppleWebKit, micFailure, MIME_CANDIDATES, nextTakeAfterDelete, peaks, permanentFailure, pickMime, playFailure, shadowHistoryPath, uploadTake } from "../../web/src/shadow";
import { lastMode, MODE_HOME, modeOf } from "../../web/src/components/Nav";

describe("shadow take helpers", () => {
  it("picks webm/opus first and falls back to mp4/aac (Safari)", () => {
    expect(pickMime(() => true)).toBe("audio/webm;codecs=opus");
    expect(pickMime((t) => t.startsWith("audio/mp4"))).toBe("audio/mp4;codecs=mp4a.40.2");
    expect(pickMime((t) => t === "audio/mp4")).toBe("audio/mp4");
    expect(pickMime(() => false)).toBeNull();
  });

  it("takes mp4/aac first on Apple WebKit, which claims webm but can't play its own webm takes", () => {
    expect(pickMime(() => true, true)).toBe("audio/mp4;codecs=mp4a.40.2");
    expect(pickMime((t) => t === "audio/mp4" || t.startsWith("audio/webm"), true)).toBe("audio/mp4");
    expect(pickMime((t) => t.startsWith("audio/webm"), true)).toBe("audio/webm;codecs=opus"); // no mp4: still records
    const ua = {
      iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1",
      iosChrome: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/141.0.0.0 Mobile/15E148 Safari/604.1",
      macSafari: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
      chrome: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
      android: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36",
      firefox: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:144.0) Gecko/20100101 Firefox/144.0",
    };
    expect(Object.fromEntries(Object.entries(ua).map(([k, v]) => [k, isAppleWebKit(v)]))).toEqual({ iphone: true, iosChrome: true, macSafari: true, chrome: false, android: false, firefox: false });
  });

  it("says why a take didn't play", () => {
    expect(playFailure({ name: "NotSupportedError" })).toBe("format not supported");
    expect(playFailure({ code: 4 })).toBe("format not supported"); // MEDIA_ERR_SRC_NOT_SUPPORTED
    expect(playFailure({ code: 3 })).toBe("the file couldn't be decoded");
    expect(playFailure({ code: 2 })).toBe("network error");
    expect(playFailure({ name: "NotAllowedError" })).toMatch(/tap play again/);
    expect(playFailure(null)).toBe("playback failed");
  });

  it("only offers containers the server accepts", () => {
    // src/server/recordings.ts RECORDING_EXT (recordings.db.test.ts covers the server side).
    for (const t of MIME_CANDIDATES) expect(["audio/webm", "audio/mp4", "audio/ogg"]).toContain(baseType(t));
    expect(baseType("Audio/WebM; codecs=opus")).toBe("audio/webm");
  });

  it("reduces samples to normalised peak bars", () => {
    const s = Float32Array.from([0, 0.1, -0.5, 0.2, 0, 0.25, 0, 0]);
    peaks(s, 4).forEach((v, i) => expect(v).toBeCloseTo([0.2, 1, 0.5, 0][i], 6));
    expect(peaks(new Float32Array(0), 3)).toEqual([0, 0, 0]);
    expect(peaks(new Float32Array(10), 2)).toEqual([0, 0]); // silence: no divide by zero
    expect(peaks(Float32Array.from([0.5, 0.5, 0.5]), 6)).toHaveLength(6); // more bars than samples
  });

  it("folds a live level trace into the take's bars, loudest = 1", () => {
    expect(foldLevels([0.1, 0.2], 64)).toEqual([0.5, 1]);
    expect(foldLevels([0, 0], 64)).toEqual([0, 0]); // silence (no meter): flat, no divide by zero
    const long = Array.from({ length: 640 }, (_, i) => (i === 320 ? 0.8 : 0.4));
    const f = foldLevels(long, 64);
    expect(f).toHaveLength(64);
    expect(f[32]).toBe(1);
    expect(f[0]).toBe(0.5);
  });

  it("says why the mic didn't open", () => {
    expect(micFailure("NotAllowedError")).toMatch(/^Microphone blocked/);
    expect(micFailure("SecurityError")).toMatch(/^Microphone blocked/);
    expect(micFailure("NotFoundError")).toBe("No microphone (NotFoundError)");
    expect(micFailure(undefined)).toBe("No microphone");
  });

  it("only retries an upload that could still succeed", () => {
    expect(permanentFailure(null)).toBe(false); // offline
    expect(permanentFailure(500)).toBe(false);
    for (const s of [401, 408, 429]) expect(permanentFailure(s)).toBe(false);
    for (const s of [400, 404, 413, 415]) expect(permanentFailure(s)).toBe(true);
  });
});

describe("uploadTake", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("posts the raw take with its metadata in the query, as the recordings API reads it", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return Response.json({ recording: { id: "01REC" } });
    });
    const blob = new Blob(["take"], { type: "audio/webm;codecs=opus" });
    const res = await uploadTake(blob, { noteId: "n1", durationMs: 1234.6, take: 2, speed: 1, mode: "repeat", source: "review" });
    expect(res).toEqual({ ok: true, id: "01REC" });
    const u = new URL(seen[0].url, "http://x");
    expect(u.pathname).toBe("/api/recordings");
    expect(Object.fromEntries(u.searchParams)).toEqual({ note_id: "n1", duration_ms: "1235", take: "2", speed: "1", mode: "repeat", source: "review" });
    expect(seen[0].init.method).toBe("POST");
    expect(seen[0].init.headers).toEqual({ "content-type": "audio/webm" });
    expect(seen[0].init.body).toBe(blob);
  });

  it("reports the server's error, or offline as status null", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ error: "No note n1" }, { status: 404 }));
    const blob = new Blob(["take"], { type: "audio/mp4" });
    const meta = { noteId: "n1", durationMs: 1, take: 1, speed: 1, mode: "repeat", source: "review" } as const;
    expect(await uploadTake(blob, meta)).toEqual({ ok: false, status: 404, error: "No note n1" });
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("offline");
    });
    expect(await uploadTake(blob, meta)).toEqual({ ok: false, status: null });
  });
});

describe("Shadow is the history of takes", () => {
  it("sends old Recordings and session links to the history", () => {
    expect(shadowHistoryPath("/recordings")).toBe("/shadow");
    expect(shadowHistoryPath("/recordings/01ABC")).toBe("/shadow/take/01ABC");
    expect(shadowHistoryPath("/shadow/revisit")).toBe("/shadow");
    expect(shadowHistoryPath("/shadow/go")).toBe("/shadow");
    expect(shadowHistoryPath("/shadow/d_main")).toBe("/shadow"); // an old per-deck session link
    expect(shadowHistoryPath("/shadow")).toBeNull();
    expect(shadowHistoryPath("/shadow/take/01ABC")).toBeNull();
    expect(shadowHistoryPath("/shadow/book/3f0c-9")).toBeNull();
    expect(shadowHistoryPath("/shadow/all")).toBeNull();
    expect(shadowHistoryPath("/shadow/today/123")).toBeNull();
    expect(shadowHistoryPath("/listen/shadowing")).toBe("/shadow"); // Listen's old Shadowing tab
  });

  it("is one page under the Shadow mode, remembered as a mode", () => {
    expect(modeOf("shadow")).toBe("shadow");
    expect(modeOf("decks")).toBe("flashcards");
    expect(modeOf("domains")).toBe("watch");
    expect(modeOf("settings")).toBeNull();
    expect(MODE_HOME.shadow).toBe("/shadow");
    expect(lastMode()).toBeNull(); // no localStorage in node: no remembered mode
  });
});

describe("nextTakeAfterDelete (the open take deleted on the Shadow take page)", () => {
  // One card's takes, newest first, as GET /api/recordings/:id returns them.
  const takes = [{ id: "t4" }, { id: "t3" }, { id: "t2" }, { id: "t1" }];
  it("goes to the next older take of the same card", () => {
    expect(nextTakeAfterDelete(takes, "t4")).toBe("t3");
    expect(nextTakeAfterDelete(takes, "t3")).toBe("t2");
  });
  it("goes to the next newer take when the oldest is deleted", () => {
    expect(nextTakeAfterDelete(takes, "t1")).toBe("t2");
  });
  it("is null (back to /shadow) when the card's only take is deleted", () => {
    expect(nextTakeAfterDelete([{ id: "t1" }], "t1")).toBeNull();
    expect(nextTakeAfterDelete([], "t1")).toBeNull();
  });
  it("only ever picks a take of the given card", () => {
    expect(nextTakeAfterDelete([{ id: "a2" }], "x")).toBe("a2");
  });
});
