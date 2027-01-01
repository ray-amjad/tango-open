#!/usr/bin/env node
// usage: node corpus.mjs <videos.json> [domain …]   -> domain-corpus.json (yours: gitignored)
// <videos.json>: { "<domain>": ["<youtube id>", …] } (shape: corpus-videos.example.json), about 10-15 typical videos per
// domain. Their Japanese captions are fetched with yt-dlp into work/corpus/<domain>/ (kept, so a rerun only fetches what
// is missing). One file per id: the first by name, so .ja-orig.vtt wins over .ja.vtt, as in score.mjs.
// Name domains to rebuild only those (the others stay as they were).
//
// The corpus is the FIXED yardstick for card coverage (card-coverage.mjs): per domain, per video, the content-lemma
// counts tokenized exactly as score.mjs does (coverage.mjs), plus `noise`, the lemma counts of bracketed caption tags
// ([咳払い], [音楽]) so they never show up as missing words. Videos under MIN_SPOKEN spoken tokens (music, near
// silence) are left out. Rebuild it only on purpose: with another yardstick, old and new numbers don't compare.
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { captionLines, lemmaCounts, tagTexts } from './coverage.mjs'
import { tk } from './lib/tokenizer.mjs'

/** A video with fewer spoken content tokens than this (outside [音楽]-style tags) is mostly music: not a measurement. */
const MIN_SPOKEN = 100
const HERE = path.dirname(fileURLToPath(import.meta.url))
const [list, ...only] = process.argv.slice(2)
if (!list) { console.error('usage: node corpus.mjs <videos.json> [domain …]   (shape: corpus-videos.example.json)'); process.exit(2) }
const videos = JSON.parse(fs.readFileSync(list, 'utf8'))
for (const d of only) if (!videos[d]) { console.error(`${list} has no domain ${d}`); process.exit(2) }
const outFile = path.join(HERE, 'domain-corpus.json')

const captionsOf = (dir, id) => fs.readdirSync(dir).filter((f) => f.startsWith(`${id}.`) && f.endsWith('.vtt')).sort()[0]
function fetchCaptions (dir, ids) {
  const missing = ids.filter((id) => !captionsOf(dir, id))
  if (!missing.length) return
  try {
    execFileSync('yt-dlp', ['--js-runtimes', 'node', '--skip-download', '--ignore-errors', '--write-subs', '--write-auto-subs', '--sub-langs', 'ja,ja-orig', '--sub-format', 'vtt',
      '-o', path.join(dir, '%(id)s.%(ext)s'), ...missing.map((id) => `https://www.youtube.com/watch?v=${id}`)], { stdio: ['ignore', 'ignore', 'inherit'] })
  } catch (e) {
    if (e.code === 'ENOENT') { console.error('yt-dlp is not installed (RUNBOOK.md, Setup)'); process.exit(1) }
    // A video without captions fails alone (--ignore-errors); it is reported below.
  }
}

const domains = only.length && fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, 'utf8')).domains : {}
for (const domain of only.length ? only : Object.keys(videos)) {
  const dir = path.join(HERE, 'work/corpus', domain)
  fs.mkdirSync(dir, { recursive: true })
  const ids = [...new Set(videos[domain])].filter((id) => !/REPLACE/.test(id))
  fetchCaptions(dir, ids)
  domains[domain] = ids.flatMap((id) => {
    const file = captionsOf(dir, id)
    if (!file) { console.error(`skip ${domain}/${id}: no Japanese captions`); return [] }
    const text = captionLines(fs.readFileSync(path.join(dir, file), 'utf8')).join('')
    const lemmas = lemmaCounts(tk.tokenize(text))
    const noise = lemmaCounts(tagTexts(text).flatMap(t => tk.tokenize(t)))
    const tokens = Object.values(lemmas).reduce((s, n) => s + n, 0)
    const spoken = tokens - Object.values(noise).reduce((s, n) => s + n, 0)
    if (spoken < MIN_SPOKEN) { console.error(`skip ${domain}/${id}: ${spoken} spoken tokens (music / near-silent)`); return [] }
    return [{ id, captions: file.slice(id.length + 1, -4), tokens, lemmas, noise }]
  })
  console.error(`${domain}: ${domains[domain].length} videos`)
}
if (!Object.values(domains).some((v) => v.length)) { console.error('no usable videos: domain-corpus.json not written'); process.exit(1) }
fs.writeFileSync(outFile, JSON.stringify({ about: 'Fixed per-domain caption corpus for card coverage: content-lemma counts per video (corpus.mjs).', domains }, null, 1) + '\n')
console.error(`wrote ${outFile}`)
