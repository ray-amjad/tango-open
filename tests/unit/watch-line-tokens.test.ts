import { describe, expect, it } from "vitest";
// pipeline/watch/line-tokens.mjs: kuromoji tokens → put_video_lines word tokens (lines.mjs).
import { batches, hira, lineTokens, MAX_TOKEN_CHARS } from "../../pipeline/watch/line-tokens.mjs";
import { CUE_TEXT_MAX } from "@/lib/contract";
import { LineTokenSchema, PutLinesShape } from "@/server/watchLines";
import { z } from "zod";

type Tok = { surface_form: string; pos: string; pos_detail_1: string; basic_form: string; reading?: string };
const t = (surface_form: string, pos: string, pos_detail_1: string, basic_form = surface_form, reading?: string): Tok => ({ surface_form, pos, pos_detail_1, basic_form, reading });

// 余計な仕事を増やさず、定時を迎えること。 as kuromoji (IPADIC) splits it.
const LINE = [
  t("余計", "名詞", "形容動詞語幹", "余計", "ヨケイ"),
  t("な", "助動詞", "*", "だ", "ナ"),
  t("仕事", "名詞", "サ変接続", "仕事", "シゴト"),
  t("を", "助詞", "格助詞", "を", "ヲ"),
  t("増やさ", "動詞", "自立", "増やす", "フヤサ"),
  t("ず", "助動詞", "*", "ぬ", "ズ"),
  t("、", "記号", "読点", "、", "、"),
  t("定時", "名詞", "一般", "定時", "テイジ"),
  t("を", "助詞", "格助詞", "を", "ヲ"),
  t("迎える", "動詞", "自立", "迎える", "ムカエル"),
  t("こと", "名詞", "非自立", "こと", "コト"),
  t("。", "記号", "句点", "。", "。"),
];

describe("lineTokens", () => {
  it("keeps the line's text, gives hiragana readings to kanji words, and attaches auxiliaries to verbs", () => {
    const out = lineTokens(LINE);
    expect(out.map((w: { surface: string }) => w.surface).join("")).toBe("余計な仕事を増やさず、定時を迎えること。");
    expect(out).toContainEqual({ surface: "増やさず", reading: "ふやさず", base: "増やす" });
    expect(out).toContainEqual({ surface: "迎える", reading: "むかえる" });
    expect(out).toContainEqual({ surface: "を" });
    // な after a noun stays its own token (only verbs and adjectives take attachments).
    expect(out.slice(0, 2)).toEqual([{ surface: "余計", reading: "よけい" }, { surface: "な", base: "だ" }]);
  });

  it("joins て and non-independent verbs: してしまいました", () => {
    const out = lineTokens([
      t("し", "動詞", "自立", "する", "シ"),
      t("て", "助詞", "接続助詞", "て", "テ"),
      t("しまい", "動詞", "非自立", "しまう", "シマイ"),
      t("まし", "助動詞", "*", "ます", "マシ"),
      t("た", "助動詞", "*", "た", "タ"),
    ]);
    expect(out).toEqual([{ surface: "してしまいました", base: "する" }]);
  });

  it("marks new words from the known set: content words only, loanwords count as known", () => {
    const known = new Set(["仕事", "迎える"]);
    const out = lineTokens([...LINE, t("リサイクル", "名詞", "一般", "リサイクル", "リサイクル")], known);
    const isNew = (s: string) => out.find((w: { surface: string }) => w.surface === s)?.new === true;
    expect(isNew("余計")).toBe(true);
    expect(isNew("増やさず")).toBe(true);
    expect(isNew("定時")).toBe(true);
    expect(isNew("仕事")).toBe(false);
    expect(isNew("迎える")).toBe(false);
    expect(isNew("を")).toBe(false);
    expect(isNew("リサイクル")).toBe(false);
    // Without a known set, no flag at all.
    expect(lineTokens(LINE).some((w: { new?: boolean }) => "new" in w)).toBe(false);
  });

  it("a long Latin run or URL (one kuromoji token) is a token put_video_lines accepts", () => {
    const url = "https://example.com/" + "a".repeat(300);
    const out = lineTokens([t("見て", "動詞", "自立", "見る", "ミテ"), t(url, "名詞", "固有名詞", "*")]);
    expect(out[1]).toEqual({ surface: url });
    for (const tok of out) expect(LineTokenSchema.safeParse(tok).success).toBe(true);
    // The longest valid line, one character per token, fits too: the caps are the line's.
    const line = "あ".repeat(CUE_TEXT_MAX);
    const many = lineTokens([...line].map((c) => t(c, "名詞", "一般", c, c)));
    expect(z.object(PutLinesShape).safeParse({ video_id: "v", lines: [{ index: 0, en: "x", tokens: many }] }).success).toBe(true);
    expect(MAX_TOKEN_CHARS).toBe(CUE_TEXT_MAX);
  });

  it("hira and batches", () => {
    expect(hira("フヤサズ")).toBe("ふやさず");
    const lines = Array.from({ length: 10 }, (_, i) => ({ index: i, en: "x".repeat(100) }));
    const b = batches(lines, 400);
    expect(b.flat()).toEqual(lines);
    expect(b.every((x: unknown[]) => JSON.stringify(x).length <= 400 + x.length)).toBe(true);
    expect(b.length).toBeGreaterThan(1);
  });

  it("batches by UTF-8 bytes: Japanese text is 3 bytes a character", () => {
    const lines = Array.from({ length: 10 }, (_, i) => ({ index: i, en: "定時を迎える".repeat(20) }));
    const bytes = (x: unknown) => Buffer.byteLength(JSON.stringify(x), "utf8");
    const b = batches(lines, 1000);
    expect(b.flat()).toEqual(lines);
    for (const x of b) expect(bytes(x)).toBeLessThanOrEqual(1000 + x.length);
    // Each line is ~140 characters but ~380 bytes: by string length 7 would fit in a batch, by bytes only 2 do.
    expect(b.every((x: unknown[]) => x.length <= 2)).toBe(true);
  });
});
