#!/usr/bin/env node
// usage: node cues.mjs <workdir/<id>>   reads words.json, writes transcript.json { cues:[{i,start,end,text,speaker}] } and transcript.txt
// 1. Clauses: split the word stream at 、。？！ and at pauses > 0.6 s. Each clause gets its MAJORITY speaker
//    (diarization can flip a token or two away from the real boundary; this absorbs it).
// 2. Cues: join clauses until a sentence end, a speaker change or a pause > 1.0 s.
// 3. A cue over 8 s splits at its best clause boundary; a cue under 1 s merges into a same-speaker neighbour.
import fs from 'node:fs'
import path from 'node:path'
const dir = process.argv[2]
const W = JSON.parse(fs.readFileSync(path.join(dir, 'words.json'), 'utf8')).words
const PUNCT = /^[、。？！?!,.]+$/, END = /[。？！?!]$/, ANYP = /[、。？！?!,]$/
const MAX = 8, MIN = 1
const toks = W.filter(w => w.text.trim()).map(w => ({ ...w, text: w.text.trim() }))
// --- clauses
const clauses = []; let cur = []
const close = () => {
  const body = cur.filter(t => !PUNCT.test(t.text))
  if (!body.length) { if (clauses.length) clauses.at(-1).toks.push(...cur); cur = []; return }
  const votes = {}; for (const t of body) votes[t.speaker] = (votes[t.speaker] || 0) + (t.end - t.start || 0.05)
  const speaker = Object.entries(votes).sort((a, b) => b[1] - a[1])[0][0]
  clauses.push({ toks: cur, speaker: speaker === 'null' || speaker === 'undefined' ? null : speaker, start: body[0].start, end: body.at(-1).end, endsSentence: END.test(cur.at(-1).text) })
  cur = []
}
for (const t of toks) {
  const prev = cur.findLast?.(x => !PUNCT.test(x.text))
  if (prev && !PUNCT.test(t.text) && t.start - prev.end > 0.6) close()
  cur.push(t)
  if (ANYP.test(t.text)) close()
}
close()
// a clause over 8 s (no punctuation inside) splits at its largest pause between tokens
for (let k = 0; k < clauses.length; k++) {
  const cl = clauses[k]; if (cl.end - cl.start <= MAX) continue
  const ts = cl.toks; let bj = -1, bg = -1
  for (let j = 1; j < ts.length - 1; j++) { const g = ts[j + 1].start - ts[j].end; const l = ts[j].end - cl.start, r = cl.end - ts[j + 1].start; if (l >= MIN && r >= MIN && g > bg) { bg = g; bj = j } }
  if (bj < 0) continue
  const mk = (tt, endsSentence) => ({ toks: tt, speaker: cl.speaker, start: tt.find(t => !PUNCT.test(t.text)).start, end: tt.findLast(t => !PUNCT.test(t.text)).end, endsSentence })
  clauses.splice(k, 1, mk(ts.slice(0, bj + 1), false), mk(ts.slice(bj + 1), cl.endsSentence)); k--
}
// --- cues
let segs = []; let c = []
for (const cl of clauses) {
  const last = c.at(-1)
  if (last && (cl.speaker !== last.speaker || cl.start - last.end > 1.0)) { segs.push(c); c = [] }
  c.push(cl)
  if (cl.endsSentence) { segs.push(c); c = [] }
}
if (c.length) segs.push(c)
const dur = (s) => s.at(-1).end - s[0].start
const split = (s) => {
  if (dur(s) <= MAX || s.length < 2) return [s]
  let best = -1, score = -Infinity
  for (let j = 0; j < s.length - 1; j++) {
    const left = s[j].end - s[0].start, right = s.at(-1).end - s[j + 1].start
    const sc = -Math.abs(left - dur(s) / 2) / dur(s) + (left >= MIN && right >= MIN ? 1 : 0) + Math.min(s[j + 1].start - s[j].end, 1)
    if (sc > score) { score = sc; best = j }
  }
  return [...split(s.slice(0, best + 1)), ...split(s.slice(best + 1))]
}
segs = segs.flatMap(split)
for (let k = 0; k < segs.length; k++) {
  const s = segs[k]; if (dur(s) >= MIN) continue
  const p = segs[k - 1], n = segs[k + 1]
  if (p && p[0].speaker === s[0].speaker && s.at(-1).end - p[0].start <= MAX && s[0].start - p.at(-1).end < 1.0 ) { segs.splice(k - 1, 2, [...p, ...s]); k -= 2 }
  else if (n && n[0].speaker === s[0].speaker && n.at(-1).end - s[0].start <= MAX && n[0].start - s.at(-1).end < 1.0 ) { segs.splice(k, 2, [...s, ...n]); k-- }
}
// a backchannel under 1 s (はい / うん) from another speaker folds into the previous cue when the gap is tiny
for (let k = 1; k < segs.length; k++) {
  const s = segs[k], p = segs[k - 1]
  if (dur(s) < 0.7 && s.at(-1).end - p[0].start <= MAX && s[0].start - p.at(-1).end < 0.3 && s.flatMap(c => c.toks).filter(t => !PUNCT.test(t.text)).length <= 3) { segs.splice(k - 1, 2, [...p, ...s.map(c => ({ ...c, speaker: p[0].speaker }))]); k-- }
}
const latin = (x) => !/[぀-ヿ一-鿿]/.test(x)
const text = (s) => { const ws = s.flatMap(cl => cl.toks.map(t => t.text)); return (latin(ws.join('')) ? ws.join(' ').replace(/ ([,.?!])/g, '$1') : ws.join('')).replace(/^[、。]+/, '') }
const cues = segs.map((s, i) => {
  const [t0, t1] = [s[0].start, s.at(-1).end]
  const start = Math.max(0, t0 - 0.1), end = Math.max(t1 + 0.15, start + 0.6)
  return { i, start: +start.toFixed(2), end: +end.toFixed(2), text: text(s), speaker: s[0].speaker }
})
for (let k = 0; k + 1 < cues.length; k++) if (cues[k].end > cues[k + 1].start) cues[k].end = +Math.max(cues[k].start + 0.3, cues[k + 1].start).toFixed(2)
for (let k = 0; k + 1 < cues.length; k++) if (cues[k + 1].start < cues[k].end) cues[k + 1].start = cues[k].end
fs.writeFileSync(path.join(dir, 'transcript.json'), JSON.stringify({ cues }))
const fmt = (s) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`
fs.writeFileSync(path.join(dir, 'transcript.txt'), cues.map(c => `[${c.i}] ${fmt(c.start)}-${fmt(c.end)} ${c.speaker ?? '-'}: ${c.text}`).join('\n') + '\n')
const d = cues.map(c => c.end - c.start)
console.log(`${cues.length} cues, ${d.filter(x => x > MAX + 0.3).length} over ${MAX}s, ${d.filter(x => x < MIN).length} under ${MIN}s, speakers ${[...new Set(cues.map(c => c.speaker))].join(',')}`)
