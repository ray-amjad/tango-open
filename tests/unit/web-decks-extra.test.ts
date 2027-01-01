import { describe, expect, it } from "vitest";
import { withExtra } from "../../web/src/decks";
import { waiting } from "../../web/src/sessionDecks";
import type { Deck } from "../../web/src/types";

// The Decks row's +: the optimistic view before the server's recount lands (the server clamps the same way).
const deck = (id: string, o: Partial<Deck> & { n?: number } = {}): Deck => ({
  id,
  name: id,
  counts: { new: o.n ?? 0, learning: 0, review: 3 },
  extraNew: o.extraNew ?? 0,
  unseen: o.unseen ?? 143,
  maxExtra: o.maxExtra ?? 143,
});

describe("withExtra", () => {
  it("adds to today's extra and the new count, leaving other decks alone", () => {
    const [a, b] = withExtra([deck("a"), deck("b", { n: 2 })], "a", { add: 10 });
    expect(a).toMatchObject({ extraNew: 10, counts: { new: 10, review: 3 } });
    expect(b).toMatchObject({ extraNew: 0, counts: { new: 2 } });
    expect(waiting([a, b]).fresh).toBe(12);
  });

  it("clamps an add at maxExtra (the unseen cards), and never lowers what is there", () => {
    expect(withExtra([deck("a", { unseen: 8, maxExtra: 3, n: 5 })], "a", { add: 20 })[0]).toMatchObject({ extraNew: 3, counts: { new: 8 } });
    expect(withExtra([deck("a", { extraNew: 10, maxExtra: 4, n: 4, unseen: 4 })], "a", { add: 5 })[0]).toMatchObject({ extraNew: 10, counts: { new: 4 } });
  });

  it("undo (set 0) takes the extra back off the new count", () => {
    expect(withExtra([deck("a", { extraNew: 10, n: 10 })], "a", { set: 0 })[0]).toMatchObject({ extraNew: 0, counts: { new: 0 } });
  });
});
