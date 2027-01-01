import { afterEach, describe, expect, it, vi } from "vitest";
import type { ShadowToday, ShadowTodayItem } from "../../src/lib/contract";
import type { Echo, EchoTake } from "../../web/src/echo";
import { coachNote, dropUnsaved, firstOpenToday, keepUnsaved, lastLabel, loadToday, markTodayDone, retryUnsaved, shownToday, tickToday, todayGroups, unsavedCount, uploadBookTake, watchToday, watchUnsaved } from "../../web/src/shadow-today";

afterEach(() => vi.unstubAllGlobals());

const item = (id: number, focus: string | null, done = false): ShadowTodayItem => ({ id, position: id, kind: "card", why: "new", reason: `Reason ${id}`, focus, pickedBy: "tango", carried: 0, done, text: `Sentence ${id}`, source: "Card" });
const day = (note: string | null, status?: "not_reviewed" | "feedback"): ShadowToday => ({ day: 1, items: [], note, last: status ? { daysAgo: 1, takes: [{ kind: "card", id: "t", text: "Text", url: "/m/t", at: 1, take: 1, status, feedback: "", native: null }] } : null });

describe("daily Shadow selection", () => {
  it("groups repeated focus at its first appearance and puts ungrouped rows last", () => {
    const items = [item(1, "Pitch"), item(2, null), item(3, "Timing"), item(4, "Pitch"), item(5, null)];
    expect(todayGroups(items).map((g) => [g.heading, g.rows.map((r) => r.id)])).toEqual([["Pitch", [1, 4]], ["Timing", [3]], ["More for today", [2, 5]]]);
    expect(shownToday(items).map((r) => r.id)).toEqual([1, 4, 3, 2, 5]);
  });

  it("starts at the first open row in shown order", () => {
    expect(firstOpenToday([item(1, "A", true), item(2, null), item(3, "A")])?.id).toBe(3);
    expect(firstOpenToday([item(1, null, true)])).toBeNull();
  });

  it("chooses the coach note and last-recordings wording", () => {
    expect(coachNote(day("Try the drops.", "not_reviewed"))).toBe("Try the drops.");
    expect(coachNote(day(null, "not_reviewed"))).toBe("Feedback on your last recordings comes later.");
    expect(coachNote(day(null, "feedback"))).toBeNull();
    expect(coachNote(day(null))).toBeNull();
    expect(lastLabel(1)).toBe("Yesterday's recordings");
    expect(lastLabel(2, new Date(2026, 11, 30, 12))).toBe("Monday's recordings");
    expect(lastLabel(2, new Date(2026, 11, 31, 1, 30))).toBe("Monday's recordings"); // still Wednesday's Tango day
  });

  it("keeps a just-saved tick visible across an older refresh, and retries a book tick twice", async () => {
    let puts = 0;
    vi.stubGlobal("fetch", async (_path: string, init?: RequestInit) => {
      if (init?.method === "PUT") { puts++; return Response.json({ error: "try" }, { status: 503 }); }
      return Response.json({ ...day(null), day: 20261230, items: [item(47, null)] });
    });
    await loadToday();
    const seen: boolean[] = [];
    const unwatch = watchToday((d) => seen.push(d.items[0].done));
    markTodayDone(47);
    expect(seen.at(-1)).toBe(true);
    unwatch();
    expect((await loadToday()).items[0].done).toBe(true);
    await tickToday(47, 3);
    expect(puts).toBe(3);
  });
});

describe("takes that could not be sent", () => {
  it("are kept, counted, sent again on retry, and dropped once saved", () => {
    const retried: unknown[] = [];
    const take = {} as EchoTake;
    const echo = { retry: (t: EchoTake) => void retried.push(t) } as unknown as Echo;
    let changes = 0;
    const stop = watchUnsaved(() => changes++);
    keepUnsaved(take, echo);
    expect(unsavedCount()).toBe(1);
    retryUnsaved();
    expect(retried).toEqual([take]);
    dropUnsaved(take);
    dropUnsaved(take);
    expect([unsavedCount(), changes]).toEqual([0, 2]);
    stop();
  });
});

describe("book take upload", () => {
  it("posts multipart audio to Listen's shadowing route with the sentence id", async () => {
    let path = "";
    let form: FormData | undefined;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      path = url;
      form = init.body as FormData;
      return Response.json({ recording: { id: "book-take" } });
    });
    expect(await uploadBookTake(new Blob(["take"], { type: "audio/webm;codecs=opus" }), 47, 1234)).toEqual({ ok: true, id: "book-take" });
    expect(path).toBe("/api/listen/shadowing");
    expect(form?.get("sentenceId")).toBe("47");
    expect(form?.get("durationMs")).toBe("1234");
    expect((form?.get("recording") as Blob).type).toBe("audio/webm;codecs=opus");
  });
});
