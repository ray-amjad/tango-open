import { Mp3Encoder } from "@breezystack/lamejs";
import { ulid } from "ulid";
import { anthropicText, MODELS } from "./ai";
import { env, secret, type Db } from "./env";
import { HttpError } from "./errors";
import { liveNote, updateNote } from "./notes";
import { plainText } from "./recordings";

// Explanation audio, made in the Worker: the same recipe as the learner's sentence-mining skill (.claude/skills/sentence-mining/scripts/generate_media.py + _speed.py), so a routine with no Gemini key, Python
// or ffmpeg can voice a card. Gemini reads Japanese at a rate that drifts by ~25% run to run, so every clip is
// measured (spoken morae / seconds) and time-stretched, pitch kept, to TARGET_MORAE_PER_SEC.

export const TTS_MODEL = "gemini-3.8-flash-tts";
export const TTS_VOICE = "Puck";
/** The speed of a typical card (the skill's _speed.py). */
export const TARGET_MORAE_PER_SEC = 6.3;
/** Past this the text and the audio have probably diverged (_speed.py's clamp). */
export const MIN_TEMPO = 0.75;
export const MAX_TEMPO = 1.35;
const MP3_KBPS = 64;
/** Gemini sometimes reads a short text with long pauses at every comma; read it again (at most this many times in
 *  all) while the clamp can't reach the target, and keep the fastest reading. */
const MAX_READS = 3;

const SMALL = new Set("ゃゅょぁぃぅぇぉゎャュョァィゥェォヮ");

/** Morae in a kana reading: every kana and ー, except the small kana that join the one before. */
export function countKanaMorae(kana: string): number {
  let n = 0;
  for (const c of kana) if (/[ぁ-ゖァ-ヺー]/.test(c) && !SMALL.has(c)) n++;
  return n;
}

/** A rough count from the text alone (kana as they are, about 1.7 morae a kanji): the fallback when the reading
 *  can't be fetched. */
export function estimateMorae(text: string): number {
  let kanji = 0;
  for (const c of text) if (/[一-鿿々]/.test(c)) kanji++;
  return countKanaMorae(text) + Math.round(kanji * 1.7);
}

/** Spoken morae of a Japanese text, from its reading. The skill reads it with SudachiPy; a Worker can't load a
 *  dictionary that size, so Claude Haiku writes the reading out in katakana. */
export async function spokenMorae(text: string): Promise<{ morae: number; from: "reading" | "estimate" }> {
  try {
    const kana = await anthropicText({
      model: MODELS.haiku,
      system:
        "Write out how the user's Japanese text is read aloud, in katakana only: every word, numbers and Latin letters as spoken, " +
        "long vowels as written in standard katakana readings. No punctuation, spaces, romaji or comments.",
      messages: [{ role: "user", content: text }],
      maxTokens: 2000,
    });
    const morae = countKanaMorae(kana);
    if (morae > 0) return { morae, from: "reading" };
  } catch (e) {
    console.error("tts: reading failed, estimating morae", e);
  }
  return { morae: estimateMorae(text), from: "estimate" };
}

export type Pcm = { samples: Int16Array; rate: number };

/** A WAV's 16-bit mono PCM (Gemini 3.8 returns a finished WAV). */
export function parseWav(bytes: Uint8Array): Pcm {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o: number) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a WAV");
  let rate = 24000;
  let bits = 16;
  let channels = 1;
  for (let o = 12; o + 8 <= bytes.length; ) {
    const id = tag(o);
    // A streamed WAV can carry 0xFFFFFFFF as its data size: read to the end.
    const size = Math.min(v.getUint32(o + 4, true), bytes.length - o - 8);
    if (id === "fmt ") {
      channels = v.getUint16(o + 10, true);
      rate = v.getUint32(o + 12, true);
      bits = v.getUint16(o + 22, true);
    } else if (id === "data") {
      if (bits !== 16 || channels !== 1) throw new Error(`WAV is ${channels} channel(s) at ${bits} bits; expected mono 16-bit`);
      const n = Math.floor(size / 2);
      const samples = new Int16Array(n);
      for (let i = 0; i < n; i++) samples[i] = v.getInt16(o + 8 + i * 2, true);
      return { samples, rate };
    }
    o += 8 + size + (size % 2);
  }
  throw new Error("WAV has no data chunk");
}

/** Gemini's audio: a WAV, or (older models) headerless 16-bit little-endian PCM with the rate in its mime type. */
export function decodeGeminiAudio(bytes: Uint8Array, mimeType = ""): Pcm {
  if (bytes.length >= 12 && String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF") return parseWav(bytes);
  const rate = Number(/rate=(\d+)/.exec(mimeType)?.[1] ?? 24000);
  const n = Math.floor(bytes.length / 2);
  const v = new DataView(bytes.buffer, bytes.byteOffset, n * 2);
  const samples = new Int16Array(n);
  for (let i = 0; i < n; i++) samples[i] = v.getInt16(i * 2, true);
  return { samples, rate };
}

/** One Gemini TTS call. 429s are retried with a growing wait, as the skill does. */
export async function geminiSpeech(text: string, fetcher: typeof fetch = fetch): Promise<Pcm> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${TTS_MODEL}:generateContent`;
  const body = JSON.stringify({
    contents: [{ parts: [{ text }] }],
    generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: TTS_VOICE } } } },
  });
  for (let attempt = 0; ; attempt++) {
    const res = await fetcher(url, { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": secret("GEMINI_API_KEY") }, body, signal: AbortSignal.timeout(90_000) });
    if (res.status === 429 && attempt < 3) {
      await new Promise((r) => setTimeout(r, 5_000 * (attempt + 1)));
      continue;
    }
    if (!res.ok) throw new HttpError(502, `Gemini TTS ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const j = (await res.json()) as { candidates?: { content?: { parts?: { inlineData?: { data?: string; mimeType?: string } }[] } }[] };
    const part = j.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData;
    if (!part?.data) throw new HttpError(502, "Gemini TTS returned no audio");
    const bin = atob(part.data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return decodeGeminiAudio(bytes, part.mimeType);
  }
}

/** WSOLA time-stretch: plays `tempo` times faster with the pitch kept (what ffmpeg's atempo does for the skill).
 *  40 ms Hann frames at 50% overlap; each next frame is taken from within ±10 ms of where it should come from, at the
 *  offset that best continues the frame before it. */
export function timeStretch(input: Int16Array, rate: number, tempo: number): Int16Array {
  if (Math.abs(tempo - 1) < 0.005 || input.length < rate / 10) return input;
  const x = Float32Array.from(input);
  const N = Math.round(rate * 0.04);
  const Hs = N >> 1;
  const Ha = Hs * tempo;
  const tol = Math.round(rate * 0.01);
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
  const outLen = Math.round(input.length / tempo);
  const y = new Float32Array(outLen + N);
  const w = new Float32Array(outLen + N);
  let prev = 0;
  for (let m = 0; ; m++) {
    const target = Math.round(m * Ha);
    const out = m * Hs;
    if (target + N > x.length || out >= outLen) break;
    let pos = target;
    if (m > 0) {
      const nat = prev + Hs;
      if (nat + N <= x.length) {
        let best = -Infinity;
        for (let d = -tol; d <= tol; d += 2) {
          const p = target + d;
          if (p < 0 || p + N > x.length) continue;
          let c = 0;
          for (let i = 0; i < N; i += 4) c += x[nat + i] * x[p + i];
          if (c > best) {
            best = c;
            pos = p;
          }
        }
      }
    }
    for (let i = 0; i < N; i++) {
      y[out + i] += x[pos + i] * win[i];
      w[out + i] += win[i];
    }
    prev = pos;
  }
  const res = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const s = w[i] > 1e-3 ? y[i] / w[i] : 0;
    res[i] = Math.max(-32768, Math.min(32767, Math.round(s)));
  }
  return res;
}

export function encodeMp3({ samples, rate }: Pcm): Uint8Array {
  const enc = new Mp3Encoder(1, rate, MP3_KBPS);
  const parts: Uint8Array[] = [];
  for (let i = 0; i < samples.length; i += 1152) {
    const out = enc.encodeBuffer(samples.subarray(i, i + 1152));
    if (out.length) parts.push(out);
  }
  const end = enc.flush();
  if (end.length) parts.push(end);
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    all.set(p, o);
    o += p.length;
  }
  return all;
}

export type ExplanationClip = { mp3: Uint8Array; morae: number; moraeFrom: "reading" | "estimate"; rawSecs: number; tempo: number; secs: number; rate: number; reads: number };

/** Speech for an explanation at TARGET_MORAE_PER_SEC. */
export async function explanationClip(text: string, fetcher: typeof fetch = fetch): Promise<ExplanationClip> {
  const [{ morae, from }, first] = await Promise.all([spokenMorae(text), geminiSpeech(text, fetcher)]);
  let pcm = first;
  let reads = 1;
  const secsOf = (p: Pcm) => p.samples.length / p.rate;
  while (reads < MAX_READS && morae && TARGET_MORAE_PER_SEC / (morae / secsOf(pcm)) > MAX_TEMPO) {
    const again = await geminiSpeech(text, fetcher);
    reads++;
    if (secsOf(again) < secsOf(pcm)) pcm = again;
  }
  const rawSecs = secsOf(pcm);
  const tempo = morae && rawSecs ? Math.max(MIN_TEMPO, Math.min(MAX_TEMPO, TARGET_MORAE_PER_SEC / (morae / rawSecs))) : 1;
  const samples = timeStretch(pcm.samples, pcm.rate, tempo);
  const secs = samples.length / pcm.rate;
  return { mp3: encodeMp3({ samples, rate: pcm.rate }), morae, moraeFrom: from, rawSecs, tempo, secs, rate: secs ? morae / secs : 0, reads };
}

/** The skill's model tag (generate_media_bank.model_tag): `tts::gemini-3-8-flash-tts`, so its audio mode's --stale sees
 *  clips made here as current. */
export const TTS_TAG = `tts::${TTS_MODEL.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}`;
export const MAX_TTS_NOTES = 10;

export type ExplanationAudioResult =
  | { note_id: string; word: string; status: "made"; key: string; morae: number; morae_from: "reading" | "estimate"; raw_secs: number; tempo: number; secs: number; morae_per_sec: number; reads: number }
  | { note_id: string; word?: string; status: "skipped" | "failed"; reason: string };

/** Voices each note's explanation and puts the clip on the note (replacing any old one, which stays in R2 until the
 *  media sweep). A note that already has explanation audio is skipped unless `force`. Its ai_instructions are left
 *  as they are: new audio is not a fix of what the learner asked for. */
export async function generateExplanationAudio(d: Db, noteIds: string[], o: { force?: boolean; fetcher?: typeof fetch } = {}): Promise<ExplanationAudioResult[]> {
  if (!noteIds.length || noteIds.length > MAX_TTS_NOTES) throw new HttpError(400, `Pass between 1 and ${MAX_TTS_NOTES} note_ids`);
  secret("GEMINI_API_KEY"); // fail once, up front, when the key is missing
  const one = async (id: string): Promise<ExplanationAudioResult> => {
    let word: string | undefined;
    try {
      const note = await liveNote(d, id);
      word = note.wordForm;
      const text = plainText(note.explanation).trim();
      if (!text) return { note_id: id, word, status: "skipped", reason: "the note has no explanation" };
      if (note.explanationAudioKey && !o.force) return { note_id: id, word, status: "skipped", reason: "it already has explanation audio (pass force to replace it)" };
      const clip = await explanationClip(text, o.fetcher);
      const key = `media/${ulid()}.mp3`;
      await env().MEDIA.put(key, clip.mp3, { httpMetadata: { contentType: "audio/mpeg" } });
      const tags = (JSON.parse(note.tagsJson || "[]") as string[]).filter((t) => !t.startsWith("tts::"));
      await updateNote(d, id, note.version, { explanation_audio_key: key, ai_instructions: note.aiInstructions, tags: [...tags, TTS_TAG] });
      const r2 = (n: number) => Math.round(n * 100) / 100;
      return { note_id: id, word, status: "made", key, morae: clip.morae, morae_from: clip.moraeFrom, raw_secs: r2(clip.rawSecs), tempo: r2(clip.tempo), secs: r2(clip.secs), morae_per_sec: r2(clip.rate), reads: clip.reads };
    } catch (e) {
      return { note_id: id, word, status: "failed", reason: e instanceof Error ? e.message : String(e) };
    }
  };
  // Three at a time, as the skill's TTS pool.
  const out: ExplanationAudioResult[] = new Array(noteIds.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(3, noteIds.length) }, async () => {
      while (next < noteIds.length) {
        const i = next++;
        out[i] = await one(noteIds[i]);
      }
    }),
  );
  return out;
}
