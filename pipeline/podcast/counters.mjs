// Readings of numbers with a counter. kuromoji reads each piece alone (一|人 いち|にん, 一|匹 いち|ひき), which is wrong for
// the commonest words in speech. Pure, so it is unit-tested (tests/unit/podcast-transcript.test.ts).
const DIGIT = ['', 'いち', 'に', 'さん', 'よん', 'ご', 'ろく', 'なな', 'はち', 'きゅう']
const KANJI_DIGIT = '〇一二三四五六七八九'
const UNIT = { 十: 10, 百: 100, 千: 1000 }
const ARABIC = /^[0-9０-９]+$/
const KANJI_NUMBER = /^(?:[二三四五六七八九]?千)?(?:[二三四五六七八九]?百)?(?:[二三四五六七八九]?十)?[一二三四五六七八九]?$/

/** Up to 9999, in kanji units or plain digits → its value, or null (二三, 十十). */
export function numberOf (s) {
  if (!s) return null
  if (ARABIC.test(s)) return s.length > 4 ? null : Number(s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))) || null
  if (!KANJI_NUMBER.test(s)) return null
  let n = 0
  let d = 0
  for (const c of s) {
    if (UNIT[c]) { n += (d || 1) * UNIT[c]; d = 0 } else d = KANJI_DIGIT.indexOf(c)
  }
  return n + d
}

const HUNDRED = { 1: 'ひゃく', 3: 'さんびゃく', 6: 'ろっぴゃく', 8: 'はっぴゃく' }
const THOUSAND = { 1: 'せん', 3: 'さんぜん', 8: 'はっせん' }
/** The number's parts, biggest first: 361 → さんびゃく ろくじゅう いち. */
function parts (n) {
  const [th, h, t, d] = [Math.floor(n / 1000), Math.floor(n / 100) % 10, Math.floor(n / 10) % 10, n % 10]
  return [
    ...(th ? [THOUSAND[th] ?? `${DIGIT[th]}せん`] : []), ...(h ? [HUNDRED[h] ?? `${DIGIT[h]}ひゃく`] : []),
    ...(t ? [`${t > 1 ? DIGIT[t] : ''}じゅう`] : []), ...(d ? [DIGIT[d]] : []),
  ]
}
/** What the number ends in, which decides the sound change: 1..9, 10, 100 or 1000; 0 is 何. */
const ending = (n) => (n === 0 ? 0 : n % 10 || (n % 100 ? 10 : n % 1000 ? 100 : 1000))

// `small`: endings whose last sound becomes っ. `change`: another reading of the counter after these endings.
// `own`: another reading of the number itself.
const k = (r, b) => ({ r, small: [1, 6, 8, 10, 100], change: b ? [[b, [3, 1000, 0]]] : [] })
const s = (r) => ({ r, small: [1, 8, 10] })
const h = (r, p, b) => ({ r, small: [1, 6, 8, 10, 100], change: [[p, [1, 6, 8, 10, 100]], [b, [3, 1000, 0]]] })
const plain = (r, own) => ({ r, own })
const COUNTERS = {
  匹: h('ひき', 'ぴき', 'びき'), 本: h('ほん', 'ぽん', 'ぼん'), 杯: h('はい', 'ぱい', 'ばい'),
  分: { r: 'ふん', small: [1, 6, 8, 10, 100], change: [['ぷん', [1, 3, 4, 6, 8, 10, 100, 1000, 0]]] },
  回: k('かい'), 階: k('かい', 'がい'), 個: k('こ'), 軒: k('けん', 'げん'),
  歳: s('さい'), 才: s('さい'), 冊: s('さつ'), 週: s('しゅう'), 章: s('しょう'), 頭: s('とう'), 着: s('ちゃく'), 点: s('てん'), 通: s('つう'),
  人: plain('にん', { 4: 'よ' }), 時: plain('じ', { 4: 'よ', 7: 'しち', 9: 'く' }), 年: plain('ねん', { 4: 'よ' }),
  円: plain('えん'), 枚: plain('まい'), 度: plain('ど'), 台: plain('だい'), 番: plain('ばん'), 日: plain('にち', { 7: 'しち', 9: 'く' }),
}
const DAYS = { 2: 'ふつか', 3: 'みっか', 4: 'よっか', 5: 'いつか', 6: 'むいか', 7: 'なのか', 8: 'ようか', 9: 'ここのか', 10: 'とおか', 14: 'じゅうよっか', 20: 'はつか', 24: 'にじゅうよっか' }

/** The ones that are not number + counter. */
function special (n, c, before) {
  if (c === '人') return { 1: 'ひとり', 2: 'ふたり' }[n]
  if (c === '日') return n === 1 && /月$/.test(before) ? 'ついたち' : DAYS[n]
  return c === '歳' && n === 20 ? 'はたち' : undefined
}

const isNumber = (w) => ARABIC.test(w.surface) || /^[一二三四五六七八九十百千]+$/.test(w.surface)

/** The words of one line, with every number + counter joined into one word that has its real reading. */
export function counted (words) {
  const out = []
  for (let i = 0; i < words.length; i++) {
    const w = words[i]
    const digits = ARABIC.test(w.surface)
    let j = i + 1
    if (isNumber(w)) while (j < words.length && isNumber(words[j]) && ARABIC.test(words[j].surface) === digits) j++
    const num = words.slice(i, j).map((x) => x.surface).join('')
    const n = w.surface === '何' ? 0 : numberOf(num)
    if (n === null) {
      // Not one number (二三, 三万): all of it stays as it was.
      out.push(...words.slice(i, j))
      i = j - 1
      continue
    }
    const next = words[j]?.surface ?? ''
    const during = /^[分日週年]間$/.test(next) ? 'かん' : ''
    const c = during ? next[0] : next
    if (!Object.hasOwn(COUNTERS, c)) {
      // A bare number: joined pieces need help (三|百 さんびゃく); one alone keeps kuromoji's guess.
      if (j - i > 1 && !digits) out.push({ surface: num, reading: parts(n).join('') })
      else out.push(...words.slice(i, j))
      i = j - 1
      continue
    }
    const counter = COUNTERS[c]
    const own = special(n, c, out.at(-1)?.surface ?? '')
    const end = ending(n)
    const sound = counter.change?.find(([, ends]) => ends.includes(end))?.[0] ?? counter.r
    if (digits) {
      // Readings go over kanji only: 3本 gets ぼん over 本; 1人 (ひとり) can't be split, so it gets none.
      out.push(...words.slice(i, j), own ? { surface: next } : { surface: next, reading: sound + during })
    } else {
      const ps = n === 0 ? ['なん'] : parts(n)
      let last = ps.pop()
      if (counter.own?.[end]) last = counter.own[end]
      else if (counter.small?.includes(end)) last = last.replace(/[ちくう]$/, 'っ')
      out.push({ surface: num + next, reading: (own ?? ps.join('') + last + sound) + during })
    }
    i = j
  }
  return out
}
