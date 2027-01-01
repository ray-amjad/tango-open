#!/usr/bin/env node
// usage: node known-check.mjs 下取り 仕入れる ...   -> per word: known | queued(new card, pos) | learning | none
// Looks in lib/snap.json (known.sh), so it is one download, not a call per word.
// "known" (a review/relearning card) => the staged card gets state "already_known" (Save sheet starts it unticked).
// "queued" (an unstudied new card) => Tango stages it ticked ("in the deck") and Save moves that card to the front (unsuspended) and updates its note from the video card.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const notes = JSON.parse(fs.readFileSync(new URL('lib/snap.json', import.meta.url), 'utf8')).notes
const strip = (s) => (s || '').replace(/<[^>]+>/g, '').replace(/\(\d+\)/g, '').trim()
export function lookup (w) {
  const hits = notes.filter(n => strip(n.word_form) === w)
  if (!hits.length) return { word: w, status: 'none' }
  const t = hits.map(n => n.card?.type)
  const status = t.some(x => x === 'review' || x === 'relearning') ? 'known' : t.some(x => x === 'learning') ? 'learning' : 'queued'
  return { word: w, status, notes: hits.map(n => ({ id: n.id, type: n.card?.type, pos: n.card?.new_position ?? null, reading: n.reading })) }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) for (const w of process.argv.slice(2)) console.log(JSON.stringify(lookup(w)))
