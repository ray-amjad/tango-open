// Cutting one sentence out of a chapter mp3 inside the Worker, for a card's sentence audio. MP3 audio is a run of
// self-contained frames (MPEG-1/2/2.5 Layer III: 1152 or 576 samples each), so a clip is just the frames whose time
// overlaps the sentence, copied as they are: no decoding, no re-encoding, no ffmpeg. Only a window of the chapter
// around the sentence is read from R2 (chapters run to 100 MB; a Worker has 128 MB).
//
// Where a window starts in time comes from its byte offset at the chapter's average byte rate (size / duration), exact
// for constant-bitrate files (the audiobook mp3s are CBR) and close for VBR; from there frame durations are summed.

const BITRATES = {
  v1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  v2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const SAMPLE_RATES: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

export type Frame = { length: number; durationMs: number };

/** The Layer III frame header at `i`, or null when the bytes there are not one. */
export function frameAt(b: Uint8Array, i: number): Frame | null {
  if (i + 4 > b.length || b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) return null;
  const version = (b[i + 1] >> 3) & 3; // 3 MPEG-1, 2 MPEG-2, 0 MPEG-2.5, 1 reserved
  const layer = (b[i + 1] >> 1) & 3; // 1 = Layer III
  if (version === 1 || layer !== 1) return null;
  const bitrateIndex = b[i + 2] >> 4;
  const rateIndex = (b[i + 2] >> 2) & 3;
  if (bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) return null;
  const padding = (b[i + 2] >> 1) & 1;
  const kbps = (version === 3 ? BITRATES.v1 : BITRATES.v2)[bitrateIndex];
  const rate = SAMPLE_RATES[version][rateIndex];
  const samples = version === 3 ? 1152 : 576;
  const length = Math.floor(((samples / 8) * kbps * 1000) / rate) + padding;
  return { length, durationMs: (samples / rate) * 1000 };
}

/** How the mp3 starting at `b` is encoded, for making more of the same (the sound after a passive part). */
export function mp3Format(b: Uint8Array): { rate: number; channels: 1 | 2; kbps: number } | null {
  const i = syncAt(b);
  if (i < 0) return null;
  const version = (b[i + 1] >> 3) & 3;
  return {
    rate: SAMPLE_RATES[version][(b[i + 2] >> 2) & 3],
    channels: b[i + 3] >> 6 === 3 ? 1 : 2,
    kbps: (version === 3 ? BITRATES.v1 : BITRATES.v2)[b[i + 2] >> 4],
  };
}

/** First offset at or after `from` where three frames follow each other (so a stray 0xFF in audio data isn't taken for one). */
export function syncAt(b: Uint8Array, from = 0): number {
  for (let i = from; i + 4 <= b.length; i++) {
    const f = frameAt(b, i);
    if (!f) continue;
    let j = i + f.length;
    let ok = true;
    for (let k = 0; k < 2 && j < b.length; k++) {
      const g = frameAt(b, j);
      if (!g) {
        ok = false;
        break;
      }
      j += g.length;
    }
    if (ok) return i;
  }
  return -1;
}

/** Size of a leading ID3v2 tag (0 if none). */
export function id3Size(b: Uint8Array): number {
  if (b.length < 10 || b[0] !== 0x49 || b[1] !== 0x44 || b[2] !== 0x33) return 0;
  const size = ((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f);
  return 10 + size + (b[5] & 0x10 ? 10 : 0);
}

/** A Xing/Info (VBR summary) frame: its totals describe the whole chapter, so it must not lead a clip. */
function isInfoFrame(b: Uint8Array, i: number, length: number) {
  const s = new TextDecoder("latin1").decode(b.subarray(i, Math.min(i + Math.min(length, 64), b.length)));
  return s.includes("Xing") || s.includes("Info");
}

/** Frames of `bytes` (whose first byte sits at `t0Ms`) overlapping [fromMs, toMs), concatenated. Empty when none. */
export function cutFrames(bytes: Uint8Array, t0Ms: number, fromMs: number, toMs: number): Uint8Array {
  let i = syncAt(bytes);
  if (i < 0) return new Uint8Array(0);
  let t = t0Ms;
  let start = -1;
  let end = -1;
  while (i + 4 <= bytes.length) {
    const f = frameAt(bytes, i);
    if (!f) {
      const next = syncAt(bytes, i + 1);
      if (next < 0) break;
      i = next;
      continue;
    }
    if (i + f.length > bytes.length) break;
    if (t + f.durationMs > fromMs && t < toMs && !isInfoFrame(bytes, i, f.length)) {
      if (start < 0) start = i;
      end = i + f.length;
    }
    if (t >= toMs) break;
    t += f.durationMs;
    i += f.length;
  }
  return start < 0 ? new Uint8Array(0) : bytes.slice(start, end);
}

export const CLIP_PADDING_MS = 250;
export const MAX_CLIP_MS = 60_000;
const WINDOW_SLACK_MS = 1500;

/** The sentence [startMs, endMs] ± padding out of an mp3 in `bucket`, or null when the object is missing or no frames
 *  were found. `durationMs` is the chapter's length (tracks.duration_ms), for the byte rate. */
export async function clipMp3(bucket: R2Bucket, key: string, startMs: number, endMs: number, durationMs: number, paddingMs = CLIP_PADDING_MS, maxMs = MAX_CLIP_MS): Promise<Uint8Array | null> {
  const from = Math.max(0, startMs - paddingMs);
  const to = Math.min(Math.max(endMs + paddingMs, from + 1), from + maxMs);
  const head = await bucket.get(key, { range: { offset: 0, length: 16 * 1024 } });
  if (!head) return null;
  const first = new Uint8Array(await head.arrayBuffer());
  const size = head.size;
  const audioStart = id3Size(first);
  let byteRate: number; // bytes per ms
  if (durationMs > 0) byteRate = (size - audioStart) / durationMs;
  else {
    const probe = first.length > audioStart ? first : new Uint8Array(await (await bucket.get(key, { range: { offset: audioStart, length: 4096 } }))!.arrayBuffer());
    const at = syncAt(probe, first.length > audioStart ? audioStart : 0);
    const f = at >= 0 ? frameAt(probe, at) : null;
    if (!f) return null;
    byteRate = f.length / f.durationMs;
  }
  const winStart = Math.max(audioStart, audioStart + Math.floor((from - WINDOW_SLACK_MS) * byteRate));
  const winEnd = Math.min(size, audioStart + Math.ceil((to + WINDOW_SLACK_MS) * byteRate));
  if (winEnd <= winStart) return null;
  const obj = await bucket.get(key, { range: { offset: winStart, length: winEnd - winStart } });
  if (!obj) return null;
  const bytes = new Uint8Array(await obj.arrayBuffer());
  const sync = syncAt(bytes);
  if (sync < 0) return null;
  const clip = cutFrames(bytes.subarray(sync), (winStart + sync - audioStart) / byteRate, from, to);
  return clip.length ? clip : null;
}
