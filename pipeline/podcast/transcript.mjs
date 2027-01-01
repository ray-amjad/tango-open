// A transcription (one timed character or word per token) + its cues (../watch/cues.mjs) → the sentences
// finish_podcast_episode takes: words with times and readings. Pure, so it is unit-tested (tests/unit/podcast-transcript.test.ts).

const KANJI = /[一-鿿々〆ヶ]/

/**
 * @param {{start: number, end: number, text: string, speaker?: string | null}[]} cues in seconds
 * @param {{text: string, start: number, end: number}[]} stream every transcribed token, in seconds
 * @param {(text: string) => {surface: string, reading?: string}[]} words a sentence's words, in order, spelling it out
 */
export function sentences (cues, stream, words) {
  const chars = stream.flatMap((w) => {
    const cs = [...w.text].filter((c) => c.trim())
    // A token of several characters: its time shared out evenly.
    return cs.map((c, i) => ({ c, start: w.start + ((w.end - w.start) * i) / cs.length, end: w.start + ((w.end - w.start) * (i + 1)) / cs.length }))
  })
  let at = 0
  const out = []
  for (const cue of cues) {
    const text = cue.text.trim()
    if (!text) continue
    const from = Math.round(cue.start * 1000)
    const to = Math.max(from + 1, Math.round(cue.end * 1000))
    const inside = (s) => Math.min(to, Math.max(from, Math.round(s * 1000)))
    let last = from
    const list = words(text).map((w) => {
      let start = null
      let end = null
      for (const c of w.surface) {
        if (!c.trim()) continue
        // The cues are the stream's own characters in order (a stray leading 、 dropped), so this only ever steps forward.
        let k = at
        while (k < chars.length && k < at + 40 && chars[k].c !== c) k++
        if (chars[k]?.c !== c) continue
        start ??= chars[k].start
        end = chars[k].end
        at = k + 1
      }
      const a = Math.max(last, start === null ? last : inside(start))
      const b = Math.max(a, end === null ? a : inside(end))
      last = b
      return { text: w.surface, start_ms: a, end_ms: b, ...(w.reading && KANJI.test(w.surface) ? { reading: w.reading } : {}) }
    })
    out.push({ text, start_ms: from, end_ms: to, speaker: cue.speaker ?? null, words: list })
  }
  return out
}

/** The mp3 bitrate (kbit/s, mono) that keeps an episode under Tango's 100 MB per file: 64 up to 3 h 30, less beyond. */
export function bitrateFor (seconds, maxBytes = 100 * 1024 * 1024) {
  for (const k of [64, 56, 48, 40, 32]) if ((seconds * k * 1000) / 8 < maxBytes * 0.98) return k
  return null
}
