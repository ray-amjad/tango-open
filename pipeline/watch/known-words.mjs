#!/usr/bin/env node
// usage: node known-words.mjs   (known.sh runs it) -> lib/known-words.json
// The learner's known words in the forms words.mjs gives, for `new` on the transcript's words (furigana "new words only"): their
// review cards' words, every word of their sentences, and JLPT N5/N4. The coverage numbers do NOT read this file: they
// keep lib/known.json and kuromoji, so a better splitter never looks like progress (or a fall) on /watch/domains.
import fs from 'node:fs'
import { splitLines } from './sudachi.mjs'

const here = (f) => new URL(`lib/${f}`, import.meta.url)
const strip = (s) => (s || '').replace(/<[^>]+>/g, '').replace(/\(\d+\)/g, '').replace(/&nbsp;/g, ' ').trim()
const cards = JSON.parse(fs.readFileSync(here('snap.json'), 'utf8')).notes.filter((n) => ['review', 'relearning'].includes(n.card?.type))
const known = new Set(cards.map((n) => strip(n.word_form)))
for (const words of splitLines(cards.map((n) => strip(n.sentence)))) for (const w of words) known.add(w.base ?? w.surface)
for (const f of ['n5.csv', 'n4.csv']) {
  for (const l of fs.readFileSync(here(f), 'utf8').split('\n').slice(1)) {
    const [e, r] = l.split(',')
    if (!e) continue
    for (const x of e.split(/[;、]/)) known.add(x.trim())
    if (r) known.add(r.trim())
  }
}
known.delete('')
fs.writeFileSync(here('known-words.json'), JSON.stringify([...known]))
console.log(`${known.size} known words from ${cards.length} cards and JLPT N5/N4`)
