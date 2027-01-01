// Watch transcript lines: the pure logic behind English under each line, furigana, romaji, line search and the
// reader settings, kept apart from the player so it is unit-tested (tests/unit/web-lines.test.ts).
import type { LineCue, LineToken } from "@/lib/contract";
import { rubyParts, toHiragana } from "@/lib/ruby";

export { rubyParts, toHiragana };

/** Only the first surface or dictionary-form match carries a line's heart. */
export function mineMarkIndex(tokens: LineToken[] | null, word: string | null): number {
  return tokens && word ? tokens.findIndex((t) => t.surface === word || t.base === word) : -1;
}

// ---------- settings (localStorage) ----------

export type Furigana = "all" | "new" | "off";
export type TapMode = "both" | "peek";
export type LineSettings = {
  /** English under every line; off: a tap on a line peeks its English. */
  english: boolean;
  /** With English off, a tap on a line peeks it and jumps there ("both"), or only peeks ("peek"). */
  tap: TapMode;
  /** English only: check you understood. */
  hideJapanese: boolean;
  furigana: Furigana;
  romaji: boolean;
  /** Pause the video at the end of each line. */
  pauseAfterLine: boolean;
};
export const DEFAULT_LINE_SETTINGS: LineSettings = { english: true, tap: "both", hideJapanese: false, furigana: "all", romaji: false, pauseAfterLine: false };
const KEY = "tango.watch.lines";

/** The saved settings, each field checked (an old or hand-edited value falls back to the default). */
export function loadLineSettings(raw: string | null = readKey()): LineSettings {
  let v: Partial<Record<keyof LineSettings, unknown>> = {};
  try {
    v = raw ? (JSON.parse(raw) as typeof v) : {};
  } catch {
    v = {};
  }
  const d = DEFAULT_LINE_SETTINGS;
  const bool = (x: unknown, def: boolean) => (typeof x === "boolean" ? x : def);
  return {
    english: bool(v.english, d.english),
    tap: v.tap === "peek" || v.tap === "both" ? v.tap : d.tap,
    hideJapanese: bool(v.hideJapanese, d.hideJapanese),
    furigana: v.furigana === "all" || v.furigana === "new" || v.furigana === "off" ? v.furigana : d.furigana,
    romaji: bool(v.romaji, d.romaji),
    pauseAfterLine: bool(v.pauseAfterLine, d.pauseAfterLine),
  };
}
function readKey(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}
export function saveLineSettings(s: LineSettings) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* private mode: lasts this visit */
  }
}
export const FURIGANA_ORDER: Furigana[] = ["all", "new", "off"];
export const nextFurigana = (f: Furigana): Furigana => FURIGANA_ORDER[(FURIGANA_ORDER.indexOf(f) + 1) % FURIGANA_ORDER.length];

// ---------- kana ----------

const KANJI = /[一-鿿々〆ヶ]/;
const JAPANESE = /[぀-ヿ一-鿿々〆ー]/;
export const hasKanji = (s: string) => KANJI.test(s);
/** A word worth a card: has Japanese letters (not punctuation, digits or latin only). */
export const isWord = (s: string) => JAPANESE.test(s);

const ROMA: Record<string, string> = {
  あ: "a", い: "i", う: "u", え: "e", お: "o", か: "ka", き: "ki", く: "ku", け: "ke", こ: "ko", さ: "sa", し: "shi", す: "su", せ: "se", そ: "so",
  た: "ta", ち: "chi", つ: "tsu", て: "te", と: "to", な: "na", に: "ni", ぬ: "nu", ね: "ne", の: "no", は: "ha", ひ: "hi", ふ: "fu", へ: "he", ほ: "ho",
  ま: "ma", み: "mi", む: "mu", め: "me", も: "mo", や: "ya", ゆ: "yu", よ: "yo", ら: "ra", り: "ri", る: "ru", れ: "re", ろ: "ro", わ: "wa", を: "o", ん: "n",
  が: "ga", ぎ: "gi", ぐ: "gu", げ: "ge", ご: "go", ざ: "za", じ: "ji", ず: "zu", ぜ: "ze", ぞ: "zo", だ: "da", ぢ: "ji", づ: "zu", で: "de", ど: "do",
  ば: "ba", び: "bi", ぶ: "bu", べ: "be", ぼ: "bo", ぱ: "pa", ぴ: "pi", ぷ: "pu", ぺ: "pe", ぽ: "po", ゔ: "vu",
  ぁ: "a", ぃ: "i", ぅ: "u", ぇ: "e", ぉ: "o", ゃ: "ya", ゅ: "yu", ょ: "yo", ゎ: "wa",
};
const DIGRAPH: Record<string, string> = { し: "sh", ち: "ch", じ: "j", ぢ: "j" };

/** Hepburn romaji of kana (katakana too): きょう → kyou, ちょっと → chotto, ラーメン → raamen, しんぶん → shinbun. Anything
 *  that is not kana is kept as is. */
export function romaji(kana: string): string {
  const s = toHiragana(kana);
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const next = s[i + 1];
    if (c === "っ") {
      const r = next ? romaji(s.slice(i + 1, i + 3).match(/^.[ゃゅょ]?/)![0]) : "";
      out += r ? (r.startsWith("ch") ? "t" : r[0]) : "";
      continue;
    }
    if (c === "ー") {
      out += out.slice(-1).match(/[aeiou]/) ? out.slice(-1) : "-";
      continue;
    }
    if (next && /[ゃゅょ]/.test(next) && ROMA[c] && c !== "ゃ" && c !== "ゅ" && c !== "ょ") {
      const vowel = ROMA[next].slice(1);
      out += DIGRAPH[c] ? DIGRAPH[c] + vowel : ROMA[c].slice(0, -1) + ROMA[next];
      i++;
      continue;
    }
    out += ROMA[c] ?? c;
  }
  return out;
}

/** Romaji of a word: from its reading, else its surface when that is kana. */
export const tokenRomaji = (t: LineToken) => (t.reading ? romaji(t.reading) : /^[぀-ヿー]+$/.test(t.surface) ? romaji(t.surface) : "");

// ---------- search ----------

const fold = (s: string) => toHiragana(s.normalize("NFKC").toLowerCase()).replace(/\s+/g, " ").trim();

/** Lines whose Japanese (or its readings) or English contain the query, in order. Kana-insensitive (カ = か), width- and
 *  case-insensitive. */
export function searchCues(cues: LineCue[], query: string, max = 100): { cue: LineCue; inEnglish: boolean }[] {
  const q = fold(query);
  if (!q) return [];
  const out: { cue: LineCue; inEnglish: boolean }[] = [];
  for (const c of cues) {
    const ja = fold(c.text);
    const readings = c.tokens ? fold(c.tokens.map((t) => t.reading ?? t.surface).join("")) : "";
    const inJa = ja.includes(q) || (!!readings && readings.includes(q));
    const inEn = !!c.en && fold(c.en).includes(q);
    if (inJa || inEn) out.push({ cue: c, inEnglish: !inJa && inEn });
    if (out.length >= max) break;
  }
  return out;
}

/** `text` split around each case-insensitive match of `query` (for <mark>): [part, matched][]. */
export function highlight(text: string, query: string): [string, boolean][] {
  const q = query.trim();
  if (!q) return [[text, false]];
  const lower = toHiragana(text.normalize("NFKC").toLowerCase());
  const needle = toHiragana(q.normalize("NFKC").toLowerCase());
  // NFKC can change lengths; only highlight when it didn't.
  if (lower.length !== text.length) return [[text, false]];
  const out: [string, boolean][] = [];
  let i = 0;
  for (let at = lower.indexOf(needle); at >= 0 && needle; at = lower.indexOf(needle, i)) {
    if (at > i) out.push([text.slice(i, at), false]);
    out.push([text.slice(at, at + needle.length), true]);
    i = at + needle.length;
  }
  if (i < text.length) out.push([text.slice(i), false]);
  return out.length ? out : [[text, false]];
}

// ---------- playback ----------

/** Pause after each line: true when normal playback (not a seek) moved from `prevT` to `t` across the end of any line,
 *  i.e. some cue's end is in (prevT, t]. Checking every cue, not the one at prevT, keeps back-to-back lines (one ending
 *  as the next starts) from being missed. */
export function crossedLineEnd(cues: { end: number }[], prevT: number, t: number): boolean {
  if (t <= prevT || t - prevT > 1) return false;
  return cues.some((c) => prevT < c.end && t >= c.end);
}
