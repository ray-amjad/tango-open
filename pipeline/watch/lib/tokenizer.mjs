// What the scripts share: kuromoji, and the learner's known and queued words (made by ../known.sh).
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import kuromoji from 'kuromoji'

const at = (rel) => fileURLToPath(new URL(rel, import.meta.url))

export const tk = await new Promise((ok, no) => kuromoji.builder({ dicPath: at('../node_modules/kuromoji/dict') }).build((e, t) => e ? no(e) : ok(t)))

function read (name) {
  const file = at(name)
  if (!fs.existsSync(file)) { console.error(`lib/${name} is missing: run ./known.sh in pipeline/watch first (RUNBOOK.md, "Known words")`); process.exit(1) }
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}
/** Words that count as known (lib/known.json). */
export const knownWords = () => new Set(read('known.json'))
/** Words waiting as unstudied new cards (lib/targets.json): { word: { reading, deck, pos, id } }. */
export const targetWords = () => read('targets.json')
