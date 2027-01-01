#!/usr/bin/env node
// usage: node card-coverage.mjs [--record] [--date YYYY-MM-DD] [--top 8]   (after known.sh)
// -> work/card-coverage.json, the input of Tango's record_card_coverage, and a table on stdout. --record also sends it.
// Card coverage of a domain = the median, over the domain's FIXED corpus videos (domain-corpus.json, corpus.mjs), of
// each video's caption coverage by the learner's known words, the same definition as score.mjs (coverage.mjs). Known =
// lib/known.json: their review cards' words and every word of those sentences (lex.mjs) plus JLPT N5/N4 (addjlpt.mjs),
// so the page says "your cards + N5/N4 basics". The corpus never changes day to day, so a change in the number is a
// change in their cards. Missing words = the most-spoken lemmas they do not know yet (bracketed caption tags like
// [咳払い] left out).
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { domainCoverage } from './coverage.mjs'
import { knownWords } from './lib/tokenizer.mjs'

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d }
// Japan date with the app's 04:00 rollover (Tango's day starts at 04:00 JST).
const date = arg('--date', new Date(Date.now() + (9 - 4) * 3600_000).toISOString().slice(0, 10))
if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { console.error('--date must be YYYY-MM-DD'); process.exit(2) }
const top = +arg('--top', 8)
const corpusFile = new URL('domain-corpus.json', import.meta.url)
if (!fs.existsSync(corpusFile)) {
  console.log('card coverage skipped: there is no domain-corpus.json. To get it, list typical videos per domain (corpus-videos.example.json) and run: node corpus.mjs <videos.json>')
  process.exit(0)
}
const known = knownWords()
const domains = Object.entries(JSON.parse(fs.readFileSync(corpusFile, 'utf8')).domains).map(([domain, videos]) => {
  const r = domainCoverage(videos, known, top)
  return { domain, coverage: r.coverage, videos: r.videos, missing_words: r.missing.map(m => ({ word: m.word, count: m.count, videos: m.videos })) }
}).filter(d => d.coverage !== null)
domains.sort((a, b) => a.coverage - b.coverage)

fs.mkdirSync(new URL('work/', import.meta.url), { recursive: true })
const out = new URL('work/card-coverage.json', import.meta.url)
fs.writeFileSync(out, JSON.stringify({ date, domains }) + '\n')
console.log(`card coverage ${date} (${known.size} known lemmas)`)
for (const d of domains) console.log(`${d.coverage.toFixed(1)}%\t${d.videos} videos\t${d.domain}\t${d.missing_words.map(m => `${m.word}×${m.count}`).join(' ')}`)
console.error(`wrote ${fileURLToPath(out)}`)
if (process.argv.includes('--record')) {
  const { connect } = await import('./tango.mjs')
  const t = await connect()
  try { await t.call('record_card_coverage', { date, domains }); console.log('recorded in Tango') } finally { await t.close() }
}
