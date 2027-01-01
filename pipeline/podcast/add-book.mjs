#!/usr/bin/env node
// Adds an audiobook to Listen (聴く) from a folder of audio files, one file per chapter, with its transcript.
//
//   node pipeline/podcast/add-book.mjs <folder> [--title=…] [--author=…] [--shelf=unlistened|listening|listened] [--slug=…]
//                                               [--cover=<image>] [--no-transcript] [--url=…]
//
// Needs TANGO_URL and TANGO_MCP_TOKEN (a local Tango: nothing, its token is read from .dev.vars), ffmpeg, `npm ci` in
// pipeline/watch and, for the transcript, ASSEMBLYAI_API_KEY. Chapters go in file name order; the title defaults to the
// folder's name and a chapter's title to its file name. Files that are not mp3, or are too big for Tango (100 MB), are
// converted. Run it again after an interruption: uploaded chapters and finished transcripts are skipped, and paid
// transcriptions are kept in <folder>/.tango/. Only add audio the learner has the right to copy.
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { arg, connect, flag, WATCH, wordsOf } from './shared.mjs'
import { bitrateFor, sentences } from './transcript.mjs'

const AUDIO = /\.(mp3|m4a|m4b|aac|ogg|opus|wav|flac)$/i
const MAX_BYTES = 100 * 1024 * 1024
const folder = process.argv.slice(2).find((a) => !a.startsWith('--'))
const fail = (m) => { console.error(`add-book: ${m}`); process.exit(1) }
if (!folder || !fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) fail('usage: node pipeline/podcast/add-book.mjs <folder of audio files> [--title=…] [--author=…]')

const files = fs.readdirSync(folder).filter((f) => AUDIO.test(f) && !f.startsWith('.')).sort((a, b) => a.localeCompare(b, 'ja', { numeric: true }))
if (!files.length) fail(`no audio files in ${folder}`)
const transcribe = !flag('no-transcript')
if (transcribe && !process.env.ASSEMBLYAI_API_KEY) fail('ASSEMBLYAI_API_KEY is not set (or pass --no-transcript for sound without text)')
const name = path.basename(path.resolve(folder))
const slug = arg('slug') ?? name
const work = path.join(folder, '.tango')
fs.mkdirSync(work, { recursive: true })

const seconds = (file) => {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' })
  const s = Number(r.stdout?.trim())
  if (r.error) fail('ffprobe is missing: install ffmpeg')
  if (r.status !== 0 || !(s > 0)) fail(`${file} could not be read`)
  return s
}

const chapters = files.map((file, i) => {
  const src = path.join(folder, file)
  const base = file.replace(AUDIO, '')
  const dir = path.join(work, base)
  const mp3 = path.join(dir, 'audio.mp3')
  fs.mkdirSync(dir, { recursive: true })
  if (!fs.existsSync(mp3)) {
    if (/\.mp3$/i.test(file) && fs.statSync(src).size <= MAX_BYTES) fs.copyFileSync(src, mp3)
    else {
      const kbps = bitrateFor(seconds(src))
      if (!kbps) fail(`${file} is over 7 hours: split it into chapters first`)
      console.error(`converting ${file}`)
      const part = path.join(dir, 'part.mp3')
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', src, '-map', '0:a:0', '-map_metadata', '-1', '-ac', '1', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', `${kbps}k`, part], { stdio: 'inherit' })
      fs.renameSync(part, mp3)
    }
  }
  return { dir, mp3, filename: `${base}.mp3`, title: base, duration_ms: Math.round(seconds(mp3) * 1000), size_bytes: fs.statSync(mp3).size, sort_index: i }
})

const tango = await connect()
try {
  const books = (await tango.call('list_books', {})).books
  let id = books.find((b) => b.slug === slug)?.id
  if (!id) {
    const made = await tango.call('create_book', { slug, title: arg('title') ?? name, ...(arg('author') ? { author: arg('author') } : {}), shelf: arg('shelf') ?? 'unlistened' })
    id = made.id ?? made.book?.id
  }
  if (!id) fail('Tango gave no book id')
  const cover = arg('cover')
  if (cover) await tango.call('set_book_cover', { book: id, image_base64: fs.readFileSync(cover).toString('base64') })

  const { chapters: slots } = await tango.call('add_chapters', { book_id: id, chapters: chapters.map(({ filename, title, duration_ms, size_bytes, sort_index }) => ({ filename, title, duration_ms, size_bytes, sort_index })) })
  const slotOf = new Map(slots.map((s) => [s.filename, s]))
  for (const c of chapters) {
    const s = slotOf.get(c.filename)
    if (s.uploaded) continue
    console.error(`uploading ${c.filename}`)
    const res = await fetch(s.upload_url, { method: 'PUT', headers: { ...s.headers, 'Content-Length': String(c.size_bytes) }, body: fs.readFileSync(c.mp3) })
    if (!res.ok) fail(`${c.filename}: the upload answered ${res.status} ${(await res.text()).slice(0, 200)}`)
  }
  const { missing } = await tango.call('confirm_chapters', { book_id: id })
  if (missing?.length) fail(`not uploaded: ${JSON.stringify(missing)}`)

  let written = 0
  if (transcribe) {
    const words = await wordsOf()
    const { tracks } = await tango.call('get_book', { book: id })
    for (const c of chapters) {
      const trackId = slotOf.get(c.filename).track_id
      if (tracks.find((t) => t.id === trackId)?.status === 'completed') continue
      console.error(`transcribing ${c.filename}`)
      execFileSync('node', [path.join(WATCH, 'transcribe.mjs'), c.dir], { stdio: ['ignore', 'ignore', 'inherit'] })
      execFileSync('node', [path.join(WATCH, 'cues.mjs'), c.dir], { stdio: ['ignore', 'ignore', 'inherit'] })
      const read = (f) => JSON.parse(fs.readFileSync(path.join(c.dir, f), 'utf8'))
      const lines = sentences(read('transcript.json').cues, read('words.json').words, words)
      if (!lines.length) { console.error(`${c.filename}: no speech found`); continue }
      // Readings go in afterwards (furigana.mjs): put_transcript takes words with times only.
      await tango.call('put_transcript', { track_id: trackId, sentences: lines.map((l) => ({ ...l, words: l.words.map(({ text, start_ms, end_ms }) => ({ text, start_ms, end_ms })) })) })
      written++
    }
  }
  console.log(JSON.stringify({ book_id: id, chapters: chapters.length, transcripts_written: written, page: `/listen/book/${id}` }))
  if (written) console.error('Next: node pipeline/podcast/furigana.mjs')
} finally {
  await tango.close()
}
