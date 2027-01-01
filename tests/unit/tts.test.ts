import { describe, expect, it } from "vitest";
import { countKanaMorae, decodeGeminiAudio, encodeMp3, estimateMorae, parseWav, timeStretch } from "@/server/tts";

const RATE = 24000;
const sine = (hz: number, secs: number) => {
  const s = new Int16Array(Math.round(RATE * secs));
  for (let i = 0; i < s.length; i++) s[i] = Math.round(8000 * Math.sin((2 * Math.PI * hz * i) / RATE));
  return s;
};
/** Rising zero crossings per second: the tone's pitch. */
const pitchOf = (s: Int16Array) => {
  let n = 0;
  for (let i = 1; i < s.length; i++) if (s[i - 1] < 0 && s[i] >= 0) n++;
  return n / (s.length / RATE);
};
const wav = (s: Int16Array, rate = RATE) => {
  const b = new Uint8Array(44 + s.length * 2);
  const v = new DataView(b.buffer);
  const put = (o: number, t: string) => [...t].forEach((c, i) => (b[o + i] = c.charCodeAt(0)));
  put(0, "RIFF");
  v.setUint32(4, 36 + s.length * 2, true);
  put(8, "WAVE");
  put(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  put(36, "data");
  v.setUint32(40, s.length * 2, true);
  s.forEach((x, i) => v.setInt16(44 + i * 2, x, true));
  return b;
};

describe("explanation TTS", () => {
  it("counts morae from a kana reading as _speed.py does (small kana join, ー counts)", () => {
    expect(countKanaMorae("ハンハン")).toBe(4);
    expect(countKanaMorae("キョウ")).toBe(2);
    expect(countKanaMorae("コーヒー、ください。")).toBe(8);
    expect(countKanaMorae("ガッコウ")).toBe(4);
  });

  it("estimates morae from text when there is no reading", () => {
    expect(estimateMorae("はんぶん")).toBe(4);
    expect(estimateMorae("半分")).toBe(3);
  });

  it("reads Gemini's WAV and its older raw PCM", () => {
    const s = sine(220, 0.1);
    const a = parseWav(wav(s, 24000));
    expect(a.rate).toBe(24000);
    expect([...a.samples]).toEqual([...s]);
    const raw = new Uint8Array(s.buffer.slice(0));
    const b = decodeGeminiAudio(raw, "audio/L16;codec=pcm;rate=16000");
    expect(b.rate).toBe(16000);
    expect([...b.samples]).toEqual([...s]);
    expect(decodeGeminiAudio(wav(s)).samples.length).toBe(s.length);
  });

  it("time-stretches to 1/tempo of the length and keeps the pitch", () => {
    const s = sine(220, 3);
    for (const tempo of [1.3, 0.8]) {
      const out = timeStretch(s, RATE, tempo);
      expect(out.length).toBe(Math.round(s.length / tempo));
      expect(Math.abs(pitchOf(out.subarray(RATE * 0.1, out.length - RATE * 0.1)) - 220)).toBeLessThan(5);
    }
    expect(timeStretch(s, RATE, 1)).toBe(s);
  });

  it("encodes an MP3 (MPEG-2 layer III frames at 24 kHz)", () => {
    const mp3 = encodeMp3({ samples: sine(220, 1), rate: RATE });
    expect(mp3.length).toBeGreaterThan(4000);
    expect(mp3[0]).toBe(0xff);
    expect(mp3[1] & 0xe0).toBe(0xe0);
  });
});

describe("explanation TTS tag", () => {
  it("is the sentence-mining skill's model tag", async () => {
    const { TTS_TAG } = await import("@/server/tts");
    expect(TTS_TAG).toBe("tts::gemini-3-8-flash-tts");
  });
});
