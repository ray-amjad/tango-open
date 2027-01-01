// usage: node lib/check.mjs <script.txt>  -> per sentence its unknown lemmas (T = in the learner's new-card queue); "!!" = more than
// one new word, over i+1. A word counts as new only the first time it comes.
import fs from 'node:fs'
import { knownWords, targetWords, tk } from './tokenizer.mjs'
const known = knownWords(), targets = targetWords()
const text = fs.readFileSync(process.argv[2], 'utf8').replace(/\[\[[\d.]+\]\]/g, '')
const kata = /^[゠-ヿー・]+$/, num = /^[\d０-９一二三四五六七八九十百千万億兆点.]+$/
export const unknownOf = (s) => tk.tokenize(s).filter(t => t.pos !== '記号' && t.pos_detail_1 !== '固有名詞' && t.pos_detail_1 !== '数')
  .map(t => t.basic_form !== '*' ? t.basic_form : t.surface_form)
  .filter(l => !known.has(l) && !kata.test(l) && !num.test(l) && /[぀-ヿ一-鿿]/.test(l))
let total = 0, over = 0, all = new Map(), seen = new Set()
const sents = text.split(/(?<=[。？！])/).map(s => s.trim()).filter(Boolean)
for (const s of sents) {
  const u = [...new Set(unknownOf(s))].filter(w => !seen.has(w)); unknownOf(s).forEach(w => seen.add(w))
  total += u.length; if (u.length > 1) over++
  for (const w of u) all.set(w, (all.get(w) || 0) + 1)
  if (u.length) console.log(`${u.length > 1 ? '!!' : '  '} [${u.map(w => targets[w] ? w + '(T)' : w).join(', ')}] ${s}`)
}
console.log(`\n${sents.length} sentences, ${total} unknown tokens, ${over} sentences over i+1`)
console.log('distinct unknown:', [...all].map(([w, c]) => `${w}${targets[w] ? '(T)' : ''}×${c}`).join(' '))
