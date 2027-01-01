// Podcast sentences (pipeline/podcast/shared.mjs; 見る lines use words.mjs here): kuromoji tokens → word tokens
// ({surface, reading?, base?, new?}). Pure (no kuromoji here, callers pass its tokens in) so it is unit-tested from the repo root (tests/unit/watch-line-tokens.test.ts).
//
// A word is a kuromoji token plus what hangs off it, so a tap gets 増やさず or 迎える, not 増やさ + ず: auxiliaries
// (助動詞), non-independent verbs and suffixes (動詞/形容詞 非自立, 接尾) and the て/で/ば joining particle attach to the
// verb or adjective before them. reading: hiragana, only for words with kanji (furigana). base: the head's dictionary
// form when it differs. new: the head is not a particle/auxiliary and its lemma is a content word (coverage.mjs contentLemma) that is not in the known
// set and not a katakana loanword (the same rule as the coverage numbers), given only when a known set is passed.
import { contentLemma, isLoanword } from './coverage.mjs'

const KANJI = /[一-鿿々〆ヶ]/
export const hira = (s) => s.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60))

/** put_video_lines' caps (src/server/watchLines.ts, from CUE_TEXT_MAX): a token's surface and base at most the longest
 *  line, a reading at most 4× that. A surface can't exceed its line; a base or reading over the cap is left out rather
 *  than have the whole batch refused. */
export const MAX_TOKEN_CHARS = 2000
export const MAX_READING_CHARS = MAX_TOKEN_CHARS * 4

/** Particles and auxiliaries are never "new" (they are grammar, and kana: no furigana to show). */
const FUNCTION_POS = new Set(['助詞', '助動詞', '記号', 'フィラー', '接続詞', '連体詞'])
const isHead = (t) => t.pos === '動詞' || t.pos === '形容詞'
/** True when `t` attaches to the word before it (whose head is a verb or adjective). */
function attaches (t) {
  if (t.pos === '助動詞') return true
  if ((t.pos === '動詞' || t.pos === '形容詞') && (t.pos_detail_1 === '非自立' || t.pos_detail_1 === '接尾')) return true
  if (t.pos === '助詞' && t.pos_detail_1 === '接続助詞' && /^(て|で|ば)$/.test(t.surface_form)) return true
  return false
}

const readingOf = (t) => (t.reading && t.reading !== '*' ? hira(t.reading) : hira(t.surface_form))

/**
 * @param {Array<{surface_form: string, pos: string, pos_detail_1?: string, basic_form?: string, reading?: string}>} toks kuromoji tokens of ONE line
 * @param {Set<string> | null} known the learner's known lemmas (lib/known.json), or null to leave `new` out
 * @returns {Array<{surface: string, reading?: string, base?: string, new?: boolean}>}
 */
export function lineTokens (toks, known = null) {
  const words = []
  for (const t of toks) {
    const last = words[words.length - 1]
    if (last && last.headIsVerb && attaches(t)) {
      last.surface += t.surface_form
      last.reading += readingOf(t)
      continue
    }
    words.push({ surface: t.surface_form, reading: readingOf(t), head: t, headIsVerb: isHead(t) })
  }
  return words.map((w) => {
    /** @type {{surface: string, reading?: string, base?: string, new?: boolean}} */
    const out = { surface: w.surface }
    if (KANJI.test(w.surface) && w.reading && w.reading !== w.surface && w.reading.length <= MAX_READING_CHARS) out.reading = w.reading
    const base = w.head.basic_form && w.head.basic_form !== '*' ? w.head.basic_form : null
    if (base && base !== w.surface && base.length <= MAX_TOKEN_CHARS) out.base = base
    if (known && !FUNCTION_POS.has(w.head.pos)) {
      const lemma = contentLemma(w.head)
      if (lemma !== null && !known.has(lemma) && !isLoanword(lemma)) out.new = true
    }
    return out
  })
}

/** Bytes of one write call's input: small, so a failed call loses little and stays under any client's cap. */
export const BATCH_BYTES = 30_000

/** Lines in order, in batches whose JSON stays under `max` UTF-8 bytes (a line bigger than that goes alone). Bytes,
 *  not string length: a Japanese character is 1 UTF-16 unit but 3 bytes on the wire. */
export function batches (lines, max = BATCH_BYTES) {
  const out = []
  let cur = []
  let size = 0
  for (const l of lines) {
    const n = Buffer.byteLength(JSON.stringify(l), 'utf8') + 1
    if (cur.length && size + n > max) { out.push(cur); cur = []; size = 0 }
    cur.push(l)
    size += n
  }
  if (cur.length) out.push(cur)
  return out
}
