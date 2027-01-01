// AssemblyAI speech-to-text over REST: upload the local file, start a job, wait for it.
// ASSEMBLYAI_API_KEY is required. ASSEMBLYAI_BASE_URL picks another region (EU: https://api.eu.assemblyai.com).
import fs from 'node:fs'

const MAX_WAIT_MS = 2 * 3600_000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function request (path, init = {}) {
  const key = process.env.ASSEMBLYAI_API_KEY
  if (!key) throw new Error('ASSEMBLYAI_API_KEY is not set')
  const url = `${(process.env.ASSEMBLYAI_BASE_URL || 'https://api.assemblyai.com').replace(/\/$/, '')}/v2${path}`
  for (let attempt = 0; ; attempt++) {
    let res, text
    try {
      res = await fetch(url, { ...init, headers: { ...init.headers, authorization: key }, signal: AbortSignal.timeout(10 * 60_000) })
      text = await res.text()
    } catch (e) {
      // Only a GET is safe to repeat blindly: a repeated POST could pay for two jobs.
      if (!init.method && attempt < 4) { await sleep(3000 * (attempt + 1)); continue }
      throw new Error(`AssemblyAI ${path}: ${e.cause?.message ?? e.message}`)
    }
    if (res.ok) return JSON.parse(text)
    if ((res.status === 429 || (res.status >= 500 && !init.method)) && attempt < 4) { await sleep(3000 * (attempt + 1)); continue }
    throw new Error(`AssemblyAI ${path}: ${res.status} ${text.slice(0, 300)}`)
  }
}

/** The finished transcript object, as the API returns it (words with start/end in ms and a speaker letter). */
export async function transcribeFile (file, { lang = 'ja', speakers = true, keyterms = [] } = {}) {
  const { upload_url } = await request('/upload', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: fs.readFileSync(file) })
  const job = await request('/transcript', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      audio_url: upload_url,
      // In order of preference: Universal-2 takes over for a language the first model lacks.
      speech_models: ['assemblyai-stt-3-7', 'universal-2'],
      language_code: lang,
      speaker_labels: speakers,
      punctuate: true,
      format_text: true,
      ...(keyterms.length ? { keyterms_prompt: keyterms } : {})
    })
  })
  const until = Date.now() + MAX_WAIT_MS
  for (;;) {
    const t = await request(`/transcript/${job.id}`)
    if (t.status === 'completed') return t
    if (t.status === 'error') throw new Error(`AssemblyAI: ${t.error}`)
    if (Date.now() > until) throw new Error(`AssemblyAI: job ${job.id} is still ${t.status} after ${MAX_WAIT_MS / 3600_000} hours`)
    await sleep(3000)
  }
}
