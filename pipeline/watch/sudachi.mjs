// Runs Sudachi (sudachi.py) over lines and splits them into words (words.mjs): what lines.mjs and known-words.mjs share.
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { lineWords, parseDict } from './words.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
let dict = null
export const wordsDict = () => (dict ??= parseDict(zlib.gunzipSync(fs.readFileSync(path.join(HERE, 'lib/words-dict.txt.gz'))).toString('utf8')))

/** Each text's morphemes. Installs Sudachi on first use (a fresh clone); a failed install throws: no silent worse split. */
export function morphemes (texts) {
  if (!fs.existsSync(path.join(HERE, 'lib/sudachi/.version'))) execFileSync(path.join(HERE, 'sudachi-setup.sh'), { stdio: ['ignore', 'ignore', 'inherit'] })
  return JSON.parse(execFileSync('python3', [path.join(HERE, 'sudachi.py')], { input: JSON.stringify(texts), encoding: 'utf8', maxBuffer: 1 << 30 }))
}

/** Each text's words, as put_video_lines takes them. `known`: the learner's known words (lib/known-words.json), or null for no `new`. */
export const splitLines = (texts, known = null) => morphemes(texts).map((ms) => lineWords(ms, { dict: wordsDict(), known }))
