#!/usr/bin/env node
// The daily podcast run (docs/MCP.md, "Podcasts"): reads the followed feeds, then transcribes and prepares every queued
// episode that fits the month's limit.
//
//   node pipeline/podcast/run.mjs [--url=…]     needs TANGO_URL, TANGO_MCP_TOKEN and ASSEMBLYAI_API_KEY (a local Tango:
//                                               LOCAL_UPLOADS=1 in .dev.vars)
//   --max=<n>   at most n episodes this time      --keep   leave the work files
//
// Per episode: download → one mono mp3 (kept in Tango: publishers swap ads per download, so only the copy that was
// transcribed has the transcript's times) → start_podcast_episode (claims it and holds the monthly limit; nothing is paid
// for before it) → upload → AssemblyAI transcription → sentences, word times, furigana → finish_podcast_episode.
// Prints one JSON line at the end; exits 1 when an episode or a feed failed.
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { arg, connect, flag, WATCH, wordsOf } from './shared.mjs'
import { bitrateFor, sentences } from './transcript.mjs'

const MAX_DOWNLOAD = 1024 * 1024 * 1024
/** An error in the learner's words: they see it on the episode. */
class Plain extends Error {}

function download (url, file) {
  if (!/^https?:\/\//i.test(url)) throw new Plain('The feed gives no usable audio link')
  const r = spawnSync('curl', ['-sSgL', '--fail', '--proto', '=http,https', '--max-time', '1200', '--max-filesize', String(MAX_DOWNLOAD), '-A', 'Mozilla/5.0 (compatible; podcast reader)', '-w', '%{http_code}', '-o', file, '--', url], { encoding: 'utf8' })
  if (r.error) throw r.error
  if (r.status === 63) throw new Plain('The audio file is over 1 GB')
  if (r.status === 22) throw new Plain(`The publisher's audio answered with an error (${r.stdout})`)
  if (r.status !== 0) throw new Plain("The publisher's audio could not be reached")
}

const seconds = (file) => {
  const r = spawnSync('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' })
  const s = Number(r.stdout.trim())
  if (r.status !== 0 || !(s > 0)) throw new Plain('The audio file could not be read')
  return s
}

async function put (url, headers, body) {
  const res = await fetch(url, { method: 'PUT', headers: { ...headers, 'Content-Length': String(body.length) }, body })
  if (!res.ok) throw new Plain(`The upload to Tango failed (${res.status})`)
}

async function episode (tango, words, e, dir) {
  let started = false
  let spent = false
  try {
    const src = path.join(dir, 'source')
    const mp3 = path.join(dir, 'audio.mp3')
    download(e.audio_url, src)
    const kbps = bitrateFor(seconds(src))
    if (!kbps) throw new Plain('The episode is too long to keep (over 7 hours)')
    const ff = spawnSync('ffmpeg', ['-v', 'error', '-y', '-protocol_whitelist', 'file', '-i', src, '-map', '0:a:0', '-map_metadata', '-1', '-ac', '1', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', `${kbps}k`, mp3], { encoding: 'utf8' })
    if (ff.status !== 0) throw new Plain('The audio file could not be converted')
    const audio = fs.readFileSync(mp3)
    const s = await tango.call('start_podcast_episode', { episode_id: e.episode_id, duration_ms: Math.round(seconds(mp3) * 1000), size_bytes: audio.length })
    if (!s.started) return { state: s.reason, message: s.message }
    started = true
    await put(s.upload_url, { 'Content-Type': s.headers['Content-Type'] }, audio)
    spent = true
    try {
      execFileSync('node', [path.join(WATCH, 'transcribe.mjs'), dir], { stdio: ['ignore', 'ignore', 'inherit'] })
      execFileSync('node', [path.join(WATCH, 'cues.mjs'), dir], { stdio: ['ignore', 'ignore', 'inherit'] })
    } catch { throw new Plain('The transcription failed') }
    const read = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))
    const lines = sentences(read('transcript.json').cues, read('words.json').words, words)
    if (!lines.length) throw new Plain('No speech was found in the audio')
    const { uploads: [slot] } = await tango.call('create_upload_urls', { files: [{ content_type: 'application/json', youtube_id: s.package_id }] })
    await put(slot.upload_url, slot.headers, Buffer.from(JSON.stringify({ sentences: lines })))
    const f = await tango.call('finish_podcast_episode', { episode_id: e.episode_id, transcript_key: slot.key })
    return { state: 'ready', sentences: f.sentences }
  } catch (err) {
    console.error(`episode ${e.episode_id}: ${err.message}`)
    const f = await tango.call('fail_podcast_episode', { episode_id: e.episode_id, error: err instanceof Plain ? err.message : 'Processing failed', spent: started && spent }).catch((x) => console.error(`could not report it: ${x.message}`))
    return { state: 'failed', message: err.message.slice(0, 300), tries_left: f?.tries_left ?? null }
  }
}

const tango = await connect().catch((e) => { console.error(`Tango can't be reached: ${e.cause?.message ?? e.message}`); process.exit(1) })
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tango-podcast-'))
let bad = false
try {
  const { checked, queue, usage } = await tango.call('check_podcasts', {})
  const feeds = checked.filter((c) => c.error).map((c) => ({ show: c.show, error: c.error }))
  const max = Number(arg('max') ?? Infinity)
  // Before anything is claimed: a missing key would use up every episode's tries.
  if (queue.length && !process.env.ASSEMBLYAI_API_KEY) throw new Plain(`ASSEMBLYAI_API_KEY is not set (${queue.length} episodes are waiting)`)
  const words = queue.length ? await wordsOf() : null
  const done = []
  for (const e of queue) {
    if (done.filter((d) => d.state === 'ready' || d.state === 'failed').length >= max) break
    // The feed's own length already says it cannot fit: leave it without downloading it.
    const used = usage.usedMs + done.reduce((n, d) => n + (d.state === 'ready' ? d.ms : 0), 0)
    const fits = used + e.duration_ms <= usage.capHours * 3_600_000 && used < usage.capHours * 3_600_000
    const dir = path.join(work, String(e.episode_id))
    fs.mkdirSync(dir)
    const r = fits ? await episode(tango, words, e, dir) : { state: 'monthly_limit' }
    done.push({ show: e.show, title: e.title, ms: e.duration_ms, ...r })
    if (!flag('keep')) fs.rmSync(dir, { recursive: true, force: true })
    console.error(`${r.state}: ${e.show} · ${e.title}`)
  }
  bad = feeds.length > 0 || done.some((d) => d.state === 'failed')
  console.log(JSON.stringify({ shows_checked: checked.length, new_episodes: checked.reduce((n, c) => n + c.new_episodes, 0), feeds_failing: feeds, episodes: done, hours: { used_before: +(usage.usedMs / 3_600_000).toFixed(2), limit: usage.capHours } }))
} catch (e) {
  console.error(e instanceof Plain ? e.message : e)
  bad = true
} finally {
  await tango.close()
  if (!flag('keep')) fs.rmSync(work, { recursive: true, force: true })
}
process.exitCode = bad ? 1 : 0
