#!/usr/bin/env node
// usage: node build.mjs <youtube_id>
//        WATCH_WORK=… WATCH_PACKAGES=… WATCH_CONTENT=… node build.mjs <id>   (other dirs; pipeline/summary/build.sh sets them)
// A content file with "kind": "summary" builds a summary package (docs/MCP.md, "見る"): no help track, your Japanese
// title, source_* and narrator from content + meta.json, narration cues with speaker null, source_url without a time.
// Inputs:  work/<id>/{meta.json,stats.json,transcript.json,words.json,video.mp4,thumb.jpg}  (fetch.sh, transcribe.mjs, cues.mjs, stats.mjs)
//          content/<id>.json  — you write it after reading the whole transcript (RUNBOOK.md step 4; example: content/example.json)
// Output:  packages/<id>/{video.mp4, thumb.jpg, package.json, media/*}   (a "video package": scripts/publish-watch-package.mjs)
// Speech: lib/tts.mjs, one clip per help segment (cached by text), and explain-tts.mjs per card. Card audio + frame: cut-media.sh.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { explainTts } from './explain-tts.mjs'
import { lookup } from './known-check.mjs'
import { knownWords, tk } from './lib/tokenizer.mjs'
import { speak } from './lib/tts.mjs'
const ROOT = path.dirname(fileURLToPath(import.meta.url))
const id = process.argv[2]
const W = path.join(process.env.WATCH_WORK || path.join(ROOT, 'work'), id), P = path.join(process.env.WATCH_PACKAGES || path.join(ROOT, 'packages'), id), M = path.join(P, 'media')
fs.mkdirSync(M, { recursive: true })
const TTS = path.join(W, 'tts'); fs.mkdirSync(TTS, { recursive: true })
const rd = (f) => JSON.parse(fs.readFileSync(f, 'utf8'))
const meta = rd(path.join(W, 'meta.json')), stats = rd(path.join(W, 'stats.json'))
const words = rd(path.join(W, 'words.json')).words
const C = rd(path.join(process.env.WATCH_CONTENT || path.join(ROOT, 'content'), `${id}.json`))
const SUMMARY = C.kind === 'summary'
const known = knownWords()

// ---- transcript with text fixes (clear mishearings; timings are untouched)
const cues = rd(path.join(W, 'transcript.json')).cues.map(c => {
  let text = c.text
  for (const [a, b, only] of C.fixes || []) if (only == null || only === c.i) text = text.split(a).join(b)
  // speaker_fixes: [[text substring, speaker letter], …] (by text, so they survive a re-cut of the cues)
  const sf = (C.speaker_fixes || []).find(([sub]) => text.includes(sub))
  return { ...c, text, speaker: SUMMARY ? null : sf ? sf[1] : c.speaker }
})
const duration = meta.duration_s

// ---- char stream with times, to cut a card's exact phrase out of a longer cue
const P_RE = /[、。？！?!,.\s「」]/
const chars = []
for (const w of words) { const cs = [...w.text].filter(ch => !P_RE.test(ch)); cs.forEach((ch, k) => chars.push({ ch, start: w.start + (w.end - w.start) * k / cs.length, end: w.start + (w.end - w.start) * (k + 1) / cs.length })) }
// Approximate substring match (edit distance, semi-global) within ±25 s of `near`: a card's `raw` written against one
// transcript still finds its audio after a re-transcription with slightly different wording.
function phraseTimes (raw, near) {
  const q = [...raw].filter(ch => !P_RE.test(ch))
  const lo = chars.findIndex(c => c.start >= near - 25), hiI = chars.findIndex(c => c.start > near + 25)
  const T = chars.slice(Math.max(lo, 0), hiI < 0 ? chars.length : hiI), off = Math.max(lo, 0)
  const n = q.length, m = T.length
  let prev = new Array(m + 1).fill(0), start = Array.from({ length: m + 1 }, (_, j) => j), best = [Infinity, -1, -1]
  for (let i = 1; i <= n; i++) {
    const cur = new Array(m + 1), cs = new Array(m + 1); cur[0] = i; cs[0] = 0
    for (let j = 1; j <= m; j++) {
      const sub = prev[j - 1] + (q[i - 1] === T[j - 1].ch ? 0 : 1), del = prev[j] + 1, ins = cur[j - 1] + 1
      if (sub <= del && sub <= ins) { cur[j] = sub; cs[j] = start[j - 1] } else if (del <= ins) { cur[j] = del; cs[j] = start[j] } else { cur[j] = ins; cs[j] = cs[j - 1] }
    }
    prev = cur; start = cs
  }
  for (let j = 1; j <= m; j++) { const d = prev[j] + Math.abs(T[j - 1].start - near) * 0.001; if (d < best[0]) best = [d, start[j], j - 1] }
  const dist = Math.floor(best[0])
  if (best[1] < 0 || dist > Math.max(2, n * 0.3)) throw new Error(`card phrase not found (best edit distance ${dist}/${n}): ${raw}`)
  if (dist) console.error(`  fuzzy match (${dist}/${n} edits): ${raw} ≈ ${T.slice(best[1], best[2] + 1).map(c => c.ch).join('')}`)
  const k0 = off + best[1], k1 = off + best[2]
  const a = chars[k0], b = chars[k1], prv = chars[k0 - 1], nxt = chars[k1 + 1]
  const start0 = Math.max(a.start - 0.2, prv ? prv.end - 0.02 : 0), end0 = Math.min(b.end + 0.3, nxt ? Math.max(nxt.start + 0.02, b.end + 0.08) : duration)
  return [+start0.toFixed(2), +end0.toFixed(2)]
}
// Snap a time to the nearest cue boundary (cue starts for a clip start, cue ends for a pause or a clip end), within 2 s.
function snap (t, which) {
  if (t == null) return t
  let best = t, bd = 2.0
  for (const c of cues) { const x = which === 'start' ? c.start : c.end; const d = Math.abs(x - t); if (d < bd) { bd = d; best = x } }
  if (Math.abs(best - t) > 0.05) console.error(`  snap ${which} ${t} → ${best}`)
  return best
}
const cueAt = (t) => { let k = cues.findIndex(c => t >= c.start && t < c.end); if (k < 0) k = cues.reduce((bi, c, i) => Math.abs(c.start - t) < Math.abs(cues[bi].start - t) ? i : bi, 0); return k }

// ---- furigana only on words not in the known set, and on everything inside <span class="nw">
const hira = (s) => s.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60))
const K = /[一-鿿々]/
const FIX = { '一行': 'いちぎょう', '十分': 'じゅうぶん', '漏洩': 'ろうえい' }
const ruby = (surf, read) => {
  let r = hira(read), s = surf, pre = '', post = ''
  while (s && r && !K.test(s.at(-1)) && s.at(-1) === r.at(-1)) { post = s.at(-1) + post; s = s.slice(0, -1); r = r.slice(0, -1) }
  while (s && r && !K.test(s[0]) && s[0] === r[0]) { pre += s[0]; s = s.slice(1); r = r.slice(1) }
  return `${pre}<ruby>${s}<rt>${r}</rt></ruby>${post}`
}
function furigana (html) {
  let nw = false
  return html.split(/(<[^>]+>)/).map(p => {
    if (p.startsWith('<')) { if (/class="nw"/.test(p)) nw = true; else if (p === '</span>') nw = false; return p }
    if (!K.test(p)) return p
    return tk.tokenize(p).map(t => {
      const lemma = t.basic_form !== '*' ? t.basic_form : t.surface_form
      if (!K.test(t.surface_form) || !t.reading) return t.surface_form
      return nw || !known.has(lemma) ? ruby(t.surface_form, FIX[t.surface_form] ?? t.reading) : t.surface_form
    }).join('')
  }).join('')
}
const ffdur = (f) => +execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f], { encoding: 'utf8' }).trim()

// ---- help track: narration TTS in parallel (4 at a time), cached by text hash
const segs = (C.segments || []).map((s, k) => ({ ...s, id: `s${k + 1}` }))
const queue = segs.filter(s => s.narration).map(s => async () => {
  const out = path.join(M, `n_${s.id}.mp3`), h = crypto.createHash('sha1').update(s.narration).digest('hex').slice(0, 10)
  const stamp = path.join(TTS, `n_${s.id}.${h}`)
  if (fs.existsSync(out) && fs.existsSync(stamp)) return
  await speak(s.narration, out)
  fs.writeFileSync(stamp, '')
})
await Promise.all(Array.from({ length: 4 }, async () => { while (queue.length) await queue.shift()() }))
const help_track = { segments: segs.map(s => {
  const narr = s.narration ? `n_${s.id}.mp3` : null
  let image_key = null
  if (s.image_at != null) { image_key = `img_${s.id}.webp`; execFileSync('ffmpeg', ['-nostdin', '-y', '-loglevel', 'error', '-ss', String(s.image_at), '-i', path.join(W, 'video.mp4'), '-frames:v', '1', '-vf', 'scale=640:-2', '-c:v', 'libwebp', '-quality', '78', path.join(M, image_key)]) }
  return {
    id: s.id, kind: s.kind, at: s.kind === 'recap' ? duration : s.kind === 'primer' ? 0 : snap(s.at, 'end'), level: s.level,
    title: s.title, body_html: furigana(s.body_html), keywords: s.keywords || [], image_key, narration_key: narr,
    duration_s: narr ? Math.ceil(ffdur(path.join(M, narr)) + 0.5) : (s.duration_s ?? 12),
    replay: s.kind === 'replay' ? { start: snap(s.replay.start, 'start'), end: snap(s.replay.end, 'end'), rate: s.replay.rate ?? 0.85 } : null
  }
}) }

// ---- cards: clip the exact phrase (card.raw, as transcribed) near its cue; frame mid-clip
const tags = ['watch', `youtube::${id}`, 'i1']
const cards = []
for (const [k, c] of C.cards.entries()) {
  const cue = c.near != null ? { start: c.near, end: c.near } : cues[c.cue]
  if (!cue) throw new Error(`card ${c.word_form}: no cue ${c.cue} and no near time`)
  let [s, e] = c.clip || (c.raw ? phraseTimes(c.raw, c.near ?? cue.start) : [cue.start, cue.end])
  if (c.pad) { s = +Math.max(0, s - c.pad[0]).toFixed(2); e = +Math.min(duration, e + (c.pad[1] || 0)).toFixed(2) }
  const base = `card${String(k + 1).padStart(2, '0')}`
  execFileSync('bash', [path.join(ROOT, 'cut-media.sh'), path.join(W, 'video.mp4'), String(s), String(e), path.join(M, base), String(c.frame_at ?? (s + e) / 2)])
  // the explanation's audio, cached by text
  const ex = path.join(M, `${base}_ex.mp3`), exh = path.join(TTS, `${base}_ex.` + crypto.createHash('sha1').update('6.3:' + c.explanation).digest('hex').slice(0, 10))
  if (!fs.existsSync(ex) || !fs.existsSync(exh)) {
    const t = path.join(TTS, `${base}_ex.txt`); fs.writeFileSync(t, c.explanation.replace(/<[^>]+>/g, ''))
    await explainTts(t, ex); fs.writeFileSync(exh, '')
  }
  const k2 = lookup(c.word_form)
  cards.push({
    cue: cueAt((s + e) / 2), word_form: c.word_form, reading: c.reading, sentence: c.sentence, explanation: c.explanation,
    english: c.english, tags, audio_file: `${base}.mp3`, picture_file: `${base}.webp`,
    explanation_audio_file: `${base}_ex.mp3`, already_known: k2.status === 'known',
    // a summary's clip time is in YOUR video, not the source: link the source without a time
    source_url: SUMMARY ? `https://www.youtube.com/watch?v=${id}` : `https://www.youtube.com/watch?v=${id}&t=${Math.floor(s)}s`
  })
}

const pkg = {
  ...(SUMMARY ? { kind: 'summary' } : {}),
  youtube_id: id, title: C.title || meta.title, channel: C.channel || meta.channel, duration_s: duration, domain: C.domain,
  ...(SUMMARY ? { source_lang: C.source_lang || meta.source_lang, source_title: C.source_title || meta.source_title, source_channel: C.source_channel || meta.source_channel, ...(C.narrator ? { narrator: C.narrator } : {}) } : {}),
  stats: { coverage: stats.coverage, speed: C.speed || stats.speed, speakers: SUMMARY ? 1 : new Set(cues.map(c => c.speaker).filter(Boolean)).size || stats.speakers, difficulty: C.difficulty || stats.difficulty },
  help_track, transcript: { cues }, quiz: C.quiz.map(q => ({ start: snap(q.start, 'start'), end: snap(q.end, 'end'), question: q.question, reference: q.reference, key_points: q.key_points, ...(q.question_en ? { question_en: q.question_en } : {}), ...(q.reference_en ? { reference_en: q.reference_en } : {}), ...(q.key_points_en ? { key_points_en: q.key_points_en } : {}) })),
  cards
}
fs.writeFileSync(path.join(P, 'package.json'), JSON.stringify(pkg, null, 1))
for (const f of ['video.mp4', 'thumb.jpg']) { const d = path.join(P, f); if (!fs.existsSync(d)) fs.linkSync(path.join(W, f), d) }
console.log(`${id}: ${help_track.segments.length} segments, ${cards.length} cards (${cards.filter(c => c.already_known).length} already_known), ${pkg.quiz.length} quiz`)
