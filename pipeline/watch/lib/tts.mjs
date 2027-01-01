// Japanese speech from Gemini TTS: the same model, voice and request as the app's own src/server/tts.ts.
// GEMINI_API_KEY is required. GEMINI_BASE_URL is for a proxy or a test server.
//   node lib/tts.mjs <text file> <out.mp3>     one clip at Gemini's own speed (help-track narration, a summary's voice)
// Card explanations go through ../explain-tts.mjs instead, which sets the speed.
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const TTS_MODEL = 'gemini-3.8-flash-tts'
export const TTS_VOICE = 'Puck'

/** Gemini's audio as a WAV file's bytes. Some models answer with bare 16-bit mono PCM: that gets a WAV header. */
function asWav (bytes, mimeType = '') {
  if (bytes.toString('latin1', 0, 4) === 'RIFF') return bytes
  const rate = Number(/rate=(\d+)/.exec(mimeType)?.[1] ?? 24000)
  const h = Buffer.alloc(44)
  h.write('RIFF', 0); h.writeUInt32LE(36 + bytes.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16)
  h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28)
  h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(bytes.length, 40)
  return Buffer.concat([h, bytes])
}

/** Writes `text`, spoken, to the WAV file `out`. */
export async function speakWav (text, out) {
  const key = process.env.GEMINI_API_KEY
  if (!key) throw new Error('GEMINI_API_KEY is not set')
  const base = (process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com').replace(/\/$/, '')
  const body = JSON.stringify({
    contents: [{ parts: [{ text }] }],
    generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: TTS_VOICE } } } }
  })
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${base}/v1beta/models/${TTS_MODEL}:generateContent`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key }, body, signal: AbortSignal.timeout(90_000) })
    if ((res.status === 429 || res.status >= 500) && attempt < 3) { await new Promise((r) => setTimeout(r, 5000 * (attempt + 1))); continue }
    if (!res.ok) throw new Error(`Gemini TTS ${res.status}: ${(await res.text()).slice(0, 300)}`)
    const part = (await res.json()).candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData
    if (!part) throw new Error('Gemini TTS returned no audio')
    fs.writeFileSync(out, asWav(Buffer.from(part.data, 'base64'), part.mimeType))
    return
  }
}

/** WAV → mp3, played `tempo` times faster with the pitch kept. */
export function encodeMp3 (wav, out, tempo = 1) {
  execFileSync('ffmpeg', ['-nostdin', '-y', '-loglevel', 'error', '-i', wav, ...(tempo === 1 ? [] : ['-filter:a', `atempo=${tempo.toFixed(4)}`]), '-c:a', 'libmp3lame', '-q:a', '2', out])
}

/** Writes `text`, spoken at Gemini's own speed, to the mp3 `out`. */
export async function speak (text, out) {
  const wav = `${out}.raw.wav`
  try {
    await speakWav(text, wav)
    encodeMp3(wav, out)
  } finally { fs.rmSync(wav, { force: true }) }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const [textFile, out] = process.argv.slice(2)
  if (!textFile || !out) { console.error('usage: node lib/tts.mjs <text file> <out.mp3>'); process.exit(2) }
  await speak(fs.readFileSync(textFile, 'utf8').trim(), out)
}
