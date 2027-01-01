import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { listeningProgress, playerUrl, sentenceAt, shadowingRecordingDurationMs, wordAt } from "@/lib/listen";
import { boldSentence, dictionaryReading, noteWord } from "@/server/listen/cards";
import { sniffImage } from "@/server/listen/covers";
import { cutFrames, frameAt, id3Size, syncAt } from "@/server/listen/mp3";
import { parseRange } from "@/worker/listen";

const ROOT = path.resolve(__dirname, "../..");
const MP3 = new Uint8Array(readFileSync(path.join(ROOT, "tests/fixtures/listen/chapter-01.mp3")));

/** MPEG-1 Layer III, 128 kbps, 44.1 kHz, mono: 417-byte frames of 1152 samples (26.12 ms). */
function synthetic(frames: number, id3 = 0): Uint8Array {
  const head = id3 ? [0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, id3, ...new Array(id3).fill(0)] : [];
  const out = new Uint8Array(head.length + frames * 417);
  out.set(head);
  for (let f = 0; f < frames; f++) {
    const i = head.length + f * 417;
    out.set([0xff, 0xfb, 0x90, 0xc0], i);
    out[i + 4] = f % 256; // a frame number, to check which frames a cut kept
  }
  return out;
}

describe("mp3 frames", () => {
  it("reads frame headers and skips ID3", () => {
    const b = synthetic(10, 20);
    expect(id3Size(b)).toBe(30);
    expect(syncAt(b)).toBe(30);
    const f = frameAt(b, 30)!;
    expect(f.length).toBe(417);
    expect(f.durationMs).toBeCloseTo(26.12, 1);
    expect(frameAt(b, 31)).toBeNull();
  });

  it("cuts whole frames overlapping the window", () => {
    const b = synthetic(100);
    const cut = cutFrames(b, 0, 100, 200); // frames 3..7 overlap 100–200 ms
    expect(cut.byteLength % 417).toBe(0);
    expect(cut[4]).toBe(3);
    expect(cut[cut.byteLength - 417 + 4]).toBe(7);
    // A window inside a byte range that starts mid-chapter: t0 is the range's start time.
    const tail = b.slice(417 * 50);
    expect(cutFrames(tail, 50 * 26.122, 50 * 26.122, 50 * 26.122 + 30)[4]).toBe(50);
    expect(cutFrames(new TextEncoder().encode("not audio at all"), 0, 0, 1000).byteLength).toBe(0);
  });

  it("cuts the fixture chapter to about the asked length", () => {
    const cut = cutFrames(MP3, 0, 1000, 3000);
    expect(cut[0]).toBe(0xff);
    let ms = 0;
    for (let i = 0; i < cut.length; ) {
      const f = frameAt(cut, i)!;
      expect(f).not.toBeNull();
      ms += f.durationMs;
      i += f.length;
    }
    expect(ms).toBeGreaterThan(1990);
    expect(ms).toBeLessThan(2100);
  });
});

describe("Listen helpers", () => {
  const words = [
    { id: 1, sentenceId: 1, index: 0, text: "a", startMs: 0, endMs: 100, confidence: null, speaker: null },
    { id: 2, sentenceId: 1, index: 1, text: "b", startMs: 150, endMs: 300, confidence: null, speaker: null },
  ];
  const sentences = [
    { id: 1, index: 0, text: "ab", startMs: 0, endMs: 300, speaker: null, words },
    { id: 2, index: 1, text: "c", startMs: 500, endMs: 900, speaker: null, words: [] },
  ];

  it("finds the sentence and word at a time", () => {
    expect(sentenceAt(sentences, 120)).toBe(0);
    expect(sentenceAt(sentences, 600)).toBe(1);
    expect(wordAt(words, 50)).toBe(0);
    expect(wordAt(words, 200)).toBe(1);
  });

  it("player links, bold sentences and recording lengths", () => {
    expect(playerUrl(3)).toBe("/listen/book/3");
    expect(playerUrl(3, 7, 1200)).toBe("/listen/book/3?track=7&t=1200");
    expect(boldSentence("私の私", "私", 2)).toBe("私の<b>私</b>");
    expect(boldSentence("a<b", "b")).toBe("a&lt;<b>b</b>");
    expect(shadowingRecordingDurationMs(0, 1000)).toBe(3000);
    expect(shadowingRecordingDurationMs(0, 4000)).toBe(5500);
  });

  it("a card's word and reading are always one form", () => {
    expect(dictionaryReading("流れ込んで", "ながれこんで", "流れ込む")).toBe("ながれこむ");
    expect(dictionaryReading("行った", "いった", "行く")).toBe("いく");
    expect(dictionaryReading("良かった", "よかった", "良い")).toBe("よい");
    expect(dictionaryReading("見ていた", "ミテイタ", "見る")).toBe("みる");
    expect(dictionaryReading("見た", "みる", "見る")).toBe("みる"); // already the dictionary form's reading
    expect(dictionaryReading("部品", "ぶひん", "部品")).toBe("ぶひん");
    // A surface that is the dictionary form's stem: an already-dictionary reading is kept, a stem reading completed.
    expect(dictionaryReading("食べ", "たべる", "食べる")).toBe("たべる");
    expect(dictionaryReading("食べ", "たべ", "食べる")).toBe("たべる");
    // Nothing to derive: the reading exactly as given, katakana included.
    expect(dictionaryReading("コンビニ", "コンビニ", "コンビニ")).toBe("コンビニ");
    expect(dictionaryReading("来た", "きた", "来る")).toBeNull();
    expect(dictionaryReading("した", "した", "する")).toBeNull();
    expect(dictionaryReading("食べた", "のんだ", "食べる")).toBeNull();
    const ex = { wordForm: "", reading: "", dictionaryForm: "", definitionEn: "", explanationJa: "", contextEn: "" };
    expect(noteWord({ word: "流れ込んで", explanation: { ...ex, reading: "ながれこんで", dictionaryForm: "流れ込む" } })).toEqual({ word_form: "流れ込む", reading: "ながれこむ" });
    expect(noteWord({ word: "来た", explanation: { ...ex, reading: "きた", dictionaryForm: "来る" } })).toEqual({ word_form: "来た", reading: "きた" });
    expect(noteWord({ word: "コンビニ", explanation: { ...ex, reading: "コンビニ", dictionaryForm: "コンビニ" } })).toEqual({ word_form: "コンビニ", reading: "コンビニ" });
  });

  it("listening progress counts finished chapters", () => {
    expect(listeningProgress({ kind: "book", beforeMs: 1000, positionMs: 1500, trackDurationMs: 3000, totalDurationMs: 4000 }).fraction).toBeCloseTo(0.625);
    expect(listeningProgress({ kind: "book", beforeMs: 0, positionMs: 9000, trackDurationMs: 3000, totalDurationMs: 4000 }).listenedMs).toBe(3000);
    expect(listeningProgress({ kind: "podcast", beforeMs: 1000, positionMs: 1500, trackDurationMs: 3000, totalDurationMs: 4000 }).fraction).toBe(0.5);
  });

  it("sniffs image types and parses ranges", () => {
    expect(sniffImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
    expect(sniffImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImage(new TextEncoder().encode("<svg></svg>"))).toBeNull();
    expect(parseRange("bytes=0-9", 100)).toEqual({ offset: 0, length: 10 });
    expect(parseRange("bytes=-10", 100)).toEqual({ offset: 90, length: 10 });
    expect(parseRange("bytes=200-", 100)).toBe("unsatisfiable");
    expect(parseRange(null, 100)).toBeNull();
  });
});
