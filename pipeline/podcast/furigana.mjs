#!/usr/bin/env node
// Furigana for transcripts that have none: the audiobooks' chapters (episodes get theirs in run.mjs). Free: kuromoji, here.
//   node pipeline/podcast/furigana.mjs [--url=…] [--tracks=40]     (TANGO_URL, TANGO_MCP_TOKEN)
import { batches } from '../watch/line-tokens.mjs'
import { arg, connect, wordsOf } from './shared.mjs'

const tango = await connect()
try {
  const words = await wordsOf()
  const { tracks_left, tracks } = await tango.call('list_missing_furigana', { limit: Number(arg('tracks') ?? 40) })
  let done = 0
  for (const t of tracks) {
    for (;;) {
      const { total_missing, missing } = await tango.call('list_missing_furigana', { track_id: t.track_id, limit: 1000 })
      const lines = missing.map((s) => ({ index: s.index, words: words(s.text).map((w) => ({ text: w.surface, ...(w.reading ? { reading: w.reading } : {}) })) }))
      // With nothing missing the empty write still marks a rewritten transcript as looked at.
      for (const b of lines.length ? batches(lines) : [[]]) await tango.call('put_furigana', { track_id: t.track_id, sentences: b })
      if (total_missing <= missing.length) break
    }
    done++
    console.error(`${t.book} · ${t.title}`)
  }
  console.log(JSON.stringify({ tracks_done: done, tracks_left: tracks_left - done }))
} finally {
  await tango.close()
}
