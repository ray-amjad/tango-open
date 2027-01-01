#!/usr/bin/env node
// 見る lines: English + word tokens for every transcript line, so the player shows English under each line, furigana
// and a card per word (docs/MCP.md, "Lines"). Two steps around the English, which you write yourself:
//
//   1. node lines.mjs <video id | youtube_id> [--kind=hybrid|summary] [--all] [--url=…]
//        Asks Tango which lines are missing or stale (list_video_lines_missing; --all: every line, via get_video),
//        splits them into words with Sudachi (sudachi.mjs, words.mjs; `new` from lib/known-words.json) and writes
//        work/lines/<video id>.json: { video_id, youtube_id, kind, title, lines: [{ index, text, start, end, en: "", tokens }] }.
//      node lines.mjs <video id> --cues=<file>   (offline: the cues from a package.json, a get_video result or a
//        cue array; no Tango call). --out=<file> writes somewhere else.
//      node lines.mjs <video id> --retoken [--url=…]   (the splitter got better: every line of the video
//        again, with its English as it is, in work/lines/<video id>.retoken.json, ready for --put. The words it has now are kept beside it in
//        work/lines/<video id>.before.json, in the same shape: --put that file to go back.)
//   2. Fill in every line's "en" (natural English for the whole line, the speaker's register), then
//      node lines.mjs --put work/lines/<video id>.json [--url=…]
//        Calls put_video_lines in batches. Lines with an empty en are refused.
//
// Tango is reached with TANGO_URL (or --url) and TANGO_MCP_TOKEN (tango.mjs). Needs `npm ci` here, ./sudachi-setup.sh
// (run by itself when missing) and `pnpm install` at the repo root.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { batches } from './line-tokens.mjs'
import { splitLines } from './sudachi.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const arg = (n) => argv.find((a) => a.startsWith(`--${n}=`))?.split('=').slice(1).join('=')
const flag = (n) => argv.includes(`--${n}`)
const positional = argv.filter((a) => !a.startsWith('--'))

function usage () {
  console.error('usage: node lines.mjs <video id | youtube_id> [--kind=hybrid|summary] [--all | --retoken] [--cues=<file>] [--out=<file>] [--url=…]\n       node lines.mjs --put <work/lines/<id>.json> [--url=…]')
  process.exit(2)
}

/** Loaded only when needed: --cues works without the repo root's packages. */
const tango = async () => (await import('./tango.mjs')).connect(arg('url'))

function knownSet () {
  const file = path.join(HERE, 'lib/known-words.json')
  if (!fs.existsSync(file)) {
    console.error('lib/known-words.json not found (run ./known.sh): tokens get no `new` flag, so furigana "new words only" shows none for this video')
    return null
  }
  return new Set(JSON.parse(fs.readFileSync(file, 'utf8')))
}

/** Cues from a package.json ({transcript: {cues}}), a get_video result (same) or a bare cue array. */
function cuesFromFile (file) {
  const j = JSON.parse(fs.readFileSync(file, 'utf8'))
  const cues = Array.isArray(j) ? j : j.transcript?.cues ?? j.cues
  if (!Array.isArray(cues)) throw new Error(`${file}: no transcript.cues`)
  return cues.map((c, k) => ({ index: c.i ?? c.index ?? k, text: c.text, start: c.start, end: c.end }))
}

async function prepare () {
  const ref = positional[0]
  if (!ref || (flag('retoken') && arg('cues'))) usage()   // a redo starts from what Tango holds
  let meta = { video_id: ref, youtube_id: null, kind: arg('kind') ?? null, title: '' }
  let cues
  let before = null
  if (arg('cues')) cues = cuesFromFile(arg('cues'))
  else {
    const t = await tango()
    try {
      if (flag('all') || flag('retoken')) {
        const v = await t.call('get_video', { id: ref, ...(arg('kind') ? { kind: arg('kind') } : {}), include_transcript: true })
        meta = { video_id: v.id, youtube_id: v.youtube_id, kind: v.kind ?? arg('kind') ?? null, title: v.title }
        cues = v.transcript.cues.map((c) => ({ index: c.i, text: c.text, start: c.start, end: c.end }))
        if (flag('retoken')) {
          // Only lines that have English now: a missing or stale line is the ordinary run's work.
          const have = v.transcript.cues.filter((c) => c.en && c.tokens)
          before = have.map((c) => ({ index: c.i, text: c.text, start: c.start, end: c.end, en: c.en, tokens: c.tokens }))
          cues = before.map(({ tokens: _, ...c }) => c)
        }
      } else {
        const r = await t.call('list_video_lines_missing', { video_id: ref, ...(arg('kind') ? { kind: arg('kind') } : {}), limit: 2000 })
        const v = r.videos[0]
        meta = { video_id: v.video_id, youtube_id: v.youtube_id, kind: v.kind, title: v.title }
        cues = [...v.missing, ...v.stale.map((s) => ({ index: s.index, text: s.text, previous_en: s.en }))].sort((a, b) => a.index - b.index)
        if (r.truncated) console.error(`Only ${r.listed} of ${r.total_missing} lines listed: run again after --put for the rest`)
        console.error(`${v.title}: ${v.done}/${v.cue_count} lines done, ${cues.length} to write`)
      }
    } finally {
      await t.close()
    }
  }
  const tokens = splitLines(cues.map((c) => c.text), knownSet())
  const lines = cues.map((c, k) => ({ ...c, en: before ? c.en : '', tokens: tokens[k] }))
  // A redo has its own file: work/lines/<id>.json may hold English nobody has put yet.
  const out = arg('out') ?? path.join(HERE, 'work/lines', `${meta.video_id}${before ? '.retoken' : ''}.json`)
  fs.mkdirSync(path.dirname(out), { recursive: true })
  const old = `${out.replace(/(\.retoken)?\.json$/, '')}.before.json`
  if (before) {
    // The first run's copy is the one to go back to: a second run must not replace it.
    if (!fs.existsSync(old)) fs.writeFileSync(old, JSON.stringify({ ...meta, lines: before }))
  }
  fs.writeFileSync(out, JSON.stringify({ ...meta, lines }, null, 1))
  if (before) {
    console.log(`${lines.length} lines → ${path.relative(process.cwd(), out)} (as they were: ${path.basename(old)}). English unchanged: node lines.mjs --put ${path.relative(process.cwd(), out)}`)
    return
  }
  console.log(`${lines.length} lines → ${path.relative(process.cwd(), out)}: fill in each "en", then node lines.mjs --put ${path.relative(process.cwd(), out)}`)
}

async function put () {
  const file = positional[0]
  if (!file) usage()
  const j = JSON.parse(fs.readFileSync(file, 'utf8'))
  const empty = j.lines.filter((l) => !l.en?.trim()).map((l) => l.index)
  if (empty.length) throw new Error(`${empty.length} lines have no English yet (index ${empty.slice(0, 10).join(', ')}${empty.length > 10 ? ', …' : ''}): fill in "en" first`)
  const lines = j.lines.map((l) => ({ index: l.index, en: l.en.trim(), tokens: l.tokens }))
  const t = await tango()
  try {
    let last
    for (const b of batches(lines)) {
      last = await t.call('put_video_lines', { video_id: j.video_id, ...(j.kind ? { kind: j.kind } : {}), lines: b })
      console.log(`wrote ${b.length} lines (${b[0].index}–${b[b.length - 1].index}): ${last.done}/${last.cue_count} done`)
    }
  } finally {
    await t.close()
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  (flag('put') ? put() : prepare()).catch((e) => {
    console.error(e.message ?? e)
    process.exit(1)
  })
}
