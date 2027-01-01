import { describe, expect, it, vi } from "vitest";
import { rubySpans, withRuby } from "@/lib/ruby";
import { counted } from "../../pipeline/podcast/counters.mjs";
import { bitrateFor, sentences } from "../../pipeline/podcast/transcript.mjs";
import { BLOCK, englishLoader, loadReader } from "../../web/src/listen/reader";

const stream = [..."、今日は映画を。見た"].map((text, i) => ({ text, start: i, end: i + 1 }));
const cut: Record<string, { surface: string; reading?: string }[]> = {
  "今日は映画を。": [{ surface: "今日", reading: "きょう" }, { surface: "は" }, { surface: "映画", reading: "えいが" }, { surface: "を" }, { surface: "。" }],
  見た: [{ surface: "見た", reading: "みた" }],
};

describe("sentences", () => {
  it("gives every word its time from the transcription, inside its sentence", () => {
    const s = sentences([{ start: 0.9, end: 8.1, text: "今日は映画を。", speaker: "A" }, { start: 8.2, end: 10, text: "見た" }], stream, (t: string) => cut[t]);
    expect(s[0].words.map((w: { text: string; start_ms: number; end_ms: number }) => [w.text, w.start_ms, w.end_ms])).toEqual([["今日", 1000, 3000], ["は", 3000, 4000], ["映画", 4000, 6000], ["を", 6000, 7000], ["。", 7000, 8000]]);
    expect(s[1]).toEqual({ text: "見た", start_ms: 8200, end_ms: 10000, speaker: null, words: [{ text: "見た", start_ms: 8200, end_ms: 10000, reading: "みた" }] });
  });
  it("a word the transcription doesn't have keeps the place before it, never leaving the sentence", () => {
    const s = sentences([{ start: 1, end: 3, text: "今X日" }], stream, () => [{ surface: "今" }, { surface: "X" }, { surface: "日" }]);
    for (const w of s[0].words) expect(w.start_ms >= 1000 && w.end_ms <= 3000 && w.end_ms >= w.start_ms).toBe(true);
  });
  it("lowers the bitrate only for episodes too long for one 100 MB file", () => {
    expect([bitrateFor(3600), bitrateFor(3.5 * 3600), bitrateFor(5 * 3600), bitrateFor(10 * 3600)]).toEqual([64, 64, 40, null]);
  });
});

describe("furigana", () => {
  const spans = rubySpans([{ text: "引っ越し", reading: "ひっこし" }, { text: "は" }, { text: "今日", reading: "きょう" }]);
  it("sits over the kanji only, wherever the word starts", () => {
    expect(spans).toEqual([[0, 1, "ひ"], [2, 1, "こ"], [5, 2, "きょう"]]);
    expect(withRuby("今日", 5, spans)).toEqual([{ text: "今日", rt: "きょう" }]);
    expect(withRuby("引っ越し", 0, spans)).toEqual([{ text: "引", rt: "ひ" }, { text: "っ" }, { text: "越", rt: "こ" }, { text: "し" }]);
  });
  it("a reading that the transcript's own word cuts in two is left out, and no text is lost", () => {
    expect(withRuby("今", 5, spans)).toEqual([{ text: "今" }]);
    expect(withRuby("日", 6, spans)).toEqual([{ text: "日" }]);
  });
});

describe("numbers with a counter", () => {
  const read = (...w: string[]) => counted(w.map((surface) => ({ surface, reading: "?" }))).map((x: { surface: string; reading?: string }) => `${x.surface} ${x.reading ?? "-"}`).join(", ");
  it("are one word with the reading people say", () => {
    const cases: [string[], string][] = [
      [["一", "人"], "ひとり"], [["二", "人"], "ふたり"], [["四", "人"], "よにん"], [["二", "十", "人"], "にじゅうにん"], [["一", "匹"], "いっぴき"], [["三", "匹"], "さんびき"],
      [["十", "一", "匹"], "じゅういっぴき"], [["二", "本"], "にほん"], [["何", "本"], "なんぼん"], [["三", "十", "分"], "さんじゅっぷん"], [["十", "分間"], "じゅっぷんかん"], [["三", "階"], "さんがい"],
      [["一", "回"], "いっかい"], [["一", "歳"], "いっさい"], [["六", "歳"], "ろくさい"], [["二", "十", "歳"], "はたち"], [["四", "時"], "よじ"], [["九", "時"], "くじ"], [["一", "日"], "いちにち"],
      [["二", "日"], "ふつか"], [["二", "十", "日"], "はつか"], [["十", "九", "日"], "じゅうくにち"], [["十", "七", "日"], "じゅうしちにち"], [["一", "日間"], "いちにちかん"], [["一", "週間"], "いっしゅうかん"], [["六", "百", "円"], "ろっぴゃくえん"], [["三", "百"], "さんびゃく"], [["八", "千", "円"], "はっせんえん"],
    ];
    for (const [w, reading] of cases) expect(read(...w)).toBe(`${w.join("")} ${reading}`);
  });
  it("leaves alone what it does not know, and never loses a character", () => {
    expect(read("十月", "一", "日")).toBe("十月 ?, 一日 ついたち");
    expect(read("3", "本", "と", "1", "人")).toBe("3 ?, 本 ぼん, と ?, 1 ?, 人 -");
    expect(read("一", "人前")).toBe("一 ?, 人前 ?");
    expect(read("二", "三", "人")).toBe("二 ?, 三 ?, 人 ?");
    expect(read("何", "が", "一")).toBe("何 ?, が ?, 一 ?");
  });
});

describe("the reader", () => {
  it("English is off and furigana on until the learner changes them", () => {
    expect([loadReader(null), loadReader("{"), loadReader("null"), loadReader('{"english":true,"furigana":false}')]).toEqual([
      { english: false, furigana: true }, { english: false, furigana: true }, { english: false, furigana: true }, { english: true, furigana: false },
    ]);
  });
  it("asks for each block of English once, two at a time, and again only when asked after a failure", async () => {
    const calls: [number, number, number, (ok: boolean) => void][] = [];
    const send = vi.fn((t: number, from: number, n: number) => new Promise<void>((ok, no) => calls.push([t, from, n, (good) => (good ? ok() : no(new Error()))])));
    const l = englishLoader(send, () => undefined);
    for (const s of [0, 1, BLOCK, BLOCK * 2]) l.want(7, s);
    expect(calls.map((c) => c.slice(0, 3))).toEqual([[7, 0, BLOCK], [7, BLOCK, BLOCK]]);
    calls[0][3](false);
    await vi.waitFor(() => expect(calls).toHaveLength(3));
    expect(l.status(7, 5)).toBe("failed");
    l.want(7, 5);
    calls[1][3](true);
    calls[2][3](true);
    await vi.waitFor(() => expect(l.status(7, BLOCK)).toBeNull());
    expect(calls).toHaveLength(3);
    l.want(7, 5, true);
    expect(calls).toHaveLength(4);
  });
});
