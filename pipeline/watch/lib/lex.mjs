import fs from 'node:fs'
import { tk } from './tokenizer.mjs'
// Reads lib/snap.json, writes lib/known.json + lib/targets.json (known.sh runs it). Known: the word of every card in
// review, and every word of that card's sentence.
const here = (f) => new URL(f, import.meta.url)
const notes = JSON.parse(fs.readFileSync(here('snap.json'), 'utf8')).notes
const strip = (s) => (s || '').replace(/<[^>]+>/g, '').replace(/\(\d+\)/g, '').replace(/&nbsp;/g, ' ').trim()
const lemmas = (s) => tk.tokenize(s).filter(t => !['記号', 'BOS/EOS'].includes(t.pos)).map(t => t.basic_form !== '*' ? t.basic_form : t.surface_form)
const known = new Map(), target = new Map()
for (const n of notes) {
  const w = strip(n.word_form), type = n.card?.type
  const isKnown = type === 'review' || type === 'relearning'
  if (isKnown) {
    known.set(w, 'card')
    for (const l of lemmas(strip(n.sentence))) if (!known.has(l)) known.set(l, 'sentence')
  } else if (w) target.set(w, { reading: n.reading, deck: n.card?.deck, pos: n.card?.new_position ?? null, id: n.id })
}
for (const w of known.keys()) target.delete(w)
fs.writeFileSync(here('known.json'), JSON.stringify([...known.keys()]))
fs.writeFileSync(here('targets.json'), JSON.stringify(Object.fromEntries(target)))
console.log('known', known.size, 'cards', [...known.values()].filter(v => v === 'card').length, 'targets', target.size)
