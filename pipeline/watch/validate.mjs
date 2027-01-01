#!/usr/bin/env node
// usage: node validate.mjs packages/<id> [...]   -> exit 1 on any problem
// Checks package.json's shape (zod, strict) plus the rules the publish step and the player rely on:
// files exist, mp4 is H.264/AAC ≤720p with faststart, ≤45 min, segments ordered and in range, body_html limited to
// b/br/ruby/rt/span.nw, cue indices valid, 10–15 cards, 3 quiz clips of 20–40 s.
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { z } from 'zod'

const file = z.string().regex(/^[\w.-]+$/, 'a bare file name in media/')
const Segment = z.object({
  id: z.string().regex(/^s\d+$/),
  kind: z.enum(['primer', 'next', 'catch', 'replay', 'recap']),
  at: z.number().min(0),
  level: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  title: z.string().min(1).max(40),
  body_html: z.string().min(1).max(400),
  keywords: z.array(z.string().min(1)).max(8),
  image_key: file.nullable(),
  narration_key: file.nullable(),
  duration_s: z.number().positive().max(120),
  replay: z.object({ start: z.number().min(0), end: z.number().positive(), rate: z.number().min(0.5).max(1) }).strict().nullable()
}).strict()
const Cue = z.object({ i: z.number().int().min(0), start: z.number().min(0), end: z.number().positive(), text: z.string().min(1), speaker: z.string().nullable() }).strict()
const Card = z.object({
  cue: z.number().int().min(0),
  word_form: z.string().min(1), reading: z.string().regex(/^[ぁ-ゖァ-ヺー]+$/, 'kana reading'),
  sentence: z.string().regex(/<b>[^<]+<\/b>/, 'target word in <b>'),
  explanation: z.string().min(10).max(160),
  english: z.string().regex(/^<p>[\s\S]*<\/p>$/, 'english is <p>…</p>'),
  tags: z.array(z.string()).refine(t => t.includes('watch') && t.includes('i1') && t.some(x => x.startsWith('youtube::')), 'tags watch youtube::<id> i1'),
  audio_file: file, picture_file: file,
  // optional for the publisher: the explanation's audio,
  // already_known (Tango's StagedCardSchema: starts unticked in the Save sheet), and the note's source_url
  explanation_audio_file: file.optional(),
  already_known: z.boolean().optional(),
  source_url: z.string().url().optional()
}).strict()
const Quiz = z.object({ start: z.number().min(0), end: z.number().positive(), question: z.string().min(5), reference: z.string().min(10), key_points: z.array(z.string().min(2)).min(3).max(4),
  // English, shown under the Japanese in the quiz; only for a quiz written in Japanese (a missing one is a warning below).
  question_en: z.string().min(5).optional(), reference_en: z.string().min(10).optional(), key_points_en: z.array(z.string().min(2)).max(4).optional() }).strict()
const Package = z.object({
  kind: z.enum(['hybrid', 'summary']).optional(),
  source_lang: z.string().regex(/^[a-z]{2,3}$/).optional(),
  source_title: z.string().min(1).max(300).optional(),
  source_channel: z.string().min(1).max(200).optional(),
  narrator: z.string().min(1).max(100).optional(),
  youtube_id: z.string().regex(/^[\w-]{11}$/),
  title: z.string().min(1), channel: z.string().min(1),
  duration_s: z.number().positive().max(2700, 'videos are at most 45 min'),
  domain: z.string().min(1),
  stats: z.object({ coverage: z.number().min(0).max(100), speed: z.enum(['slow', 'normal', 'fast']), speakers: z.number().int().min(1), difficulty: z.enum(['easy', 'medium', 'hard']) }).strict(),
  help_track: z.object({ segments: z.array(Segment) }).strict(),
  transcript: z.object({ cues: z.array(Cue).min(1) }).strict(),
  quiz: z.array(Quiz).length(3),
  cards: z.array(Card).min(10).max(15)
}).strict()

const ALLOWED = /^<\/?(b|br|ruby|rt)\s*\/?>$|^<span class="nw">$|^<\/span>$/
let bad = 0
for (const dir of process.argv.slice(2)) {
  const errs = [], warn = []
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
  const r = Package.safeParse(pkg)
  if (!r.success) for (const i of r.error.issues) errs.push(`${i.path.join('.')}: ${i.message}`)
  const D = pkg.duration_s, cues = pkg.transcript?.cues || [], segs = pkg.help_track?.segments || []
  const media = (f) => f && !fs.existsSync(path.join(dir, 'media', f)) && errs.push(`missing media/${f}`)
  for (const f of ['video.mp4', 'thumb.jpg', 'package.json']) if (!fs.existsSync(path.join(dir, f))) errs.push(`missing ${f}`)
  // video: codecs, height, faststart (moov before mdat), duration agrees
  try {
    const p = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path.join(dir, 'video.mp4')], { encoding: 'utf8' }))
    const v = p.streams.find(s => s.codec_type === 'video'), a = p.streams.find(s => s.codec_type === 'audio')
    if (v?.codec_name !== 'h264') errs.push(`video codec ${v?.codec_name}`)
    if (a?.codec_name !== 'aac') errs.push(`audio codec ${a?.codec_name}`)
    if (v?.height > 720) errs.push(`height ${v.height}`)
    if (Math.abs(+p.format.duration - D) > 2) errs.push(`duration_s ${D} vs file ${(+p.format.duration).toFixed(1)}`)
    const fd = fs.openSync(path.join(dir, 'video.mp4'), 'r'), buf = Buffer.alloc(16); let off = 0, order = []
    while (order.length < 6) { if (fs.readSync(fd, buf, 0, 16, off) < 8) break; let sz = buf.readUInt32BE(0); const t = buf.toString('latin1', 4, 8); if (sz === 1) sz = Number(buf.readBigUInt64BE(8)); order.push(t); if (!sz) break; off += sz }
    fs.closeSync(fd)
    if (order.indexOf('moov') < 0 || order.indexOf('moov') > order.indexOf('mdat')) errs.push(`not faststart (atoms ${order.join(',')})`)
  } catch (e) { errs.push('ffprobe: ' + e.message.split('\n')[0]) }
  // transcript
  cues.forEach((c, k) => { if (c.i !== k) errs.push(`cue ${k} has i=${c.i}`); if (c.end <= c.start) errs.push(`cue ${k} end<=start`); if (c.end - c.start > 8.5) warn.push(`cue ${k} ${(c.end - c.start).toFixed(1)} s`); if (k && c.start < cues[k - 1].end - 0.01) errs.push(`cue ${k} overlaps`) })
  // summary (docs/MCP.md, "見る"): the narration is already i+1, so the help track is empty; the source is named
  const SUMMARY = pkg.kind === 'summary'
  if (SUMMARY) {
    if (segs.length) errs.push('summary: help_track.segments must be empty')
    for (const f of ['source_lang', 'source_title', 'source_channel']) if (!pkg[f]) errs.push(`summary: ${f} missing`)
    if (cues.some(c => c.speaker !== null)) errs.push('summary: cue speakers must be null (narration)')
    if (/[?&]t=/.test((pkg.cards || []).map(c => c.source_url || '').join(' '))) errs.push('summary: card source_url must not carry a time (our clip times are not the source\'s)')
  } else if (!segs.length) errs.push('help_track.segments: a hybrid needs segments')
  // help track
  const kinds = (k) => segs.filter(s => s.kind === k).length
  if (!SUMMARY) {
  if (kinds('primer') !== 1 || segs[0]?.kind !== 'primer' || segs[0]?.at !== 0) errs.push('one primer at 0, first')
  if (kinds('recap') !== 1 || segs.at(-1)?.kind !== 'recap' || segs.at(-1)?.at !== D) errs.push('one recap at duration, last')
  if (kinds('next') < 2 || kinds('next') > 4) errs.push(`next ×${kinds('next')} (want 2–4)`)
  if (kinds('catch') < 2 || kinds('catch') > 3) errs.push(`catch ×${kinds('catch')} (want 2–3)`)
  if (kinds('replay') < 1 || kinds('replay') > 2) errs.push(`replay ×${kinds('replay')} (want 1–2)`)
  }
  segs.forEach((s, k) => {
    if (k && s.at < segs[k - 1].at) errs.push(`${s.id} out of order`)
    if (s.at > D) errs.push(`${s.id} at > duration`)
    if (new Set(segs.map(x => x.id)).size !== segs.length) errs.push('duplicate segment ids')
    for (const tag of s.body_html.match(/<[^>]+>/g) || []) if (!ALLOWED.test(tag)) errs.push(`${s.id} body_html tag ${tag}`)
    if (s.kind === 'replay') { if (!s.replay) errs.push(`${s.id} replay range missing`); else { const L = s.replay.end - s.replay.start; if (L < 10 || L > 20) errs.push(`${s.id} replay ${L.toFixed(1)} s (want 10–20)`); if (s.replay.end > s.at + 0.5) errs.push(`${s.id} replays past its own pause`) } }
    else if (s.replay) errs.push(`${s.id} replay set on a ${s.kind}`)
    media(s.narration_key); media(s.image_key)
  })
  // cards
  for (const c of pkg.cards || []) {
    if (!cues[c.cue]) errs.push(`card ${c.word_form}: cue ${c.cue} out of range`)
    media(c.audio_file); media(c.picture_file); media(c.explanation_audio_file)
    if (!c.sentence.replace(/<[^>]+>/g, '').length) errs.push(`card ${c.word_form}: empty sentence`)
    // the English must quote the WHOLE card sentence and translate it, not a cut-down part
    const norm = t => t.replace(/<[^>]+>/g, '').replace(/[\s、。，．,.!?！？「」]/g, '')
    if (!norm(c.english).includes(norm(c.sentence))) errs.push(`card ${c.word_form}: english must quote the whole sentence in 「」 and translate it`)
  }
  const cueOrder = (pkg.cards || []).map(c => c.cue); if (cueOrder.some((x, k) => k && x < cueOrder[k - 1])) warn.push('cards not in video order')
  // quiz
  for (const [k, q] of (pkg.quiz || []).entries()) { const L = q.end - q.start; if (L < 20 || L > 40) errs.push(`quiz ${k + 1}: ${L.toFixed(1)} s (want 20–40)`); if (q.end > D) errs.push(`quiz ${k + 1} past the end`)
    // The quiz is normally written in English (RUNBOOK step 4); the *_en fields only matter for a Japanese one.
    // (mostly Japanese characters: an English question may still quote a Japanese term in brackets)
    const jaQuiz = (q.question.match(/[\u3040-\u30ff\u4e00-\u9fff]/g) || []).length > (q.question.match(/[A-Za-z]/g) || []).length
    const noEn = ['question_en', 'reference_en', 'key_points_en'].filter(f => !q[f]); if (jaQuiz && noEn.length) warn.push(`quiz ${k + 1}: Japanese quiz with no English (${noEn.join(', ')})`)
    if (q.key_points_en && q.key_points_en.length !== q.key_points.length) warn.push(`quiz ${k + 1}: ${q.key_points_en.length} English key points for ${q.key_points.length} Japanese ones`) }
  // media dir: nothing unreferenced
  const refs = new Set([...segs.flatMap(s => [s.narration_key, s.image_key]), ...(pkg.cards || []).flatMap(c => [c.audio_file, c.picture_file, c.explanation_audio_file])].filter(Boolean))
  for (const f of fs.readdirSync(path.join(dir, 'media'))) if (!refs.has(f)) warn.push(`unreferenced media/${f}`)
  const size = (f) => (fs.statSync(path.join(dir, f)).size / 1e6).toFixed(1)
  console.log(`${errs.length ? 'FAIL' : 'ok  '} ${pkg.youtube_id}${SUMMARY ? ` (summary, ${pkg.source_lang})` : ''} · ${(D / 60).toFixed(1)} min · ${segs.length} segments · ${cues.length} cues · ${pkg.cards?.length} cards (${pkg.cards?.filter(c => c.already_known).length} already_known) · ${pkg.stats?.coverage}% · ${pkg.stats?.difficulty} · video ${size('video.mp4')} MB`)
  for (const e of errs) console.log('  ERROR ' + e)
  for (const w of warn) console.log('  warn  ' + w)
  bad += errs.length
}
process.exit(bad ? 1 : 0)
