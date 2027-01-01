import { describe, expect, it } from "vitest";
import { newClock, resumable, type Saved } from "../../web/src/sessionClock";
import { parseExcluded, pickedDecks, sessionDecks, toggleExcluded, waiting } from "../../web/src/sessionDecks";
import type { Deck } from "../../web/src/types";

// Which decks the Daily session takes: the home card stores the decks left OUT, a session keeps the ids it started with.
const deck = (id: string, n = 0, l = 0, r = 0): Deck => ({ id, name: id, counts: { new: n, learning: l, review: r }, extraNew: 0, unseen: n, maxExtra: 0 });
const DECKS = [deck("sentences", 29, 4, 100), deck("deferred", 5, 0, 12), deck("books", 0, 0, 0)];
const ids = (ds: Deck[]) => ds.map((d) => d.id);

describe("left-out decks (stored on this device)", () => {
  it("reads anything odd as none left out, and drops non-strings and repeats", () => {
    expect(parseExcluded(null)).toEqual([]);
    expect(parseExcluded("deferred")).toEqual([]);
    expect(parseExcluded({ deferred: true })).toEqual([]);
    expect(parseExcluded(["deferred", 3, null, "deferred", "books"])).toEqual(["deferred", "books"]);
  });

  it("takes every deck by default, and a deck made later is in", () => {
    expect(ids(pickedDecks(DECKS, []))).toEqual(["sentences", "deferred", "books"]);
    expect(ids(pickedDecks([...DECKS, deck("new-deck")], ["deferred"]))).toEqual(["sentences", "books", "new-deck"]);
  });

  it("ignores ids of decks that no longer exist", () => {
    expect(ids(pickedDecks(DECKS, ["gone", "books"]))).toEqual(["sentences", "deferred"]);
  });

  it("toggles a deck out and back in, dropping stale ids as it goes", () => {
    const out = toggleExcluded(["gone"], "deferred", DECKS);
    expect(out).toEqual(["deferred"]);
    expect(toggleExcluded(out, "deferred", DECKS)).toEqual([]);
    expect(toggleExcluded(toggleExcluded([], "sentences", DECKS), "books", DECKS)).toEqual(["sentences", "books"]);
  });

  it("can leave every deck out (the card then disables Start)", () => {
    const all = DECKS.reduce<string[]>((ex, d) => toggleExcluded(ex, d.id, DECKS), []);
    expect(pickedDecks(DECKS, all)).toEqual([]);
  });
});

describe("waiting line", () => {
  it("counts due (review + learning) and new over the picked decks only", () => {
    expect(waiting(DECKS)).toEqual({ due: 116, fresh: 34 });
    expect(waiting(pickedDecks(DECKS, ["sentences"]))).toEqual({ due: 12, fresh: 5 });
    expect(waiting(pickedDecks(DECKS, ["sentences", "deferred"]))).toEqual({ due: 0, fresh: 0 });
    expect(waiting([])).toEqual({ due: 0, fresh: 0 });
  });
});

describe("a running session's decks", () => {
  it("walks only the ids it started with, in Decks order", () => {
    expect(ids(sessionDecks(DECKS, ["books", "sentences"]))).toEqual(["sentences", "books"]);
  });

  it("a deck deleted since is skipped; one added since is not taken", () => {
    expect(ids(sessionDecks([deck("deferred"), deck("added")], ["sentences", "deferred"]))).toEqual(["deferred"]);
  });

  it("a session saved before sessions kept their decks walks every deck, and still resumes", () => {
    const old = { id: "01J0000000000000000000000", clock: newClock(20), cards: 2, startedAt: 1_800_000_000_000, ended: false } as Saved;
    const s = resumable(old, old.startedAt + 1000)!;
    expect(s.decks).toBeUndefined();
    expect(ids(sessionDecks(DECKS, s.decks))).toEqual(["sentences", "deferred", "books"]);
  });

  it("resume keeps the picked decks", () => {
    const s: Saved = { id: "01J0000000000000000000000", clock: newClock(20), cards: 0, startedAt: 1_800_000_000_000, ended: false, decks: ["deferred"] };
    expect(resumable(s, s.startedAt + 1000)!.decks).toEqual(["deferred"]);
  });
});
