// Regenerates book.json (the 聴く fixture book) from transcription.json, the character-timed output of
// a speech-to-text run on chapter-01.mp3 (synthetic speech of three invented sentences).
// Words: Intl.Segmenter with a few merges standing in for a real Japanese tokenizer; each word spans its characters' times. Sentences end at 。.
// Run: node tests/fixtures/listen/generate.mjs
import { readFileSync, writeFileSync } from "node:fs";

const dir = new URL(".", import.meta.url);
const tr = JSON.parse(readFileSync(new URL("transcription.json", dir), "utf8"));
const chars = tr.words; // one entry per character, in order
const MERGE = ["流れ込んで", "落ち着いて", "聞いていた", "言った", "直せる"];

const segs = [...new Intl.Segmenter("ja", { granularity: "word" }).segment(tr.text)].map((s) => s.segment);
const words = [];
for (let i = 0; i < segs.length; i++) {
  const m = MERGE.find((w) => segs.slice(i).join("").startsWith(w) && w.startsWith(segs[i]));
  if (m) {
    let acc = "";
    while (acc.length < m.length) acc += segs[i++];
    i--;
    words.push(acc);
  } else words.push(segs[i]);
}

let c = 0;
const timed = words.map((text) => {
  const span = chars.slice(c, c + text.length);
  c += text.length;
  return { text, start_ms: Math.round(span[0].start * 1000), end_ms: Math.round(Math.max(...span.map((x) => x.end)) * 1000) };
});

const sentences = [];
let cur = [];
for (const w of timed) {
  cur.push(w);
  if (w.text === "。") {
    sentences.push(cur);
    cur = [];
  }
}
if (cur.length) sentences.push(cur);

const book = {
  book: { slug: "fixture-listen-001", title: "テスト朗読 朝のコンビニ", author: "Tango fixture", shelf: "listening" },
  tracks: [
    {
      filename: "chapter-01.mp3",
      title: "第1章",
      duration_ms: Math.round(tr.duration * 1000),
      sentences: sentences.map((ws) => ({
        text: ws.map((w) => w.text).join(""),
        start_ms: ws[0].start_ms,
        end_ms: ws[ws.length - 1].end_ms,
        words: ws,
      })),
    },
  ],
  // English for the first two sentences; the third has none, so a double tap shows "No translation yet".
  translations: { 0: "Morning light is quietly pouring onto the road in front of the convenience store.", 1: "The manager said that staying calm is the one and only trick to repairing the parts of an old clock." },
  // Seeded into explanation_cache (provider_version "fixture:…", found by word + sentence like an imported row), so
  // tapping these words works locally without Workers AI.
  explanations: [
    { word: "流れ込んで", reading: "ながれこんで", dictionaryForm: "流れ込む", definitionEn: "to flow into; to pour in", explanationJa: "外から中へ流れて入ること", contextEn: "Morning light pours onto the road." },
    { word: "振る舞う", reading: "ふるまう", dictionaryForm: "振る舞う", definitionEn: "to behave; to act (a part)", explanationJa: "人前である態度をとること", contextEn: "Acting calmly while repairing the clock." },
    { word: "部品", reading: "ぶひん", dictionaryForm: "部品", definitionEn: "part; component", explanationJa: "機械などを組み立てる一つ一つの物", contextEn: "The parts of an old clock." },
    { word: "唯一", reading: "ゆいいつ", dictionaryForm: "唯一", definitionEn: "the only; sole", explanationJa: "ただ一つだけであること", contextEn: "The one and only trick." },
    { word: "不思議", reading: "ふしぎ", dictionaryForm: "不思議", definitionEn: "strange; mysterious", explanationJa: "わけがわからないこと", contextEn: "Tanaka listened as if the story were strange." },
  ],
};
writeFileSync(new URL("book.json", dir), `${JSON.stringify(book, null, 2)}\n`);
console.log(sentences.map((s) => s.map((w) => w.text).join("|")).join("\n"));
