import { describe, expect, it } from "vitest";
import { highlightWord } from "@/lib/highlight";

const hl = (w: string) => `<span class="highlight">${w}</span>`;

describe("highlightWord", () => {
  it("wraps the first exact match", () => {
    expect(highlightWord("おい 寄りかかるな 寄りかかる", "寄りかかる")).toBe(`おい ${hl("寄りかかる")}な 寄りかかる`);
  });
  it("falls back to the stem for inflected verbs and adjectives", () => {
    expect(highlightWord("壁に寄りかかって寝た", "寄りかかる")).toBe(`壁に${hl("寄りかか")}って寝た`);
    expect(highlightWord("すごく高かった", "高い")).toBe(`すごく${hl("高")}かった`);
    expect(highlightWord("すぐ", "する")).toBe("すぐ");
  });
  it("never matches inside tags or across them", () => {
    expect(highlightWord('<img src="/m/詩吟.jpg">詩吟', "詩吟")).toBe(`<img src="/m/詩吟.jpg">${hl("詩吟")}`);
    expect(highlightWord("元々は<br>隣", "々は隣")).toBe("元々は<br>隣");
  });
  it("leaves sentences that already bold the word, and unmatched ones, alone", () => {
    expect(highlightWord("俺の<b>詩吟</b>", "詩吟")).toBe("俺の<b>詩吟</b>");
    expect(highlightWord("何もない", "詩吟")).toBe("何もない");
    expect(highlightWord("x", "")).toBe("x");
  });
  it("escapes the word to match entity-encoded text", () => {
    expect(highlightWord("A &amp; B", "A & B")).toBe(hl("A &amp; B"));
  });
});
