// 見る lines: Sudachi morphemes (sudachi.py, longest units) → the words the learner taps ({surface, reading?, base?, new?}, what
// put_video_lines takes). Pure: callers pass the morphemes and the word list in, so it is unit-tested from the repo root
// (tests/unit/watch-words.test.ts, with the answer key in tests/unit/watch-words/).
//
// A tap needs the whole word and its dictionary form. Sudachi knows most compounds (掃除機, 推し活); two things are added:
//  1. Pieces that a learner's dictionary (JMdict, lib/words-dict.txt.gz) lists as ONE word are joined: 赤の他人, タコ殴り.
//     A verb made from a listed noun counts too: 深掘り is listed, so 深掘った is 深掘る.
//  2. Endings go with the word before them: 付き合ったり, 入っちゃう, 洗わなきゃ, 住み始めた (one word, base 住み始める when listed).
//     だ/です/だろう and particles stay on their own.
import { hira, MAX_READING_CHARS, MAX_TOKEN_CHARS } from './line-tokens.mjs'
import { isLoanword } from './coverage.mjs'

const KANJI = /[一-鿿々〆ヶ]/
const JP = /[぀-ヿ一-鿿々]/
/** The most pieces one dictionary word is joined from. */
const MAX_PIECES = 5

const pos = (m) => m.p[0]
const isVerb = (m) => pos(m) === '動詞'
const isAdj = (m) => pos(m) === '形容詞'
/** Takes endings: a verb, an adjective, or a suffix that acts as one (見|かねる, 嫌|がる, 食べ|やすい). */
const inflecting = (m) => isVerb(m) || isAdj(m) || (pos(m) === '接尾辞' && /^(動詞的|形容詞的)$/.test(m.p[1]))
const isSymbol = (m) => pos(m) === '補助記号' || pos(m) === '空白' || pos(m) === '記号'
/** だ, です, じゃ, や, だろう, っす: a word of their own after anything. */
const isCopula = (m) => pos(m) === '助動詞' && /^助動詞-(ダ|デス|ジャ|ヤ)$/.test(m.p[4])
/** The 連用形 (食べ, 住み, 可愛かっ). */
const isRenyo = (m) => /^連用形/.test(m.p[5])

/** Verbs and adjectives that only help the one before them, after て (見ている) or its stem (住み始める, 食べやすい). */
const AFTER_TE = /^(いる|居る|いく|行く|ゆく|くる|来る|しまう|みる|見る|おく|置く|ある|あげる|上げる|くれる|呉れる|もらう|貰う|いただく|頂く|いただける|頂ける|もらえる|貰える|くださる|下さる|やる|ほしい|欲しい|おる|みせる)$/
const AFTER_STEM = /^(始める|はじめる|続ける|つづける|終わる|終える|出す|だす|過ぎる|すぎる|直す|なおす|切る|きる|切れる|きれる|合う|あう|かける|掛ける|かねる|兼ねる|得る|うる|やすい|易い|にくい|難い|づらい|辛い|がたい|っぽい|がち)$/
/** Slang endings of adjectives → the form a dictionary has. */
const SLANG = [[/(めんど|うる|うるさ|くさ|く)せ[えぇ]$/, (s) => s.replace(/せ[えぇ]$/, 'さい')], [/^すげ[えぇー]$/, () => 'すごい'], [/^やべ[えぇー]$/, () => 'やばい'], [/^うめ[えぇー]$/, () => 'うまい'], [/^つえ[えぇ]$/, () => 'つよい'], [/^ひでえ$/, () => 'ひどい'], [/^こえ[えぇ]$/, () => 'こわい'], [/^ね[えぇ]$/, () => 'ない']]

/** The dictionary form of one morpheme (Sudachi's, slang adjectives put right). */
function baseOf (m) {
  if (/^[A-Za-z0-9]+$/.test(m.s) || isCopula(m) || isSymbol(m) || m.p[1] === '数詞') return m.s
  // 生じる, 感じる: Sudachi names them by the literary 生ずる, 感ずる.
  if (isVerb(m) && m.d === 'す') return 'する'
  if (isVerb(m) && m.d === 'ゆう') return 'いう'
  if (isVerb(m) && /^.ずる$/.test(m.d)) return m.d.replace(/ずる$/, 'じる')
  if (isAdj(m) || isVerb(m)) for (const [re, fix] of SLANG) if (re.test(m.d)) return fix(m.d)
  return m.d
}

/** 掘る → 掘り, 殴る → 殴り, 食べる → 食べ: the noun a verb makes, by its conjugation class. */
export function renyoNoun (dict, cls) {
  const head = dict.slice(0, -1)
  if (/^五段/.test(cls)) {
    const i = 'うくぐすつぬぶむる'.indexOf(dict.at(-1))
    return i < 0 ? null : head + 'いきぎしちにびみり'[i]
  }
  return /^(上|下)一段/.test(cls) ? head : null
}

/** A reading of `surface` from the listed word's reading: 深掘った from 深掘る ふかぼる → ふかぼった. Null when it can't be told. */
function readingFrom (surface, word, reading) {
  let tail = 0
  while (tail < word.length && !KANJI.test(word.at(-1 - tail))) tail++
  const stem = word.slice(0, word.length - tail)
  if (!stem || !surface.startsWith(stem)) return null
  if (hira(word.slice(stem.length)) !== hira(reading).slice(reading.length - tail)) return null
  const rest = surface.slice(stem.length)
  return KANJI.test(rest) ? null : hira(reading).slice(0, reading.length - tail) + hira(rest)
}

/** Whether the pieces' own readings make the listed reading, allowing for sound changes at the joins (ほり → ぼり, がく → がっ).
 *  人|気 read ひと|き is not 人気 にんき: two words that only happen to stand side by side. */
export function readingFits (pieces, listed) {
  const plain = (s) => hira(s).normalize('NFD').replace(/[゙゚]/g, '').normalize('NFC').replace(/[っつくちき]/g, 'っ')
  const a = plain(pieces)
  return listed.some((r) => plain(r) === a)
}

/** The joined dictionary word starting at `i`: { to, base, reading } or null. The longest wins. */
function listedAt (ms, i, dict) {
  const first = ms[i]
  if (isSymbol(first) || ['助詞', '助動詞', '感動詞', 'フィラー'].includes(pos(first)) || first.p[1] === '数詞') return null
  for (let to = Math.min(ms.length, i + MAX_PIECES); to > i + 1; to--) {
    const part = ms.slice(i, to)
    const last = part.at(-1)
    if (part.some(isSymbol) || ['助詞', '助動詞'].includes(pos(last)) || last.p[1] === '数詞' || last.p[1] === '助動詞語幹') continue
    // Inside a word only の joins (赤の他人), or て before a second verb (ついて行く): never a whole phrase (気にする).
    if (part.slice(1, -1).some((m, k) => ['助詞', '助動詞'].includes(pos(m)) && !(m.s === 'の' && m.p[1] === '格助詞' && !isVerb(last) && !isAdj(last)) && !(m.s === 'て' && k === part.length - 3 && /^(いく|行く|ゆく|くる|来る)$/.test(last.d)))) continue
    // 良く|なる: two words, though JMdict also lists the expression.
    if (isAdj(first) && last.d === 'なる' && first.s.endsWith('く')) continue
    // はっきり言う, よく言う: the adverb and the verb are two taps.
    if (pos(first) === '副詞' && isVerb(last)) continue
    const head = part.slice(0, -1).map((m) => m.s).join('')
    const inflects = inflecting(last)
    const heads = part.slice(0, -1).map((m) => m.r).join('')
    const surface = head + last.s
    const tries = []
    // 得する, 損する are one word; 相談|する stays two.
    if (inflects && (last.d !== 'する' || head.length === 1)) {
      tries.push([head + last.d, head + last.d, null])
      const n = isVerb(last) ? renyoNoun(last.d, last.p[4]) : null
      // 深掘り is a listed noun: the verb is 深掘る. Only after one letter:
      // 食器洗って is 食器(を)洗って, though 食器洗い is listed.
      if (n && last.s !== n && !isVerb(first) && head.length === 1) tries.push([head + n, head + last.d, n])
    }
    if (!inflects || isRenyo(last)) tries.push([surface, surface, null])
    for (const [key, base, viaNoun] of tries) {
      const e = dict.get(key)
      if (!e || e.adverb || (e.verbal && !viaNoun)) continue
      // Same letters, other word? The pieces must read as the listed word does; a listed common word is trusted.
      const ends = key === surface ? last.r : null
      if (ends !== null && !e.common && !/^[一-鿿々]{3,}$/.test(key) && !readingFits(heads + ends, e.readings) && pos(first) !== '接尾辞' && pos(first) !== '接頭辞') continue
      // Among dictionary variants prefer the one matching the actual morphemes,
      // including okurigana on a conjugated final adjective or verb.
      const native = hira(heads + last.r)
      const listed = e.readings.find(r => readingFrom(surface, key, r) === native) ?? e.readings[0]
      const reading = viaNoun ? readingFrom(surface, key, listed) ?? readingFrom(surface, base, hira(listed).slice(0, -1) + base.at(-1)) : readingFrom(surface, key, listed)
      return { to, base, reading: e.readings.length === 1 || !readingFits(heads + last.r, e.readings) ? reading : null }
    }
  }
  return null
}

/** Whether `m` is an ending of the word that `prev` closes (whose first piece is a verb or an adjective). */
function isEnding (m, prev, next) {
  // つつも is a connective.
  if (m.s === 'つつ' && next?.s === 'も') return false
  if (m.s === 'そう' && (prev.d === 'てる' && isRenyo(prev) ||
      (/^[てで]$/.test(prev.s) && pos(prev) === '助詞' && /^(な|なん|だ|です|や|じゃ)$/.test(next?.s)))) return true
  // 痛め|へん, 考えられ|へん (Kansai ない).
  if (m.s === 'へん' && (inflecting(prev) || pos(prev) === '助動詞')) return true
  // 働きたく|ない, 可愛く|ない; 生きて|こう (= ていこう).
  if (isAdj(m) && m.d === 'ない') return /く$/.test(prev.s) && isRenyo(prev)
  if (m.s === 'こう' && /^(て|で)$/.test(prev.s)) return !next || isSymbol(next) || /^(か|かな|って|と|ぜ|よ|ね)$/.test(next.s)
  if (isCopula(m)) return false
  if (pos(m) === '助動詞') return !/^(みたい|らしい|よう|じゃん)$/.test(m.d)
  if (pos(m) === '助詞') return (m.p[1] === '接続助詞' && /^(て|で|ば|ちゃ|じゃ|ながら|つつ)$/.test(m.s)) || /^(たり|だり)$/.test(m.s)
  if (pos(m) === '形状詞') return m.p[1] === '助動詞語幹' && m.s === 'そう' && (isRenyo(prev) || /^語幹/.test(prev.p[5]))
  if (isVerb(m) || isAdj(m) || pos(m) === '接尾辞') {
    if (/^(て|で)$/.test(prev.s) && pos(prev) === '助詞') return AFTER_TE.test(m.d)
    return (isRenyo(prev) || /^語幹/.test(prev.p[5])) && (AFTER_STEM.test(m.d) || (pos(m) === '接尾辞' && /^(動詞的|形容詞的|形状詞的)$/.test(m.p[1])))
  }
  return false
}

/** Places Sudachi cuts wrongly in talk: Kansai …なあ|かん (な|あかん, "have to"), で|もさ (でも|さ), 日|取り決める (日取り|決める). */
function repaired (ms) {
  return ms.flatMap((m, k) => {
    if (/^(も|と)さ$/.test(m.s)) return [{ s: m.s[0], d: m.s[0], r: hira(m.s[0]), p: ['助詞', '係助詞', '*', '*', '*', '*'] }, { s: 'さ', d: 'さ', r: 'サ', p: ['助詞', '終助詞', '*', '*', '*', '*'] }]
    if (m.s === '日' && ms[k + 1]?.d === '取り決める') return { ...m, s: '日取り', d: '日取り', r: 'ヒドリ' }
    if (m.d === '取り決める' && ms[k - 1]?.s === '日') return { ...m, s: m.s.slice(2), d: '決める', r: m.r.slice(2) }
    if (m.s === 'なあ' && ms[k + 1]?.s === 'かん') return { ...m, s: 'な', d: 'ない', r: 'ナ', p: ['助動詞', '*', '*', '*', '助動詞-ナイ', '仮定形-融合'] }
    if (m.s === 'かん' && ms[k - 1]?.s === 'なあ') return { ...m, s: 'あかん', d: 'あかん', r: 'アカン', p: ['形容詞', '一般', '*', '*', '形容詞', '終止形-一般'] }
    return m
  })
}

/** Suffixes that make a new noun with the word before them, listed or not: 家族像, 否定派. */
const NOUN_SUFFIX = /^(性|感|的|化|派|像|系|費|料|法|式|力|率|型|側|者|人|たち|達|ら)$/

/** Common words Sudachi splits, joined wherever its pieces stand side by side. */
const JOINED = new Set(['という', 'っていう', 'とか', 'かな', 'かも', 'ように', 'ために', 'つつも', 'どうやって', 'そうそう', 'というか', 'っていうか', 'ありがとうございます', 'かもしれない', 'けれども', 'もしかして', 'もしかしたら', 'そしたら', 'どっか', 'どうでもいい', '別に', '急に', '特に', '逆に', '行ってらっしゃい', 'いってらっしゃい', 'ごめんなさい', 'そんぐらい', 'ある程度',
  'そういう', 'こういう', 'ああいう', 'どういう', 'どうしても', 'それなり', 'つって', 'として', 'によって', 'にとって', 'に対して', 'について', 'に関して', 'によると', 'かもしんねえ', 'かもしんない', 'かもしれん',
  'まあ', 'けども', 'なるほど', 'ほんで', 'じゃあ', 'ありえる', 'あり得る', 'これから', 'もう少し', 'もうちょい', 'もうすぐ', 'めっちゃ', 'あそこ'])
/** Said as a noun or an adverb when no ending follows, whatever verb it comes from. */
const OWN = new Set(['ぶっちゃけ', 'あり', 'なし'])
/** Joined only where a clause starts: elsewhere they are two words (雨|だ|から). */
const AT_START = new Set(['なので', 'なのに', 'でも', 'だって', 'てか', 'すると', 'だから', 'だけど', 'ですが', 'ですから'])
/** Counters tapped as one word. */
const COUNTED = /^([一二三四五六七八九]つ|一[番度回人]|二[度人])$/

const COUNT_READING = { 一つ: 'ひとつ', 二つ: 'ふたつ', 三つ: 'みっつ', 四つ: 'よっつ', 五つ: 'いつつ', 六つ: 'むっつ', 七つ: 'ななつ', 八つ: 'やっつ', 九つ: 'ここのつ', 一番: 'いちばん', 一度: 'いちど', 一回: 'いっかい', 一人: 'ひとり', 二度: 'にど', 二人: 'ふたり' }

// Only width-equivalent spellings are interchangeable. 二年 and 2年 need separate entries.
function counter (surface, dict) {
  const key = surface.replace(/[0-9]/g, c => String.fromCharCode(c.charCodeAt(0) + 0xfee0))
  const e = dict.get(key)
  return e?.count ? e.readings[0] : null
}

/** The common word of particles and small words starting at `i`: how many pieces, or 0. Longest first. */
function joinedAt (ms, i, dict) {
  const atStart = i === 0 || isSymbol(ms[i - 1]) || pos(ms[i - 1]) === '感動詞'
  for (let to = Math.min(ms.length, i + MAX_PIECES); to > i + 1; to--) {
    const part = ms.slice(i, to)
    if (part.some(isSymbol)) continue
    // のに, ので ("although", "because") after a verb or an adjective.
    if (to === i + 2 && part[0].s === 'の' && /^[にで]$/.test(part[1].s) && i > 0 && (inflecting(ms[i - 1]) || pos(ms[i - 1]) === '助動詞')) return 2
    const s = part.map((m) => m.s).join('')
    // Reserve the particle for a longer grammatical unit (それ | に対して).
    if (pos(part[0]) === '代名詞' && /^[にと]$/.test(part.at(-1).s) && ms[to] &&
        JOINED.has(ms.slice(to - 1, to + 2).map(m => m.s).join(''))) continue
    if (s === 'かも' && ms[to] && !isSymbol(ms[to]) && !/^(ね|な|なん|しれ|しん|って|と|です|だ|や)/.test(ms[to].s)) continue
    if (s === 'かな' && part[1]?.p[1] !== '終助詞' && ms[to] && !isSymbol(ms[to]) && !/^(と|って|ね|あ|ぁ)$/.test(ms[to].s)) continue
    if (s === 'そうそう' && (pos(part[0]) === '形状詞' || ms[to]?.s === 'いう')) continue
    if (s === 'どうか' && ms[to]?.s === 'な') continue
    if (dict.get(s)?.fixed) return to - i
    // ぬるっと, ふわっと.
    if (to === i + 2 && part[1].s === 'と' && pos(part[0]) === '副詞' && /っ$/.test(part[0].s)) return 2
    // として, について and the like: not やろうと|している, 後に|ついていく.
    if (/^[とに].+て$/.test(s) && JOINED.has(s)) {
      const next = ms[to]
      if (next && pos(next) === '動詞' && next.p[1] === '非自立可能') continue
      // 後に|ついて|歩く: following someone, not "about".
      if (s === 'について' && /^(歩く|走る|回る|まわる|行く|来る|参る)$/.test(next?.d)) continue
      if (s === 'として' && /^意志推量形/.test(ms[i - 1]?.p[5])) continue
    }
    if (JOINED.has(s) || COUNTED.test(s) || (atStart && AT_START.has(s))) return to - i
    if (s === 'ちゃんと' && ms[i - 1]?.p[1] !== '固有名詞') return to - i
    if (dict.get(s)?.adverb && !['助詞', '助動詞'].includes(pos(part[0]))) return to - i
  }
  return 0
}

/**
 * @param {Array<{s: string, d: string, r: string, p: string[], a?: [string, string][]}>} raw one line's morphemes
 * @param {{dict: Map<string, {readings: string[], common: boolean, adverb: boolean, verbal: boolean, count?: boolean, fixed?: boolean}>, known?: Set<string> | null}} o dict: the listed words
 *   Sudachi splits (words-dict.py); known: the learner's known words in THIS splitter's forms (lib/known-words.json)
 * @returns {Array<{surface: string, reading?: string, base?: string, new?: boolean}>}
 */
export function lineWords (raw, { dict, known = null }) {
  const ms = repaired(raw.filter(m => !/^\s+$/.test(m.s)))
  const words = []
  let i = 0
  while (i < ms.length) {
    const first = ms[i]
    const w = { from: i, base: baseOf(first), reading: null, parts: [first] }
    const count = first.p[1] === '数詞' && ms[i + 1] ? counter(first.s + ms[i + 1].s, dict) : null
    const small = count ? 2 : joinedAt(ms, i, dict)
    const hit = small ? null : listedAt(ms, i, dict)
    if (small) {
      w.parts = ms.slice(i, i + small)
      w.base = w.parts.map((m) => m.s).join('')
      w.reading = count ?? (dict.get(w.base)?.fixed ? dict.get(w.base).readings[0] : null)
      if (w.reading) w.listed = small
      w.small = true
      w.closed = !isAdj(w.parts.at(-1)) // もったい|なかったら still takes its endings
      i += small
    } else if (hit) {
      w.parts = ms.slice(i, hit.to)
      w.base = hit.base
      w.reading = hit.reading
      w.listed = w.parts.length
      i = hit.to
    } else {
      i++
      // お見合い, ご紹介: the polite prefix is part of the word.
      if (pos(first) === '接頭辞' && /^(お|ご|御)$/.test(first.s) && ms[i] && !isSymbol(ms[i])) {
        const next = ms[i++]
        w.parts.push(next)
        w.base = isVerb(next) || isAdj(next) ? baseOf(next) : first.s + next.s
        w.root = baseOf(next)
        if (isRenyo(next) && /^(する|いたす|致す|願う|申し上げる)$/.test(ms[i]?.d)) w.base = first.s + next.s
      }
      // 良さ, 高さ: a noun of its own.
      if (ms[i]?.s === 'さ' && pos(ms[i]) === '接尾辞' && (isAdj(first) || pos(first) === '形状詞')) {
        w.parts.push(ms[i++])
        w.base = w.parts.map((m) => m.s).join('')
        w.root = baseOf(first)
        w.closed = true
      } else if (isVerb(first) && isRenyo(first) && ms[i]?.s === '方' && pos(ms[i]) === '接尾辞') {
        // 育ち方, やり方.
        w.root = baseOf(first)
        w.parts.push(ms[i++])
        w.base = w.parts.map((m) => m.s).join('')
        w.closed = true
      } else if ((pos(first) === '名詞' || (pos(first) === '代名詞' && /^(たち|達|ら)$/.test(ms[i]?.s ?? ''))) && first.p[1] !== '数詞' && ms[i] && pos(ms[i]) === '接尾辞' && NOUN_SUFFIX.test(ms[i].s)
        && (!/^(たち|達|的|者|化)$/.test(ms[i].s) || dict.has(first.s + ms[i].s))) {
        w.root = first.s
        w.parts.push(ms[i++])
        w.base = w.parts.map((m) => m.s).join('')
      }
    }
    const head = w.parts.at(-1)
    if (!w.closed && inflecting(head)) {
      while (ms[i] && isEnding(ms[i], ms[i - 1], ms[i + 1])) {
        // 住み|始める: the pair is in the dictionary Sudachi or JMdict have? Then that is the base.
        const joined = w.parts.map((m) => m.s).join('') + ms[i].d
        if ((isVerb(ms[i]) || isAdj(ms[i])) && ms[i - 1].s !== 'て' && dict.has(joined)) {
          w.root = w.base
          w.base = joined
        }
        w.parts.push(ms[i++])
      }
      // 話し合い, お願い: a noun, when no ending or verb of its own follows (話し合い|と, お願い|し|ます).
      const s = w.parts.map((m) => m.s).join('')
      const next = ms[i]
      if (/^(いけない|ならない)$/.test(s) && /(?:なきゃ|ないと|なければ|なくちゃ)$/.test(ms.slice(Math.max(0, w.from - 3), w.from).map(m => m.s).join(''))) w.base = s
      if (OWN.has(s) || (next?.s !== 'つつ' && w.parts.length <= 2 && dict.get(s)?.verbal && !(next && (/^(に|ながら)$/.test(next.s) && /^(行く|いく|来る|くる)$/.test(ms[i + 1]?.d ?? ''))))) w.base = s
    } else if (isCopula(head) && /^(だっ|やっ)$/.test(head.s) && ms[i] && /^(たら|たり|た)$/.test(ms[i].s)) {
      w.parts.push(ms[i++])
      w.base = head.d
    }
    w.surface = w.parts.map((m) => m.s).join('')
    words.push(w)
  }
  return words.map((w, k) => {
    /** @type {{surface: string, reading?: string, base?: string, new?: boolean}} */
    const out = { surface: w.surface }
    // A bare number gets no reading: 4 before 年 is よ, before 回 it is よん. A listed count (３年) does, but not 1人 in 1人前.
    if (KANJI.test(w.surface) && (!/[0-9０-９]/.test(w.surface) || w.reading || (counter(w.surface, dict) && words[k + 1]?.surface !== '前'))) {
      let r = null
      if (w.reading) {
        // The listed word's reading, then the endings'.
        r = w.reading + w.parts.slice(w.listed).map((m) => hira(m.r)).join('')
      } else r = w.parts.map((m) => hira(m.r || m.s)).join('')
      // Sudachi writes 言う as it is said, ゆう.
      if (r && /^[言云]/.test(w.surface)) r = r.replace(/^ゆ/, 'い')
      if (COUNTED.test(w.surface)) r = COUNT_READING[w.surface] ?? r
      if (w.parts.length === 1) r = counter(w.surface, dict) ?? r
      r = saidAs(w, r, words[k + 1], words[k - 1])
      if (r && r !== w.surface && r.length <= MAX_READING_CHARS && /^[ぁ-ゖゝゞー]+$/.test(r)) out.reading = r
    }
    if (w.base && w.base !== w.surface && w.base.length <= MAX_TOKEN_CHARS) out.base = w.base
    if (known && isNew(w, known)) out.new = true
    return out
  })
}

/** Sudachi's formal reading → the everyday one. */
const EVERYDAY = { 私: ['わたくし', 'わたし'], 明日: ['あす', 'あした'], 日本: ['にっぽん', 'にほん'], 愛: ['まな', 'あい'], 今: ['こん', 'いま'], 何より: ['なんより', 'なにより'], 何かと: ['なんかと', 'なにかと'], 何か: ['なんか', 'なにか'], 鏡: ['きょう', 'かがみ'], 腹: ['ふく', 'はら'], 鼻: ['び', 'はな'] }

/** The reading of a word standing alone, where Sudachi's is formal or belongs to a compound (鏡 きょう, 腹 ふく). */
function saidAs (w, r, next, before) {
  if (!r) return r
  if (w.parts[0].p[3] === '国' && w.parts.at(-1).s === '人') return r.replace(/にん$/, 'じん')
  if (w.surface === '七' && /^[ヵヶカケか箇]月/.test(next?.surface)) return 'なな'
  if (w.surface === '好き' && /^[ァ-ヶー]+$/.test(before?.surface) && /^(と|の|が|は|で)$/.test(next?.surface)) return 'ずき'
  if (EVERYDAY[w.surface]?.[0] === r) return EVERYDAY[w.surface][1]
  // 何が, 何を, 何も: なに. なん only before t, d and n (何だ, 何で, 何の) and before a counter (何回).
  if (w.surface === '何' && (r === 'なん' || r === 'なに')) {
    const m = next?.parts[0]
    return m && !isSymbol(m) && (/^[たてとだでどなのタテトダデドナノ]/.test(m.s) || m.p[2] === '助数詞可能' || m.p[2] === '助数詞' || pos(m) === '接尾辞') ? 'なん' : 'なに'
  }
  // 遊びに行った: いった; おこなった only for what is done, 調査を行った.
  if (/^行っ/.test(w.surface) && before?.surface !== 'を') return r.replace(/^おこな/, 'い')
  return r
}

/** Not in the known words: content words only, names, numbers and loanwords left out, as the coverage numbers do. */
function isNew (w, known) {
  const m = w.parts[0]
  if ((w.small && !w.reading) || ['助詞', '助動詞', '補助記号', '記号', '空白', '感動詞', '接続詞', '連体詞', '代名詞'].includes(pos(m)) || m.p[1] === '固有名詞' || m.p[1] === '数詞') return false
  const base = w.base || w.surface
  const knows = (x) => known.has(x) || isLoanword(x) || known.has(x.replace(/に$/, ''))
  if (!JP.test(base) || knows(base) || known.has(w.surface)) return false
  // お店, 自分たち, 育ち方, 住み始める: known when 店, 自分, 育つ, 住む is.
  if (w.root && knows(w.root)) return false
  // 飲み会, 洗濯機: each part known and read as it is alone, so nothing here needs furigana. 深掘る (ふかぼる) does.
  const units = w.parts.flatMap((p) => p.a ?? [[baseOf(p), p.r]])
  const plain = w.reading === null || w.reading === units.map((u) => hira(u[1])).join('')
  return !(units.length > 1 && plain && units.every(([d, r]) => knows(d) || !KANJI.test(d) || known.has(hira(r))))
}

/** lib/words-dict.txt.gz's lines (words-dict.py says what the marks are) as the `dict` above. */
export function parseDict (text) {
  const out = new Map()
  for (const l of text.split('\n')) {
    const [w, r] = l.split('\t')
    if (!w || !r) continue
    const entry = { common: r[0] === '*', adverb: r[0] === '=', verbal: r[0] === '~', readings: r.replace(/^[*=~#+]/, '').split(',') }
    if (r[0] === '#') entry.count = true
    if (r[0] === '+') entry.fixed = true
    out.set(w, entry)
  }
  return out
}
