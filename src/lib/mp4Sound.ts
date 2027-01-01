// The sound of an mp4 as an .aac file (ADTS), without decoding: the AAC frames are found through the mp4's own index
// (moov) and copied, each behind a 7-byte header. Read and handed out a piece at a time, so neither file is ever whole in memory.
// Made for the 見る mp4s, which pipeline/watch/fetch.sh always writes as H.264 + AAC with the index at the front.

/** Reads `length` bytes at `offset` (fewer only at the end of the file). */
export type ReadAt = (offset: number, length: number) => Promise<Uint8Array>;

/** The index of a 45-minute video (the longest Tango takes, MAX_VIDEO_S) is a few MB. */
const MAX_INDEX_BYTES = 32 * 1024 * 1024;
/** 45 minutes at 48 kHz is 127,000 frames; more than this is a broken index. */
const MAX_FRAMES = 1_000_000;
/** Every piece but the last has this length, as an R2 multipart upload needs. */
export const PIECE_BYTES = 8 * 1024 * 1024;
const WINDOW_BYTES = 8 * 1024 * 1024;
const ADTS_HEADER = 7;
/** A frame's length, header included, is 13 bits. */
const MAX_FRAME = 0x1fff - ADTS_HEADER;

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const nameAt = (b: Uint8Array, i: number) => String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);

type Box = { type: string; body: Uint8Array };
/** The boxes inside `b`, in order. */
function boxes(b: Uint8Array): Box[] {
  const v = view(b);
  const out: Box[] = [];
  for (let i = 0; i + 8 <= b.length; ) {
    let size = v.getUint32(i);
    let head = 8;
    if (size === 1 && i + 16 <= b.length) {
      size = Number(v.getBigUint64(i + 8));
      head = 16;
    } else if (size === 0) size = b.length - i;
    if (size < head || i + size > b.length) break;
    out.push({ type: nameAt(b, i + 4), body: b.subarray(i + head, i + size) });
    i += size;
  }
  return out;
}
function child(b: Uint8Array, ...path: string[]): Uint8Array | null {
  let at: Uint8Array | null = b;
  for (const type of path) at = (at && boxes(at).find((x) => x.type === type)?.body) ?? null;
  return at;
}
function need(b: Uint8Array, ...path: string[]): Uint8Array {
  const found = child(b, ...path);
  if (!found) throw new Error(`mp4: no ${path.join("/")}`);
  return found;
}

async function readIndex(read: ReadAt, fileSize: number): Promise<Uint8Array> {
  for (let at = 0; at + 8 <= fileSize; ) {
    const h = await read(at, 16);
    if (h.length < 8) break;
    let size = view(h).getUint32(0);
    let head = 8;
    if (size === 1 && h.length >= 16) {
      size = Number(view(h).getBigUint64(8));
      head = 16;
    } else if (size === 0) size = fileSize - at;
    if (size < head) break;
    if (nameAt(h, 4) === "moov") {
      if (size > MAX_INDEX_BYTES) throw new Error(`mp4: index of ${size} bytes`);
      const moov = await read(at + head, size - head);
      if (moov.length !== size - head) throw new Error("mp4: index cut off");
      return moov;
    }
    at += size;
  }
  throw new Error("mp4: no index (moov)");
}

/** The codec settings in the sample description: sampling-frequency index and channel configuration. */
function aacConfig(stsd: Uint8Array): { freq: number; channels: number } {
  const entry = boxes(stsd.subarray(8))[0];
  if (entry?.type !== "mp4a") throw new Error(`mp4: sound is ${entry?.type ?? "missing"}, not AAC`);
  if (view(entry.body).getUint16(8) !== 0) throw new Error("mp4: QuickTime sound description");
  const esds = need(entry.body.subarray(28), "esds");
  // Descriptors: tag, length (7 bits a byte), body. 3 (stream) holds 4 (decoder), which holds 5 (the AAC settings).
  let i = 4;
  const open = (tag: number) => {
    if (esds[i++] !== tag) throw new Error("mp4: unexpected esds");
    let n = 0;
    for (let k = 0; k < 4; k++) {
      const c = esds[i++];
      n = (n << 7) | (c & 0x7f);
      if (!(c & 0x80)) break;
    }
    return n;
  };
  open(3);
  const flags = esds[i + 2];
  i += 3;
  if (flags & 0x80) i += 2;
  if (flags & 0x40) i += 1 + esds[i];
  if (flags & 0x20) i += 2;
  open(4);
  i += 13;
  if (open(5) < 2) throw new Error("mp4: short AAC settings");
  const type = esds[i] >> 3;
  const freq = ((esds[i] & 7) << 1) | (esds[i + 1] >> 7);
  const channels = (esds[i + 1] >> 3) & 15;
  // 2 = AAC-LC; 5 and 29 are AAC-LC plus extra data a player finds by itself.
  if (![2, 5, 29].includes(type) || freq > 12 || channels < 1 || channels > 7) throw new Error(`mp4: AAC type ${type}, rate ${freq}, channels ${channels}`);
  return { freq, channels };
}

/** Offset in the file and size of every AAC frame, in playing order. */
function frames(stbl: Uint8Array): { offsets: Float64Array; sizes: Uint32Array } {
  const stsz = view(need(stbl, "stsz"));
  const same = stsz.getUint32(4);
  const n = stsz.getUint32(8);
  if (n > MAX_FRAMES) throw new Error(`mp4: ${n} sound frames`);
  const sizes = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    sizes[i] = same || stsz.getUint32(12 + i * 4);
    if (sizes[i] > MAX_FRAME) throw new Error(`mp4: sound frame ${i} of ${sizes[i]} bytes`);
  }

  const co64 = child(stbl, "co64");
  const co = view(co64 ?? need(stbl, "stco"));
  const chunks = co.getUint32(4);
  const chunkAt = (c: number) => (co64 ? Number(co.getBigUint64(8 + c * 8)) : co.getUint32(8 + c * 4));

  const stsc = view(need(stbl, "stsc"));
  const runs = stsc.getUint32(4);
  const offsets = new Float64Array(n);
  let s = 0;
  for (let r = 0; r < runs; r++) {
    const first = stsc.getUint32(8 + r * 12) - 1;
    const per = stsc.getUint32(12 + r * 12);
    const end = r + 1 < runs ? stsc.getUint32(8 + (r + 1) * 12) - 1 : chunks;
    for (let c = first; c < end && s < n; c++) {
      let at = chunkAt(c);
      for (let k = 0; k < per && s < n; k++) {
        offsets[s] = at;
        at += sizes[s++];
      }
    }
  }
  if (s !== n || !n) throw new Error(`mp4: ${s} of ${n} sound frames found`);
  return { offsets, sizes };
}

/** The mp4's (first) sound track as an .aac file, in pieces of PIECE_BYTES (the last one shorter). Throws when there is
 *  none or it is not AAC. */
export async function* mp4Sound(read: ReadAt, fileSize: number): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  const moov = await readIndex(read, fileSize);
  const mdia = boxes(moov)
    .filter((b) => b.type === "trak")
    .map((b) => child(b.body, "mdia"))
    .find((m) => m && nameAt(child(m, "hdlr") ?? new Uint8Array(12), 8) === "soun");
  if (!mdia) throw new Error("mp4: no sound");
  const stbl = need(mdia, "minf", "stbl");
  const { freq, channels } = aacConfig(need(stbl, "stsd"));
  const { offsets, sizes } = frames(stbl);

  // Room for the frame that crosses the end of a piece; what is over starts the next one.
  const out = new Uint8Array(PIECE_BYTES + MAX_FRAME + ADTS_HEADER);
  let to = 0;
  let from = 0;
  let win: Uint8Array = new Uint8Array(0);
  for (let i = 0; i < sizes.length; i++) {
    const at = offsets[i];
    const size = sizes[i];
    if (at < from || at + size > from + win.length) {
      from = at;
      win = await read(at, Math.max(size, WINDOW_BYTES));
      if (win.length < size) throw new Error(`mp4: file ends inside sound frame ${i}`);
    }
    const len = size + ADTS_HEADER;
    // ADTS: sync word, MPEG-4 without a checksum; AAC-LC, rate, channels; frame length; "variable" buffer; one frame.
    out[to] = 0xff;
    out[to + 1] = 0xf1;
    out[to + 2] = (1 << 6) | (freq << 2) | (channels >> 2);
    out[to + 3] = ((channels & 3) << 6) | (len >> 11);
    out[to + 4] = (len >> 3) & 0xff;
    out[to + 5] = ((len & 7) << 5) | 0x1f;
    out[to + 6] = 0xfc;
    out.set(win.subarray(at - from, at - from + size), to + ADTS_HEADER);
    to += len;
    if (to >= PIECE_BYTES) {
      yield out.slice(0, PIECE_BYTES);
      out.copyWithin(0, PIECE_BYTES, to);
      to -= PIECE_BYTES;
    }
  }
  if (to) yield out.slice(0, to);
}
