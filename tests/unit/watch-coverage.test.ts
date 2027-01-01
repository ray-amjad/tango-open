import { describe, expect, it } from "vitest";
// The pipeline's caption-coverage maths (pipeline/watch/coverage.mjs), shared by score.mjs, corpus.mjs and card-coverage.mjs.
import { captionLines, contentLemma, domainCoverage, lemmaCounts, median, tagTexts, videoCoverage } from "../../pipeline/watch/coverage.mjs";

type Tok = { pos: string; pos_detail_1: string; basic_form: string; surface_form: string };
const tok = (basic: string, pos = "名詞", d1 = "一般", surface = basic): Tok => ({ pos, pos_detail_1: d1, basic_form: basic, surface_form: surface });

describe("captionLines", () => {
  it("keeps cue text only, strips inline tags and drops repeated lines", () => {
    const vtt = [
      "WEBVTT",
      "Kind: captions",
      "Language: ja",
      "",
      "00:00:01.000 --> 00:00:02.000 align:start position:0%",
      "口座を<00:00:01.500><c>開設</c>",
      "",
      "00:00:02.000 --> 00:00:03.000",
      "口座を開設",
      "したいです",
    ].join("\n");
    expect(captionLines(vtt)).toEqual(["口座を開設", "したいです"]);
  });
});

describe("contentLemma / lemmaCounts", () => {
  it("drops symbols, numbers, proper nouns and non-Japanese; uses the lemma, else the surface form", () => {
    expect(contentLemma(tok("。", "記号"))).toBeNull();
    expect(contentLemma(tok("三", "名詞", "数"))).toBeNull();
    expect(contentLemma(tok("東京", "名詞", "固有名詞"))).toBeNull();
    expect(contentLemma(tok("ok"))).toBeNull();
    expect(contentLemma(tok("食べる", "動詞", "自立", "食べ"))).toBe("食べる");
    expect(contentLemma(tok("*", "名詞", "一般", "ググる"))).toBe("ググる");
    expect(lemmaCounts([tok("口座"), tok("口座"), tok("。", "記号"), tok("を", "助詞", "格助詞")])).toEqual({ 口座: 2, を: 1 });
  });
});

describe("videoCoverage", () => {
  it("is 100 × (1 − unknown ÷ content tokens), loanwords known, 1 dp", () => {
    const known = new Set(["を", "する"]);
    // 10 tokens: 口座 ×3 unknown, を ×4 known, する ×2 known, カード ×1 loanword.
    expect(videoCoverage({ 口座: 3, を: 4, する: 2, カード: 1 }, known)).toEqual({ total: 10, unknown: 3, coverage: 70 });
    expect(videoCoverage({ 申告: 1, を: 2 }, known).coverage).toBe(66.7);
    expect(videoCoverage({}, known).coverage).toBe(100);
  });
});

describe("median", () => {
  it("is the middle value, or the mean of the middle two", () => {
    expect(median([])).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([94, 96, 95, 97])).toBe(95.5);
  });
});

describe("tagTexts", () => {
  it("finds bracketed sound tags in either width", () => {
    expect(tagTexts("[音楽]こんにちは［咳払い］はい(拍手)（笑）")).toEqual(["音楽", "咳払い", "拍手", "笑"]);
  });
});

describe("domainCoverage", () => {
  const known = new Set(["は", "の"]);
  const videos = [
    { lemmas: { は: 90, 申告: 10 }, noise: {} }, // 90.0
    { lemmas: { は: 95, 申告: 3, 音楽: 2 }, noise: { 音楽: 2 } }, // 95.0
    { lemmas: { の: 98, 所得: 2 }, noise: {} }, // 98.0
  ];
  it("is the median video coverage over the domain's videos", () => {
    const r = domainCoverage(videos, known);
    expect(r.coverage).toBe(95);
    expect(r.videos).toBe(3);
  });
  it("lists the most-spoken unknown words, never a bracketed tag, with how many videos say them", () => {
    expect(domainCoverage(videos, known).missing).toEqual([
      { word: "申告", count: 13, videos: 2 },
      { word: "所得", count: 2, videos: 1 },
    ]);
    expect(domainCoverage(videos, known, 1).missing).toHaveLength(1);
  });
  it("rises when a word becomes known (same corpus, more cards)", () => {
    // 音楽 in a tag still counts in coverage, as in score.mjs: 100, 98, 98.
    expect(domainCoverage(videos, new Set([...known, "申告"])).coverage).toBe(98);
  });
  it("has no coverage with no videos", () => {
    expect(domainCoverage([], known)).toEqual({ coverage: null, videos: 0, missing: [] });
  });
});
