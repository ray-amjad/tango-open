// Morae in Japanese text, from kuromoji readings (symbols skipped, small kana not counted).
import { tk } from './tokenizer.mjs'
const SMALL = new Set('ゃゅょぁぃぅぇぉゎャュョァィゥェォヮ')
export function countMorae(text) {
  let n = 0
  for (const t of tk.tokenize(text.replace(/<[^>]+>/g, ''))) {
    if (t.pos === '記号') continue
    const r = t.reading && t.reading !== '*' ? t.reading : t.surface_form
    for (const c of r) if (!SMALL.has(c) && c !== '・') n++
  }
  return n
}
