import { describe, expect, it } from "vitest";
import { restoreAiNote } from "../../web/src/noteForm";

type Reply = { status: number; ok: boolean; body: Record<string, unknown> };
const note = (aiInstructions: string, version: number): Reply => ({ status: 200, ok: true, body: { raw: { aiInstructions, version } } });

/** A fake api answering each call from `replies` in order, and recording the calls. */
function fake(...replies: (Reply | null)[]) {
  const calls: { path: string; init?: { method?: string; json?: unknown } }[] = [];
  const api = async (path: string, init?: { method?: string; json?: unknown }) => {
    calls.push({ path, init });
    const r = replies.shift();
    if (!r) throw new TypeError("network");
    return r;
  };
  return { api, calls };
}

describe("restoreAiNote", () => {
  it("puts the note back, locked to the version it read, while it still holds what the save wrote", async () => {
    const f = fake(note("fix the reading", 7), { status: 200, ok: true, body: {} });
    expect(await restoreAiNote(f.api, "n1", "fix the reading", "")).toEqual({ released: true, kept: false });
    expect(f.calls[1]).toEqual({ path: "/api/notes/n1", init: { method: "PATCH", json: { ai_instructions: "", version: 7 } } });
  });

  it("an earlier note for the AI comes back and keeps the card held", async () => {
    const f = fake(note("new", 3), { status: 200, ok: true, body: {} });
    expect(await restoreAiNote(f.api, "n1", "new", "old")).toEqual({ released: false, kept: false });
  });

  it("keeps a note for the AI that the AI or the editor changed since the save", async () => {
    const f = fake(note("something newer", 9));
    expect(await restoreAiNote(f.api, "n1", "fix the reading", "")).toEqual({ released: false, kept: true });
    expect(f.calls).toHaveLength(1); // nothing written
  });

  it("reports the card released when the note for the AI was cleared since (the AI fixed the note)", async () => {
    const f = fake(note("", 9));
    expect(await restoreAiNote(f.api, "n1", "fix the reading", "")).toEqual({ released: true, kept: true });
  });

  it("checks again when the note changes between the read and the write", async () => {
    const f = fake(note("fix", 4), { status: 409, ok: false, body: { error: "changed" } }, note("newer", 5));
    expect(await restoreAiNote(f.api, "n1", "fix", "")).toEqual({ released: false, kept: true });
    expect(f.calls).toHaveLength(3);
  });

  it("resolves to an error message offline or on a server error", async () => {
    expect(await restoreAiNote(fake(null).api, "n1", "fix", "")).toBe("Offline");
    expect(await restoreAiNote(fake(note("fix", 1), { status: 500, ok: false, body: { error: "boom" } }).api, "n1", "fix", "")).toBe("boom");
  });
});
