import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { restAt } from "../../web/src/swipe";
import { isGone, removeNow, removeTake, UNDO_MS, undoRemove } from "../../web/src/takes";
import type { ShadowTake } from "@/lib/contract";

const take = (id: string, kind: ShadowTake["kind"] = "card") => ({ id, kind, take: 1 }) as ShadowTake;
let calls: string[] = [];
let status = 200;
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  calls = [];
  status = 200;
  vi.stubGlobal("fetch", async (url: string, init: { method: string }) => {
    calls.push(`${init.method} ${url}`);
    return new Response("{}", { status, headers: { "content-type": "application/json" } });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a take swiped away", () => {
  it("leaves the list at once and its sound only after the Undo time", async () => {
    removeTake(take("a"));
    expect(isGone("a")).toBe(true);
    await vi.advanceTimersByTimeAsync(UNDO_MS - 1);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual(["DELETE /api/recordings/a"]);
    expect(isGone("a")).toBe(true);
  });

  it("comes back with Undo, and nothing is deleted", async () => {
    removeTake(take("b"));
    undoRemove();
    expect(isGone("b")).toBe(false);
    await vi.advanceTimersByTimeAsync(UNDO_MS * 2);
    expect(calls).toEqual([]);
  });

  it("two at once: each has its own time, Undo brings back the last", async () => {
    removeTake(take("c", "book"));
    await vi.advanceTimersByTimeAsync(2000);
    removeTake(take("d"));
    undoRemove();
    expect([isGone("c"), isGone("d")]).toEqual([true, false]);
    await vi.advanceTimersByTimeAsync(UNDO_MS);
    expect(calls).toEqual(["DELETE /api/listen/shadowing/c"]);
  });

  it("comes back when the server refuses; stays gone when it was gone already", async () => {
    status = 503;
    removeTake(take("e"));
    await vi.advanceTimersByTimeAsync(UNDO_MS);
    expect(isGone("e")).toBe(false);
    status = 404;
    removeTake(take("f"));
    await vi.advanceTimersByTimeAsync(UNDO_MS);
    expect(isGone("f")).toBe(true);
  });

  it("is deleted when Tango goes to the background, once", async () => {
    removeTake(take("g"));
    removeNow();
    await flush();
    await vi.advanceTimersByTimeAsync(UNDO_MS);
    expect(calls).toEqual(["DELETE /api/recordings/g"]);
  });
});

describe("restAt (where a dragged row ends)", () => {
  it("closes after a nudge, opens after a drag, deletes after a long one", () => {
    expect(restAt(-20, 350)).toBe("closed");
    expect(restAt(-60, 350)).toBe("open");
    expect(restAt(-190, 350)).toBe("open");
    expect(restAt(-200, 350)).toBe("delete");
  });
});
