#!/usr/bin/env node
// usage: node stats.mjs <workdir/<id>>  (after known.sh)
// writes <dir>/stats.json {coverage, speed, speakers, difficulty, mora_per_s, chars_per_s, ...}
//        <dir>/unknown.txt  per cue: unknown lemmas ((T) = already in the learner's new-card queue), then a frequency list
import fs from 'node:fs'
import path from 'node:path'
import { knownWords, targetWords, tk } from './lib/tokenizer.mjs'
const dir = process.argv[2]
const known = knownWords(), targets = targetWords()
const { cues } = JSON.parse(fs.readFileSync(path.join(dir, 'transcript.json'), 'utf8'))
const kata = /^[゠-ヿー・]+$/, num = /^[\d０-９一二三四五六七八九十百千万億兆点.]+$/, jp = /[぀-ヿ一-鿿]/
const FILLER = new Set(['えっと', 'えー', 'あの', 'まあ', 'うん', 'ああ', 'あー', 'ね', 'よ', 'な'])
let total = 0, unk = 0, morae = 0, chars = 0, speech = 0
const freq = new Map(), lines = []
for (const c of cues) {
  const toks = tk.tokenize(c.text)
  const rd = toks.map(t => t.reading && t.reading !== '*' ? t.reading : t.surface_form).join('')
  morae += [...rd.replace(/[ャュョァィゥェォゃゅょぁぃぅぇぉ、。？！?!,.\s]/g, '')].length
  chars += [...c.text.replace(/[、。？！?!,.\s]/g, '')].length
  speech += c.end - c.start
  const u = []
  for (const t of toks) {
    if (t.pos === '記号' || t.pos_detail_1 === '数' || t.pos_detail_1 === '固有名詞') continue
    const l = t.basic_form !== '*' ? t.basic_form : t.surface_form
    if (!jp.test(l) || FILLER.has(l)) continue
    total++
    if (known.has(l) || kata.test(l) || num.test(l)) continue
    unk++; u.push(l); freq.set(l, (freq.get(l) || 0) + 1)
  }
  if (u.length) lines.push(`[${c.i}] ${[...new Set(u)].map(w => targets[w] ? w + '(T)' : w).join(', ')}  |  ${c.text}`)
}
const coverage = +(100 * (1 - unk / Math.max(total, 1))).toFixed(1)
const mps = morae / speech, cps = chars / speech
const speakers = new Set(cues.map(c => c.speaker).filter(Boolean)).size || 1
const speed = mps < 6.5 ? 'slow' : mps < 8 ? 'normal' : 'fast'
const difficulty = coverage < 88 || (speed === 'fast' && speakers >= 2) ? 'hard' : coverage >= 94 && speed !== 'fast' && speakers <= 2 ? 'easy' : 'medium'
const stats = { coverage, speed, speakers, difficulty, mora_per_s: +mps.toFixed(1), chars_per_s: +cps.toFixed(1), tokens: total, unknown_tokens: unk, distinct_unknown: freq.size }
fs.writeFileSync(path.join(dir, 'stats.json'), JSON.stringify(stats, null, 1))
fs.writeFileSync(path.join(dir, 'unknown.txt'), lines.join('\n') + '\n\nfreq: ' + [...freq].sort((a, b) => b[1] - a[1]).map(([w, n]) => `${w}${targets[w] ? '(T)' : ''}×${n}`).join(' ') + '\n')
console.log(JSON.stringify(stats))
