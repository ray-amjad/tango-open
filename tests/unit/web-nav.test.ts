import { describe, expect, it } from "vitest";
import { isModeHomePage } from "../../web/src/components/Nav";

describe("mode home tabs", () => {
  it("recognizes only the first page of a mode, where tapping its tab scrolls to the top", () => {
    expect(isModeHomePage("decks", "/")).toBe(true);
    expect(isModeHomePage("shadow", "/shadow")).toBe(true);
    expect(isModeHomePage("watch", "/watch")).toBe(true);
    expect(isModeHomePage("listen", "/listen")).toBe(true);
    expect(isModeHomePage("browse", "/browse")).toBe(false);
    expect(isModeHomePage("history", "/watch/history")).toBe(false);
    expect(isModeHomePage("lpassive", "/listen/passive")).toBe(false);
    expect(isModeHomePage("settings", "/settings")).toBe(false);
  });
});
