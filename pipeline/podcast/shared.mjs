// What the podcast scripts share: their flags, Tango over MCP (../watch/tango.mjs), and kuromoji words.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { connect as connectTo } from '../watch/tango.mjs'
import { hira, lineTokens } from '../watch/line-tokens.mjs'
import { counted } from './counters.mjs'

export const WATCH = path.join(path.dirname(fileURLToPath(import.meta.url)), '../watch')
const argv = process.argv.slice(2)
export const arg = (n) => argv.find((a) => a.startsWith(`--${n}=`))?.split('=').slice(1).join('=')
export const flag = (n) => argv.includes(`--${n}`)

export const connect = () => connectTo(arg('url'))

/** Sentence → its words [{surface, reading?}], spelling it exactly. */
export async function wordsOf () {
  const { tk } = await import('../watch/lib/tokenizer.mjs').catch((e) => { throw e.code === 'ERR_MODULE_NOT_FOUND' ? new Error('kuromoji is missing: run `npm ci` in pipeline/watch') : e })
  return (text) => {
    // Characters outside the BMP (emoji) shift kuromoji's offsets: swapped for one private character each, then put back.
    const odd = []
    const safe = text.replace(/[\u{10000}-\u{10FFFF}]/gu, (c) => { odd.push(c); return '\uE000' })
    let k = 0
    const words = lineTokens(tk.tokenize(safe)).map((t) => ({ surface: t.surface.replace(/\uE000/g, () => odd[k++]), ...(t.reading ? { reading: hira(t.reading) } : {}) }))
    return words.map((w) => w.surface).join('') === text ? counted(words) : [{ surface: text }]
  }
}
