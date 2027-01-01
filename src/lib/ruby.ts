// Furigana placement, shared by 見る's lines (web/src/lines.ts) and 聴く's transcripts (server-made spans).

const KANJI = /[一-鿿々〆ヶ]/;
export const toHiragana = (s: string) => s.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));

/** Furigana placement: the surface split into parts, kanji runs carrying their reading. 引っ越し/ひっこし →
 *  引(ひ) っ 越(こ) し. When the kana around the kanji don't line up with the reading, the whole word gets it. */
export function rubyParts(surface: string, reading: string | undefined): { text: string; rt?: string }[] {
  if (!reading || !KANJI.test(surface)) return [{ text: surface }];
  const runs = surface.match(/[一-鿿々〆ヶ]+|[^一-鿿々〆ヶ]+/g) ?? [surface];
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^${runs.map((r) => (KANJI.test(r) ? "(.+?)" : esc(toHiragana(r)))).join("")}$`);
  const m = re.exec(toHiragana(reading));
  if (!m) return [{ text: surface, rt: reading }];
  let g = 1;
  return runs.map((r) => (KANJI.test(r) ? { text: r, rt: m[g++] } : { text: r }));
}

/** [start, length, reading] of one kanji run, in the sentence's characters. */
export type RubySpan = [number, number, string];

/** The furigana spans of a sentence from its words in order (their surfaces spell the sentence). */
export function rubySpans(words: { text: string; reading?: string }[]): RubySpan[] {
  const out: RubySpan[] = [];
  let at = 0;
  for (const w of words) {
    for (const p of rubyParts(w.text, w.reading)) {
      if (p.rt) out.push([at, p.text.length, p.rt]);
      at += p.text.length;
    }
  }
  return out;
}

/** One stretch of a sentence (`from`, `text`) cut into plain and ruby parts. A span that runs over its edge is left
 *  out: the transcript's words and the furigana's may be cut differently, and half a reading would be wrong. */
export function withRuby(text: string, from: number, spans: RubySpan[]): { text: string; rt?: string }[] {
  const out: { text: string; rt?: string }[] = [];
  let pos = 0;
  for (const [s, n, rt] of spans) {
    const a = s - from;
    if (a < pos || a + n > text.length) continue;
    if (a > pos) out.push({ text: text.slice(pos, a) });
    out.push({ text: text.slice(a, a + n), rt });
    pos = a + n;
  }
  if (pos < text.length || !out.length) out.push({ text: text.slice(pos) });
  return out;
}
