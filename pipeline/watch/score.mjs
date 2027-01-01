#!/usr/bin/env node
// usage: node score.mjs work/candidates   (after candidates.sh) -> scores.json, best first, and a table on stdout
// Coverage = known lemmas / content tokens of the YouTube auto-captions (a LOWER bound: caption errors count as unknown).
// Speed = caption chars per minute of the video. Domain comes from the channel's optional `domain` in channels.json; AI-labelled videos are dropped.
import fs from 'node:fs'
import path from 'node:path'
import { captionLines, isLoanword, lemmaCounts, videoCoverage } from './coverage.mjs'
import { knownWords, targetWords, tk } from './lib/tokenizer.mjs'
const dir = process.argv[2]
const known = knownWords(), targets = targetWords()
const tsv = (f) => fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n').filter(Boolean).map(l => l.split('\t')) : []
const domainOf = Object.fromEntries(tsv('ids.tsv').map(([id, , d]) => [id, d]))
const ai = Object.fromEntries(tsv('ai.tsv').map(([id, n]) => [id, +n]))
const out = []
for (const [id, dur, channel, title] of tsv('meta.tsv')) {
  if (ai[id]) { console.error(`drop ${id} (AI label)`); continue }
  const vtt = fs.readdirSync(dir).find(f => f.startsWith(id + '.') && f.endsWith('.vtt'))
  if (!vtt) { out.push({ id, duration_s: +dur, channel, title, domain: domainOf[id], coverage: null, note: 'no captions' }); continue }
  const text = captionLines(fs.readFileSync(path.join(dir, vtt), 'utf8')).join('')
  const lemmas = lemmaCounts(tk.tokenize(text))
  const { coverage } = videoCoverage(lemmas, known)
  const nu = Object.keys(lemmas).filter(l => !known.has(l) && !isLoanword(l))
  out.push({ id, duration_s: +dur, channel, title, domain: domainOf[id], coverage,
    chars_per_min: Math.round(text.length / (dur / 60)),
    queue_words: nu.filter(w => targets[w]).slice(0, 12) })
}
out.sort((a, b) => (b.coverage ?? 0) - (a.coverage ?? 0))
fs.writeFileSync(path.join(dir, 'scores.json'), JSON.stringify(out, null, 1))
for (const v of out) console.log(`${v.id}\t${v.coverage ?? '-'}%\t${v.chars_per_min ?? '-'}c/m\t${Math.round(v.duration_s / 60)}m\t${v.domain || '-'}\t${v.channel}\t${v.title}`)
