#!/usr/bin/env node
// usage: node explain-tts.mjs <text file> <out.mp3>
// Card explanation speech at ONE speed, 6.3 morae/s, the same as the app's own clips (src/server/tts.ts). Gemini reads
// Japanese at about 5 morae/s and drifts from run to run, so each clip is measured and corrected with a
// pitch-preserving atempo.
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { countMorae } from './lib/morae.mjs'
import { encodeMp3, speakWav } from './lib/tts.mjs'

export const TARGET_MORAE_PER_SEC = 6.3
const MIN_TEMPO = 0.75, MAX_TEMPO = 1.35   // past this the text and audio have probably diverged
const MAX_READS = 3

const dur = (f) => +execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f], { encoding: 'utf8' }).trim()

export async function explainTts (textFile, out) {
  const text = fs.readFileSync(textFile, 'utf8').trim()
  const raw = `${out}.raw.wav`, attempt = `${out}.try.wav`
  const morae = countMorae(text)
  let secs = Infinity
  try {
    // A short text is sometimes read with long pauses at every comma, too slow for the clamp to reach the target:
    // read it again and keep the fastest reading.
    for (let i = 0; i < MAX_READS; i++) {
      await speakWav(text, attempt)
      const s = dur(attempt)
      if (s < secs) { fs.renameSync(attempt, raw); secs = s }
      if (!morae || TARGET_MORAE_PER_SEC / (morae / secs) <= MAX_TEMPO) break
    }
    const tempo = morae && secs ? Math.max(MIN_TEMPO, Math.min(MAX_TEMPO, TARGET_MORAE_PER_SEC / (morae / secs))) : 1
    encodeMp3(raw, out, tempo)
    return { morae, secs, tempo, rate: morae / dur(out) }
  } finally { for (const f of [raw, attempt]) fs.rmSync(f, { force: true }) }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const [textFile, out] = process.argv.slice(2)
  if (!textFile || !out) { console.error('usage: node explain-tts.mjs <text file> <out.mp3>'); process.exit(2) }
  const r = await explainTts(textFile, out)
  console.log(`${path.basename(out)}: ${r.morae} morae, ${r.secs.toFixed(2)} s raw, atempo ${r.tempo.toFixed(3)}, now ${r.rate.toFixed(2)} morae/s`)
}
