import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
// pipeline/watch/words.mjs: Sudachi morphemes → the words the learner taps in 見る. The answer key (watch-words/key.txt) is scored
// from saved morphemes (watch-words/morphemes.json, written by pipeline/watch/words-score.mjs), so CI needs no Sudachi.
import { grade, parseKey } from "../../pipeline/watch/words-score.mjs";
import { lineWords, parseDict, readingFits, renyoNoun } from "../../pipeline/watch/words.mjs";
import { LineTokenSchema } from "@/server/watchLines";

type M = { s: string; d: string; r: string; p: string[]; a?: [string, string][] };
type Word = { surface: string; reading?: string; base?: string; new?: boolean };
const dir = path.join(__dirname, "watch-words");
const key = parseKey(fs.readFileSync(path.join(dir, "key.txt"), "utf8"));
const saved = JSON.parse(fs.readFileSync(path.join(dir, "morphemes.json"), "utf8")) as { key: M[][]; extra: Record<string, M[]> };
const dict = parseDict(zlib.gunzipSync(fs.readFileSync(path.join(__dirname, "../../pipeline/watch/lib/words-dict.txt.gz"))).toString("utf8"));
const words = (text: string, known: Set<string> | null = null): Word[] => lineWords(saved.extra[text], { dict, known });
const said = (text: string) => words(text).map((w) => w.surface + (w.base ? `(${w.base})` : ""));

describe("the answer key", () => {
  it("the tapped words are whole, with the right dictionary form and reading", () => {
    expect(key.length).toBe(saved.key.length);
    expect(key.length).toBeGreaterThanOrEqual(36);
    const tapped = key.flatMap((k: unknown, i: number) => grade(k, lineWords(saved.key[i], { dict }))).filter((x: { tapped: boolean }) => x.tapped);
    expect(tapped.length).toBeGreaterThan(100);
    expect(tapped.filter((x: { right: boolean }) => x.right).length / tapped.length).toBeGreaterThan(0.97);
  });

  it("the words spell the line, and put_video_lines takes them", () => {
    key.forEach((k: { text: string }, i: number) => {
      const w: Word[] = lineWords(saved.key[i], { dict, known: new Set() });
      expect(w.map((x) => x.surface).join("").replace(/\s/g, "")).toBe(k.text);
      for (const x of w) expect(LineTokenSchema.safeParse(x).success).toBe(true);
    });
  });
});

describe("words a tokenizer alone cuts in pieces", () => {
  it.each([
    ["その話、もっと深掘ったら面白そうっていう感じ。", ["深掘ったら(深掘る)", "っていう"]],
    ["掃除機と推し活とサンドバッグとタコ殴り", ["掃除機", "推し活", "サンドバッグ", "タコ殴り"]],
    ["可能性と清潔感と解決策とお見合いの良さ", ["可能性", "清潔感", "解決策", "お見合い", "良さ"]],
    ["旅行の日取り決める係", ["日取り", "決める"]],
    ["話し合いできる時間がいい", ["話し合い", "できる", "いい"]],
    ["手紙を書いたり歌ったり、つい笑っちゃうんだったら", ["書いたり(書く)", "歌ったり(歌う)", "笑っちゃう(笑う)"]],
    ["皿洗いがめんどくせえのかもしんねえな", ["めんどくせえ(めんどくさい)"]],
    ["赤の他人と働き始めた", ["赤の他人", "働き始めた(働く)"]],
    ["こういう天気によってはどうしても無理だったらそれなりの用意がいるかもしれない", ["こういう", "によって", "どうしても", "だったら(だ)", "それなり", "かもしれない"]],
    ["先生として何も決めへんのに生徒にとって", ["として", "決めへん(決める)", "のに", "にとって"]],
    ["早う起きなあかんっていう", ["起きな(起きる)", "あかん"]],
  ])("%s", (text, want) => {
    expect(said(text)).toEqual(expect.arrayContaining(want));
  });

  it("does not join two words that only stand side by side", () => {
    expect(said("帰ろうとしてた")).toContain("と");
    expect(said("後についていく")).toContain("に");
    expect(said("彼の後について歩く")).toContain("に");
    expect(said("彼について歩く")).toContain("に");
    expect(said("彼について話す")).toContain("について");
    expect(said("この後について話す")).toContain("について");
    expect(said("行くとしても")).toContain("として");
    expect(said("家でも食べる")).not.toContain("でも");
    expect(said("友達として会う")).toContain("として");
    expect(said("「友人」として会う")).toContain("として");
    expect(said("この人は今日は家で食べて寝るだろう")).toEqual(["この", "人", "は", "今日", "は", "家", "で", "食べて(食べる)", "寝る", "だろう"]);
  });
});

describe("readings and new", () => {
  it("gives the listed word's reading, endings included", () => {
    expect(words("その話、もっと深掘ったら面白そうっていう感じ。").find((w) => w.surface === "深掘ったら")?.reading).toBe("ふかぼったら");
    expect(words("赤の他人と働き始めた").map((w) => w.reading)).toEqual(["あかのたにん", undefined, "はたらきはじめた"]);
  });

  it("reads everyday words the everyday way", () => {
    const said = (text: string) => Object.fromEntries(words(text).filter((w) => w.reading).map((w) => [w.surface, w.reading]));
    expect(said("私は明日日本に行く")).toMatchObject({ 私: "わたし", 明日: "あした", 日本: "にほん" });
    expect(said("何が好き？")["何"]).toBe("なに");
    expect(said("何だっけ")["何"]).toBe("なん");
    expect(said("遊びに行った時")["行った"]).toBe("いった");
    expect(said("調査を行った")["行った"]).toBe("おこなった");
  });

  it("counts, がち and fixed expressions", () => {
    expect(words("1人で行く")[0]).toMatchObject({ surface: "1人", reading: "ひとり" });
    expect(said("私たちと彼女たち")).toEqual(["私たち", "と", "彼女", "たち"]);
    expect(words("1人前になった")[0].reading).not.toBe("ひとり");
    expect(said("朝ご飯は食べがちだよね")).toContain("食べがち(食べる)");
    expect(words("言いたい放題だよね", new Set()).find((w) => w.surface === "言いたい放題")?.new).toBe(true);
  });

  it("new: a compound of parts the learner knows and can read is not new, one read differently is", () => {
    const known = new Set(["深い", "掘る", "掃除", "機", "き"]);
    expect(words("掃除機と推し活とサンドバッグとタコ殴り", known).find((w) => w.surface === "掃除機")?.new).toBeUndefined();
    expect(words("その話、もっと深掘ったら面白そうっていう感じ。", known).find((w) => w.surface === "深掘ったら")?.new).toBe(true);
    expect(words("赤の他人と働き始めた").some((w) => "new" in w)).toBe(false);
  });
});

it("helpers", () => {
  expect(renyoNoun("掘る", "五段-ラ行")).toBe("掘り");
  expect(renyoNoun("食べる", "下一段-バ行")).toBe("食べ");
  expect(readingFits("ひとき", ["にんき"])).toBe(false);
  expect(readingFits("ふかほり", ["ふかぼり"])).toBe(true);
});
