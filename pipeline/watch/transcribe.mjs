#!/usr/bin/env node
// usage: node transcribe.mjs <workdir/<id>> [--lang ja|en] [--fresh]
//   Reads <dir>/audio.mp3, writes <dir>/words.json:
//     { provider, model, language, duration, words: [{ text, start, end, speaker }] }   (seconds; speaker "A"/"B"/… or null)
//   The raw answer is kept in <dir>/assemblyai.json and reused, so a second run costs nothing; --fresh pays for a new one.
//   keyterms/<id>.txt (one name or domain word per line, at most 100) helps the model hear them.
// usage: node transcribe.mjs --text <audio file> [--lang ja|en]     prints what a short clip says (verify-cards.sh)
// Never uses YouTube's captions: they are too rough for a transcript the learner reads.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { transcribeFile } from './lib/assemblyai.mjs'

const args = process.argv.slice(2)
const at = args.indexOf('--lang')
const lang = at >= 0 ? args.splice(at, 2)[1] : 'ja'
const target = args.find((a) => !a.startsWith('--'))
if (!target) { console.error('usage: node transcribe.mjs <workdir/<id>> [--lang ja|en] [--fresh]  |  --text <audio file>'); process.exit(2) }

if (args.includes('--text')) {
  console.log((await transcribeFile(target, { lang, speakers: false })).text ?? '')
} else {
  const audio = path.join(target, 'audio.mp3'), raw = path.join(target, 'assemblyai.json')
  if (!fs.existsSync(audio)) throw new Error(`missing ${audio} (run fetch.sh first)`)
  const terms = path.join(path.dirname(fileURLToPath(import.meta.url)), 'keyterms', `${path.basename(path.resolve(target))}.txt`)
  const keyterms = fs.existsSync(terms) ? fs.readFileSync(terms, 'utf8').split('\n').map((x) => x.trim()).filter((x) => x && !x.startsWith('#')).slice(0, 100) : []
  if (args.includes('--fresh') || !fs.existsSync(raw)) fs.writeFileSync(raw, JSON.stringify(await transcribeFile(audio, { lang, keyterms })))
  const t = JSON.parse(fs.readFileSync(raw, 'utf8'))
  const words = (t.words ?? []).map((w) => ({ text: w.text, start: w.start / 1000, end: w.end / 1000, speaker: w.speaker ?? null }))
  if (!words.length) throw new Error('AssemblyAI found no words in the audio')
  const model = t.speech_model_used ?? null
  fs.writeFileSync(path.join(target, 'words.json'), JSON.stringify({ provider: 'assemblyai', model, language: lang, duration: t.audio_duration ?? words.at(-1).end, words }))
  console.log(`assemblyai${model ? ` (${model})` : ''}: ${words.length} tokens, ${words.map((w) => w.text).join('').length} chars, ${new Set(words.map((w) => w.speaker)).size} speakers, ${keyterms.length} keyterms`)
}
