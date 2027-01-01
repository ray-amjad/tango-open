#!/usr/bin/env node
// usage: node report.mjs <package-dir> [...]  -> one line per summary package: source, title, duration, cards by deck
// status, quiz count. Deck status per card word (../watch/lib/snap.json, same match as known-check.mjs):
//   new    = no note with this word_form: Save adds one
//   queued = an unstudied note exists: Save moves its card to the front and updates it (same word_form + reading)
//   known  = a review/relearning card: published already_known, unticked
import fs from 'node:fs'
import path from 'node:path'
const { lookup } = await import(new URL('../watch/known-check.mjs', import.meta.url))
for (const dir of process.argv.slice(2)) {
  const p = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
  const st = p.cards.map(c => {
    const l = lookup(c.word_form)
    const same = (l.notes || []).filter(n => (n.reading || '').trim() === c.reading)
    const s = l.status === 'none' ? 'new' : l.status === 'known' ? 'known' : 'queued'
    return { w: c.word_form, s: s !== 'new' && !same.length ? `${s}(other reading)` : s }
  })
  const n = (k) => st.filter(x => x.s === k).length
  console.log(JSON.stringify({
    youtube_id: p.youtube_id, kind: p.kind, source_lang: p.source_lang, title: p.title, narrator: p.narrator ?? null,
    source_title: p.source_title, source_channel: p.source_channel, duration_s: p.duration_s,
    cards: p.cards.length, new: n('new'), queued: n('queued'), known: n('known'),
    other_reading: st.filter(x => x.s.includes('other')).map(x => x.w), words: st.map(x => `${x.w}:${x.s}`).join(' '),
    quiz: p.quiz.length, cues: p.transcript.cues.length, package: path.resolve(dir)
  }))
}
