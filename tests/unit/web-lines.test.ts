import { describe, expect, it } from "vitest";
import type { LineCue } from "../../src/lib/contract";
import { crossedLineEnd, DEFAULT_LINE_SETTINGS, highlight, loadLineSettings, mineMarkIndex, nextFurigana, romaji, rubyParts, searchCues, tokenRomaji } from "../../web/src/lines";

describe("mineMarkIndex", () => {
  const tokens = [{ surface: "査定", reading: "さてい" }, { surface: "し", base: "する" }, { surface: "査定" }];
  it("marks the first exact surface or base match", () => {
    expect(mineMarkIndex(tokens, "査定")).toBe(0);
    expect(mineMarkIndex(tokens, "する")).toBe(1);
  });
  it("uses the fallback when tokens or the word are missing", () => {
    expect(mineMarkIndex(tokens, "査")).toBe(-1);
    expect(mineMarkIndex(null, "査定")).toBe(-1);
    expect(mineMarkIndex(tokens, null)).toBe(-1);
  });
});

describe("rubyParts", () => {
  it("puts the reading over the kanji runs only", () => {
    expect(rubyParts("引っ越し", "ひっこし")).toEqual([{ text: "引", rt: "ひ" }, { text: "っ" }, { text: "越", rt: "こ" }, { text: "し" }]);
    expect(rubyParts("増やさず", "ふやさず")).toEqual([{ text: "増", rt: "ふ" }, { text: "やさず" }]);
    expect(rubyParts("今日", "きょう")).toEqual([{ text: "今日", rt: "きょう" }]);
    expect(rubyParts("お茶", "おちゃ")).toEqual([{ text: "お" }, { text: "茶", rt: "ちゃ" }]);
  });
  it("kana, no reading, or a reading that doesn't line up", () => {
    expect(rubyParts("する", undefined)).toEqual([{ text: "する" }]);
    expect(rubyParts("けど", "けど")).toEqual([{ text: "けど" }]);
    expect(rubyParts("買います", "かえる")).toEqual([{ text: "買います", rt: "かえる" }]);
  });
});

describe("romaji", () => {
  it("Hepburn, with digraphs, small tsu and long vowels", () => {
    expect(romaji("ていじ")).toBe("teiji");
    expect(romaji("きょう")).toBe("kyou");
    expect(romaji("ちょっと")).toBe("chotto");
    expect(romaji("しんぶん")).toBe("shinbun");
    expect(romaji("ラーメン")).toBe("raamen");
    expect(romaji("まっちゃ")).toBe("matcha");
    expect(romaji("じゃあ")).toBe("jaa");
  });
  it("of a token: its reading, else kana surface, else nothing", () => {
    expect(tokenRomaji({ surface: "定時", reading: "ていじ" })).toBe("teiji");
    expect(tokenRomaji({ surface: "けど" })).toBe("kedo");
    expect(tokenRomaji({ surface: "。" })).toBe("");
  });
});

describe("settings", () => {
  it("defaults, and each saved field checked", () => {
    expect(loadLineSettings(null)).toEqual(DEFAULT_LINE_SETTINGS);
    expect(loadLineSettings("not json")).toEqual(DEFAULT_LINE_SETTINGS);
    expect(loadLineSettings(JSON.stringify({ english: false, tap: "peek", furigana: "new", romaji: true, hideJapanese: "yes", pauseAfterLine: true }))).toEqual({
      english: false,
      tap: "peek",
      furigana: "new",
      romaji: true,
      hideJapanese: false,
      pauseAfterLine: true,
    });
    expect(loadLineSettings(JSON.stringify({ furigana: "some" })).furigana).toBe("all");
    expect([nextFurigana("all"), nextFurigana("new"), nextFurigana("off")]).toEqual(["new", "off", "all"]);
  });
});

describe("searchCues", () => {
  const cue = (i: number, text: string, en: string | null, tokens: LineCue["tokens"] = null): LineCue => ({ i, start: i, end: i + 1, text, speaker: null, en, tokens });
  const cues = [cue(0, "会社を辞める", "I quit the company.", [{ surface: "会社", reading: "かいしゃ" }, { surface: "を" }, { surface: "辞める", reading: "やめる" }]), cue(1, "ラーメンを食べる", "Eat ramen."), cue(2, "何もない", null)];
  it("finds Japanese, readings, katakana as hiragana, and English", () => {
    expect(searchCues(cues, "辞").map((r) => r.cue.i)).toEqual([0]);
    expect(searchCues(cues, "やめる").map((r) => r.cue.i)).toEqual([0]);
    expect(searchCues(cues, "らーめん").map((r) => r.cue.i)).toEqual([1]);
    expect(searchCues(cues, "QUIT")).toEqual([{ cue: cues[0], inEnglish: true }]);
    expect(searchCues(cues, "  ")).toEqual([]);
  });
  it("highlight", () => {
    expect(highlight("I quit the company.", "QUIT")).toEqual([["I ", false], ["quit", true], [" the company.", false]]);
    expect(highlight("abc", "")).toEqual([["abc", false]]);
  });
});

describe("crossedLineEnd", () => {
  const cues = [{ end: 3 }, { end: 7 }];
  it("only on normal playback across the end", () => {
    expect(crossedLineEnd(cues, 2.9, 3.05)).toBe(true);
    expect(crossedLineEnd(cues, 2.5, 2.8)).toBe(false);
    expect(crossedLineEnd(cues, 1, 5)).toBe(false); // a seek
    expect(crossedLineEnd(cues, 3.2, 3.1)).toBe(false);
    expect(crossedLineEnd(cues, 7.1, 7.2)).toBe(false);
  });
  it("back-to-back lines: the end of a line that the next one starts right at", () => {
    // Line 0 ends at 12.0 where line 1 starts; cueAt's 0.05 s lookahead already calls 11.99 line 1.
    const b2b = [
      { start: 8, end: 12 },
      { start: 12, end: 15 },
    ];
    expect(crossedLineEnd(b2b, 11.99, 12.02)).toBe(true);
    expect(crossedLineEnd(b2b, 11.96, 12)).toBe(true);
    expect(crossedLineEnd(b2b, 12.02, 12.2)).toBe(false);
    expect(crossedLineEnd(b2b, 14.9, 15.1)).toBe(true);
  });
});
