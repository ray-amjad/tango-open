// Pitch accent as data: a reading split into morae plus downstep positions
// (0 = heiban, n = drop after the n-th mora). The pattern name and the
// high/low contour are derived, never stored.

// openjtalk is a rule-based prediction (95.7% agreement with dictionary data); the rest are dictionary entries.
export type PitchSource = "anki" | "kanjium" | "nhk" | "wadoku" | "unidic" | "openjtalk" | "manual";
export type PitchData = { reading: string; morae: string[]; accents: number[]; source: PitchSource };
export type PitchPattern = "heiban" | "atamadaka" | "nakadaka" | "odaka";

const SMALL = "ゃゅょぁぃぅぇぉゎャュョァィゥェォヮ";

/** Small kana attach to the previous mora (きょ is one mora); ー and っ/ん are their own. */
export function toMorae(reading: string): string[] {
  const out: string[] = [];
  for (const ch of reading) {
    if (SMALL.includes(ch) && out.length) out[out.length - 1] += ch;
    else out.push(ch);
  }
  return out;
}

export function patternOf(accent: number, moraCount: number): PitchPattern {
  if (accent === 0) return "heiban";
  if (accent === 1) return "atamadaka";
  if (accent === moraCount) return "odaka";
  return "nakadaka";
}

/** High (true) / low (false) per mora, plus the pitch of the following particle. */
export function contour(accent: number, moraCount: number): { morae: boolean[]; particle: boolean } {
  const morae = Array.from({ length: moraCount }, (_, i) => {
    if (accent === 1) return i === 0;
    if (i === 0) return false;
    return accent === 0 || i < accent;
  });
  return { morae, particle: accent === 0 };
}

export function makePitch(reading: string, accents: number[], source: PitchSource): PitchData {
  const morae = toMorae(reading);
  const valid = [...new Set(accents)].filter((a) => Number.isInteger(a) && a >= 0 && a <= morae.length);
  if (!valid.length) throw new Error(`No valid downstep for ${reading}: ${accents.join(",")}`);
  return { reading, morae, accents: valid, source };
}

const toHiragana = (s: string) => s.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
export const normalizeReading = (s: string) => toHiragana(s.replace(/<[^>]*>/g, "").trim());
/** Strips HTML and Yomitan's " (2)" homograph suffixes. */
export const normalizeWord = (s: string) => s.replace(/<[^>]*>/g, "").replace(/\s*[（(]\d+[)）]\s*$/, "").trim();
