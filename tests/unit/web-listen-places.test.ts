import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BookSummary } from "@/lib/listen";
import { latestPlace, savePlace, withMyPlaces } from "../../web/src/listen/positions";

// The phone's own record of where the learner is (web/src/listen/positions.ts).
const sent: { positionMs: number; at: number }[] = [];
let answer: () => Promise<Response>;
const label = { trackTitle: "第2章", trackNumber: 2, trackDurationMs: 60_000, listenedMs: 180_000, fraction: 0.75 };
const place = (positionMs: number, trackId = 2) => ({ bookId: 5, trackId, positionMs, playbackRate: 1, label });

beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => kept.set(k, v), removeItem: (k: string) => kept.delete(k) });
  vi.stubGlobal("navigator", { onLine: true });
  answer = async () => new Response("{}");
  sent.length = 0;
  vi.stubGlobal("fetch", async (_: string, init: RequestInit) => (sent.push(JSON.parse(init.body as string)), answer()));
  vi.useFakeTimers({ now: Date.parse("2026-12-27T12:00:00.400Z"), toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("sends the last of several places saved in one millisecond", async () => {
  let go = () => undefined as void;
  answer = () => new Promise((ok) => (go = () => ok(new Response("{}"))));
  savePlace(place(1));
  savePlace(place(2));
  savePlace(place(3));
  answer = async () => new Response("{}");
  go();
  await vi.waitFor(() => expect(sent.at(-1)!.positionMs).toBe(3));
  expect(sent[0].at).toBeLessThan(sent.at(-1)!.at);
});

it("the phone's place wins only when it is newer, for resuming and in the Library", () => {
  savePlace(place(30_000));
  const book = (updatedAt: string) => ({ id: 5, listening: { trackId: 1, trackTitle: "第1章", trackNumber: 1, positionMs: 9, updatedAt, listenedMs: 9, fraction: 0 } }) as BookSummary;
  const old = "2026-12-27 11:00:00";
  const same = "2026-12-27 12:00:00";
  expect(withMyPlaces([book(old)])[0].listening).toMatchObject({ trackId: 2, trackTitle: "第2章", positionMs: 30_000, fraction: 0.75, updatedAt: same });
  expect(withMyPlaces([book(same)])[0].listening!.trackId).toBe(1);
  const server = (updatedAt: string) => ({ bookId: 5, trackId: 1, positionMs: 9, playbackRate: 1, updatedAt });
  expect(latestPlace(server(old), { bookId: 5 })!.trackId).toBe(2);
  expect(latestPlace(server(same), { bookId: 5 })!.trackId).toBe(1);
});
