// Cutting a stretch out of an .aac file (ADTS: AAC frames, each behind its own header), as the kept Watch sounds are
// (mp4Sound.ts). Frames are copied, not decoded. The rate varies, so time is counted frame by frame from the start.

const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

export type AdtsCut = { bytes: Uint8Array<ArrayBuffer>; rate: number; channels: number };

/** The frames of `body` that overlap [fromMs, toMs), or null when there are none. Stops reading at `toMs`. */
export async function cutAdts(body: ReadableStream<Uint8Array>, fromMs: number, toMs: number): Promise<AdtsCut | null> {
  const reader = body.getReader();
  const kept: Uint8Array[] = [];
  let size = 0;
  let rate = 0;
  let channels = 0;
  let samples = 0;
  let rest: Uint8Array = new Uint8Array(0);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      let b: Uint8Array = value;
      if (rest.length) {
        b = new Uint8Array(rest.length + value.length);
        b.set(rest);
        b.set(value, rest.length);
      }
      let i = 0;
      let start = -1;
      let over = false;
      while (i + 7 <= b.length) {
        if (b[i] !== 0xff || (b[i + 1] & 0xf6) !== 0xf0) throw new Error("aac: not a frame");
        const length = ((b[i + 3] & 3) << 11) | (b[i + 4] << 3) | (b[i + 5] >> 5);
        if (length < 7) throw new Error("aac: bad frame length");
        if (i + length > b.length) break;
        if (!rate) {
          rate = RATES[(b[i + 2] >> 2) & 15] ?? 0;
          channels = ((b[i + 2] & 1) << 2) | (b[i + 3] >> 6);
          if (!rate) throw new Error("aac: unknown rate");
        }
        const at = (samples / rate) * 1000;
        if (at >= toMs) {
          over = true;
          break;
        }
        samples += 1024;
        if (start < 0 && (samples / rate) * 1000 > fromMs) start = i;
        i += length;
      }
      if (start >= 0 && i > start) {
        kept.push(b.slice(start, i));
        size += i - start;
      }
      if (over) break;
      rest = b.slice(i);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (!size) return null;
  const bytes = new Uint8Array(size);
  let o = 0;
  for (const k of kept) {
    bytes.set(k, o);
    o += k.length;
  }
  return { bytes, rate, channels };
}
