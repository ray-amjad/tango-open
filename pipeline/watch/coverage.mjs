// Caption coverage, shared by score.mjs (candidate pre-score), corpus.mjs (the fixed per-domain corpus) and
// card-coverage.mjs (daily card coverage per domain). Pure: no kuromoji here, callers pass its tokens in, so the
// maths is unit-tested from the repo root (tests/unit/watch-coverage.test.ts).
//
// Coverage = 100 × (1 − unknown ÷ content tokens) of a video's captions. A content token is any kuromoji token that is
// not a symbol (記号), a number (数) or a proper noun (固有名詞) and whose lemma has Japanese in it. A lemma is unknown
// when it is not in known.json and is not all katakana (loanwords count as known). Auto-captions make it a LOWER bound.

const KATA = /^[゠-ヿー・]+$/
const JP = /[぀-ヿ一-鿿]/
/** A bracketed sound / speaker tag in a caption: [咳払い], ［音楽］, (拍手), （笑）. */
const TAG = /[[［(（【][^\]］)）】]{1,20}[\]］)）】]/g

/** The caption text of a .vtt: cue lines only, inline tags stripped, each distinct line once (auto-captions repeat lines). */
export function captionLines(vtt) {
  const seen = new Set(), lines = []
  for (const l of vtt.split('\n')) {
    const t = l.replace(/<[^>]+>/g, '').trim()
    if (!t || /-->|^WEBVTT|^Kind:|^Language:/.test(t) || seen.has(t)) continue
    seen.add(t); lines.push(t)
  }
  return lines
}

/** The text inside every bracketed tag of `text` (to keep caption noise like [咳払い] out of the missing words). */
export const tagTexts = (text) => (text.match(TAG) || []).map((m) => m.slice(1, -1))

/** The lemma of one content token, or null when the token is not content. */
export function contentLemma(t) {
  if (t.pos === '記号' || t.pos_detail_1 === '数' || t.pos_detail_1 === '固有名詞') return null
  const l = t.basic_form !== '*' ? t.basic_form : t.surface_form
  return JP.test(l) ? l : null
}

export const isLoanword = (lemma) => KATA.test(lemma)

/** Content-lemma counts of a token list: { lemma: count }. */
export function lemmaCounts(tokens) {
  const c = {}
  for (const t of tokens) {
    const l = contentLemma(t)
    if (l !== null) c[l] = (c[l] || 0) + 1
  }
  return c
}

/** { total, unknown, coverage (0–100, 1 dp) } of one video's lemma counts against the known set. */
export function videoCoverage(lemmas, known) {
  let total = 0, unknown = 0
  for (const [l, n] of Object.entries(lemmas)) {
    total += n
    if (!known.has(l) && !isLoanword(l)) unknown += n
  }
  return { total, unknown, coverage: +(100 * (1 - unknown / Math.max(total, 1))).toFixed(1) }
}

export function median(xs) {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

/** One domain's card coverage: the median video coverage, and the `top` unknown lemmas by how often they are spoken
 *  across the domain's videos (ties: in more videos first, then the lemma). `noise` counts (bracketed tags) are
 *  subtracted first, so a sound tag never shows up as a missing word. */
export function domainCoverage(videos, known, top = 8) {
  const covs = [], miss = new Map()
  for (const v of videos) {
    covs.push(videoCoverage(v.lemmas, known).coverage)
    for (const [l, n] of Object.entries(v.lemmas)) {
      if (known.has(l) || isLoanword(l)) continue
      const spoken = n - (v.noise?.[l] || 0)
      if (spoken <= 0) continue
      const m = miss.get(l) || { word: l, count: 0, videos: 0 }
      m.count += spoken; m.videos++
      miss.set(l, m)
    }
  }
  const med = median(covs)
  return {
    coverage: med === null ? null : +med.toFixed(1),
    videos: videos.length,
    missing: [...miss.values()].sort((a, b) => b.count - a.count || b.videos - a.videos || (a.word < b.word ? -1 : a.word > b.word ? 1 : 0)).slice(0, top),
  }
}
