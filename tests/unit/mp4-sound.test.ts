import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { mp4Sound, PIECE_BYTES, type ReadAt } from "@/lib/mp4Sound";

// clip.mp4: 3 s of H.264 + AAC with the index at the front, as pipeline/watch/fetch.sh writes them.
// clip.aac: ffmpeg's own copy of its sound (`ffmpeg -i clip.mp4 -vn -c:a copy clip.aac`).
const file = (n: string) => new Uint8Array(readFileSync(path.resolve(__dirname, "../fixtures/sound", n)));
const reader = (b: Uint8Array): ReadAt => async (o, n) => b.slice(o, o + n);
async function sound(read: ReadAt, size: number) {
  const pieces: Uint8Array[] = [];
  for await (const p of mp4Sound(read, size)) pieces.push(p);
  return pieces;
}

const u32 = (...ns: number[]) => {
  const b = Buffer.alloc(ns.length * 4);
  ns.forEach((n, i) => b.writeUInt32BE(n, i * 4));
  return b;
};
const box = (type: string, ...body: Uint8Array[]) => {
  const b = Buffer.concat(body);
  return Buffer.concat([u32(b.length + 8), Buffer.from(type), b]);
};
/** An mp4 of nothing but `n` sound frames of `size` bytes in one chunk; `said` is the count its index claims. */
function longMp4(n: number, size: number, said = n) {
  const esds = box("esds", u32(0), Buffer.from([3, 25, 0, 1, 0, 4, 17, 0x40, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5, 2, 0x12, 0x10]));
  const stsd = box("stsd", u32(0, 1), box("mp4a", Buffer.alloc(28), esds));
  const index = (at: number) =>
    box("moov", box("trak", box("mdia", box("hdlr", u32(0, 0), Buffer.from("soun")), box("minf", box("stbl", stsd, box("stsz", u32(0, size, said)), box("stco", u32(0, 1, at)), box("stsc", u32(0, 1, 1, said, 1)))))));
  const data = Buffer.alloc(n * size);
  for (let i = 0; i < n; i++) data.fill(i % 251, i * size, (i + 1) * size);
  return new Uint8Array(Buffer.concat([index(index(0).length + 8), box("mdat", data)]));
}

describe("mp4Sound", () => {
  it("copies the sound byte for byte as ffmpeg does", async () => {
    const mp4 = file("clip.mp4");
    expect(Buffer.concat(await sound(reader(mp4), mp4.length)).equals(Buffer.from(file("clip.aac")))).toBe(true);
  });

  it("hands long sound out in equal pieces that join up to every frame", async () => {
    const mp4 = longMp4(9000, 2000); // 18 MB
    const pieces = await sound(reader(mp4), mp4.length);
    expect(pieces.map((p) => p.length)).toEqual([PIECE_BYTES, PIECE_BYTES, 9000 * 2007 - 2 * PIECE_BYTES]);
    const all = Buffer.concat(pieces);
    let wrong = 0;
    for (let i = 0; i < 9000; i++) {
      const at = i * 2007;
      if (all[at] !== 0xff || all[at + 1] !== 0xf1 || all[at + 7] !== i % 251 || all[at + 2006] !== i % 251) wrong++;
    }
    expect(wrong).toBe(0);
  });

  it("refuses a broken index before making room for it", async () => {
    const many = longMp4(1, 100, 50_000_000);
    await expect(sound(reader(many), many.length)).rejects.toThrow("50000000 sound frames");
    const big = longMp4(1, 9000);
    await expect(sound(reader(big), big.length)).rejects.toThrow("sound frame 0 of 9000 bytes");
  });

  it("refuses a file that is cut off, has no index, or is no mp4", async () => {
    const mp4 = file("clip.mp4");
    const cut = mp4.slice(0, mp4.length - 2000);
    await expect(sound(reader(cut), cut.length)).rejects.toThrow("file ends inside sound frame");
    const head = mp4.slice(0, 200);
    await expect(sound(reader(head), head.length)).rejects.toThrow("index cut off");
    const junk = new Uint8Array(500).fill(7);
    await expect(sound(reader(junk), junk.length)).rejects.toThrow("no index");
  });
});
