#!/usr/bin/env node
// Scores the word splitter on the answer key (tests/unit/watch-words/key.txt, which explains its notation).
//   node words-score.mjs          the score, and every word it gets wrong
//   node words-score.mjs --save   also writes the lines' morphemes for the unit test (after a new Sudachi or key)
// A tap needs three things, so a word counts only with all of them: the whole word, its dictionary form, its reading.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { hira } from './line-tokens.mjs'
import { morphemes, wordsDict } from './sudachi.mjs'
import { lineWords } from './words.mjs'

const TESTS = new URL('../../tests/unit/watch-words/', import.meta.url)
const SYMBOL = /^[\p{P}\p{S}\s]+$/u
/** What a learner taps for a card: kanji, katakana, a number, or anything with an ending. The rest is particles and small words. */
const TAPPED = /[一-鿿々〆ヶァ-ヺ0-9０-９]/

/** One key word: { surface, readings, bases } (readings [*]: any), or { surface } when it is not scored. */
function keyWord (w) {
  if (w.length > 1 && w[0] === '?') return { surface: w.slice(1) }
  const [, surface, r, b] = /^(.+?)(?:\[([^\]]*)\])?(?:=(.+))?$/.exec(w)
  if (SYMBOL.test(surface)) return { surface }
  return { surface, readings: r ? r.split(',') : [hira(surface)], bases: b ? b.split(',') : [surface] }
}

/** The key's lines: { scene, cue, part, text, words }, a word being a keyWord or { either: [keyWord[], keyWord[]] }. */
export function parseKey (raw) {
  const out = []
  let scene = ''
  let part = ''
  for (const l of raw.split('\n')) {
    part = /^## (\w+)/.exec(l)?.[1] ?? part
    scene = /^# (scene-\d+)$/.exec(l)?.[1] ?? scene
    const m = /^(\d+): (.*)$/.exec(l)
    if (!m) continue
    const words = []
    for (const [, either, one] of m[2].matchAll(/\{ (.*?) \}|(\S+)/g)) {
      words.push(either ? { either: either.split(' | ').map((o) => o.split(' ').map(keyWord)) } : keyWord(one))
    }
    const text = words.flatMap((w) => w.either?.[0] ?? [w]).map((w) => w.surface).join('')
    out.push({ scene, cue: Number(m[1]), part, text, words })
  }
  return out
}

/** Each scored word of one line: { word, tapped, whole, right, got }. */
export function grade (line, tokens) {
  let p = 0
  const spans = tokens.map((t) => ({ ...t, surface: t.surface.replace(/\s/g, '') })).filter((t) => t.surface).map((t) => ({ ...t, from: p, to: (p += t.surface.length) }))
  const judge = (words, at) => words.map((w) => {
    const from = at
    const to = (at += w.surface.length)
    const t = spans.find((x) => x.from === from && x.to === to)
    // The app shows no reading for a bare number.
    const read = !!t && (/^[0-9０-９.,万千百]+$/.test(w.surface) || w.readings?.[0] === '*' || !!w.readings?.includes(hira(t.reading ?? t.surface)))
    const got = spans.filter((x) => x.to > from && x.from < to).map((x) => x.surface + (x.reading ? `[${x.reading}]` : '') + (x.base ? `=${x.base}` : '')).join(' ')
    return { ...w, whole: !!t, right: read && !!w.bases?.includes(t.base ?? t.surface), got }
  })
  let at = 0
  return line.words.flatMap((w) => {
    const options = (w.either ?? [[w]]).map((o) => judge(o, at))
    at += options[0].reduce((n, x) => n + x.surface.length, 0)
    const share = (o) => o.reduce((n, x) => n + (x.whole ? 1 : -3) + (x.right ? 2 : 0), 0) / o.length
    return options.length > 1 && share(options[1]) > share(options[0]) ? options[1] : options[0]
  }).filter((w) => w.bases).map((w) => ({ word: w.surface, bases: w.bases, readings: w.readings, tapped: TAPPED.test(w.surface) || !w.bases.includes(w.surface), whole: w.whole, right: w.right, got: w.got }))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const key = parseKey(fs.readFileSync(new URL('key.txt', TESTS), 'utf8'))
  const ms = morphemes(key.map((k) => k.text))
  const lines = key.map((k, i) => ({ k, g: grade(k, lineWords(ms[i], { dict: wordsDict() })) }))
  for (const { k, g } of lines) for (const x of g) if (!x.right) console.log(`${k.scene} ${k.cue}: ${x.word}[${x.readings}]=${x.bases} ← ${x.got}`)
  const pct = (a, n) => `${(100 * a.filter((x) => x.right).length / a.length).toFixed(1)}% of ${a.length} ${n}`
  for (const part of new Set(key.map((k) => k.part))) {
    const ls = lines.filter((l) => l.k.part === part)
    const all = ls.flatMap((l) => l.g)
    console.log(`${part}: ${pct(all.filter((x) => x.tapped), 'tapped words')}, ${pct(all, 'words')}, ${ls.filter((l) => l.g.every((x) => x.right)).length}/${ls.length} lines all right`)
  }
  if (process.argv.includes('--save')) {
    const test = fs.readFileSync(new URL('../watch-words.test.ts', TESTS), 'utf8')
    const extra = [...new Set([...test.matchAll(/(?:\["|(?:words|said)\(")([^"]+)"/g)].map((m) => m[1]).filter((t) => /[ぁ-ん]/.test(t)))]
    fs.writeFileSync(new URL('morphemes.json', TESTS), JSON.stringify({ key: ms, extra: Object.fromEntries(morphemes(extra).map((m, i) => [extra[i], m])) }))
  }
}
