import { and, eq, isNull, notInArray } from "drizzle-orm";
import { ulid } from "ulid";
import { listenCards, notes } from "@/db/schema";
import { BOOKS_DECK_NAME, playerUrl, type Highlight, type MakeCardResult } from "@/lib/listen";
import { env, type Db } from "../env";
import { HttpError } from "../errors";
import { ensureDeck, findDuplicate, prepareNote } from "../notes";
import { newQueueEdge } from "../sql";
import { getTrack } from "./books";
import { abDb, abMedia } from "./env";
import { getHighlight } from "./highlights";
import { clipMp3 } from "./mp3";

// "＋ Make card": a highlight (a word the learner saved while listening) becomes a real Tango note, in one step and with no
// MCP copy. The card goes to the end of the "Books · 聴く" deck's new queue (the deck is made on first use, with the
// main deck's settings). The sentence audio is cut from the chapter mp3 in the Worker (mp3.ts) and stored as the
// note's own media/<ulid>.mp3 in Tango's bucket, so the card is like any other: it plays from /m/, the backups carry
// it, and it survives the book leaving the audiobook bucket. The link highlight → note is Tango's listen_cards; the
// highlights table is not written.

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** The sentence as HTML with the word at `offset` (or its first occurrence) in <b>. */
export function boldSentence(sentence: string, word: string, offset?: number): string {
  const at = offset !== undefined && sentence.startsWith(word, offset) ? offset : sentence.indexOf(word);
  if (at < 0) return esc(sentence);
  return `${esc(sentence.slice(0, at))}<b>${esc(word)}</b>${esc(sentence.slice(at + word.length))}`;
}

/** Where the highlighted word sits in its sentence: from the transcript's words when they spell the sentence out, so a
 *  word that occurs twice gets the right one bolded; else undefined (first occurrence). */
async function wordOffset(h: Highlight): Promise<number | undefined> {
  const { results } = await abDb()
    .prepare(
      `SELECT w.text, w.start_ms FROM words w JOIN sentences s ON s.id = w.sentence_id
      WHERE s.track_id = ? AND s.start_ms = ? ORDER BY w.word_index`,
    )
    .bind(h.trackId, h.sentenceStartMs)
    .all<{ text: string; start_ms: number }>();
  let pos = 0;
  for (const w of results) {
    const at = h.sentence.indexOf(w.text, pos);
    if (at < 0) return undefined;
    if (w.start_ms === h.wordStartMs && w.text === h.word) return at;
    pos = at + w.text.length;
  }
  return undefined;
}

/** The Books deck's id, creating the deck (end of the deck list, the first deck's config) when it doesn't exist. */
export async function booksDeck(d: Db): Promise<string> {
  return (await ensureDeck(d, BOOKS_DECK_NAME)).deck.id;
}

const KANA_TAIL = /^[\u3041-\u309f\u30fc]*$/;
const toHiragana = (s: string) => s.replace(/[\u30a1-\u30f6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));

/** The dictionary form's reading, from the reading of the word as it appears (what the explanation gives: 流れ込んで →
 *  ながれこんで). Only for plain inflection: the two forms share a stem and differ in kana endings, so the reading's
 *  ending is swapped (ながれこ|んで → ながれこ|む). An answer that already reads the dictionary form is kept. null when
 *  that can't be done reliably: no shared stem (した/する), 来る (its kanji's reading changes: 来た きた, 来る くる), or a
 *  reading that ends in neither form's ending. */
export function dictionaryReading(surface: string, reading: string, dictionary: string): string | null {
  // Nothing to derive: the reading as given (a katakana コンビニ stays katakana, so the duplicate check still finds it).
  if (surface === dictionary) return reading;
  const r = toHiragana(reading);
  let n = 0;
  while (n < surface.length && n < dictionary.length && surface[n] === dictionary[n]) n++;
  const fromTail = surface.slice(n);
  const toTail = dictionary.slice(n);
  if (!n || !KANA_TAIL.test(fromTail) || !KANA_TAIL.test(toTail) || dictionary.endsWith("来る")) return null;
  // A surface that is the dictionary form's stem (食べ of 食べる) has no ending to swap: its reading may already be the
  // dictionary form's (たべる), or the stem's (たべ) to complete.
  if (!fromTail) return r.endsWith(toTail) ? r : r + toTail;
  if (r.endsWith(fromTail) && r.length > fromTail.length) return r.slice(0, r.length - fromTail.length) + toTail;
  if (toTail && r.endsWith(toTail)) return r;
  return null;
}

/** The note's word and reading, always of one form: the dictionary form when its reading can be had, else the word as
 *  it appears in the sentence with its reading as given (never the dictionary form with the conjugated reading). */
export function noteWord(h: Pick<Highlight, "word" | "explanation">): { word_form: string; reading: string } {
  const e = h.explanation;
  const dict = e.dictionaryForm || h.word;
  const r = dictionaryReading(h.word, e.reading, dict);
  return r ? { word_form: dict, reading: r } : { word_form: h.word, reading: e.reading };
}

const tagSafe = (s: string) => s.trim().replace(/\s+/g, "_").slice(0, 80) || "book";

/** The note fields for a highlight (exported for the tests). */
export function noteFieldsFor(h: Highlight, offset?: number) {
  const e = h.explanation;
  const { word_form, reading } = noteWord(h);
  return {
    word_form,
    reading,
    sentence: boldSentence(h.sentence, h.word, offset),
    explanation: `<p>${esc(e.explanationJa)}</p>${h.word !== word_form ? `<p>文中: ${esc(h.word)}</p>` : ""}`,
    english: `<p><b>${esc(e.dictionaryForm || h.word)}</b>: ${esc(e.definitionEn)}</p><p>${esc(e.contextEn)}</p>`,
    picture_text: `🎧 ${h.bookTitle} · ${h.trackTitle}`,
    source_url: playerUrl(h.bookId, h.trackId, h.sentenceStartMs),
    tags: ["listen", `book::${tagSafe(h.bookSlug)}`],
  };
}

/** One highlight → one Tango card (idempotent: a second call reports the existing link). */
export async function makeCardFromHighlight(d: Db, highlightId: number): Promise<MakeCardResult> {
  const h = await getHighlight(d, highlightId);
  if (!h) throw new HttpError(404, `No highlight ${highlightId}`);
  const base = { highlightId, wordForm: noteWord(h).word_form };
  if (h.noteId) {
    const linked = await d.query.notes.findFirst({ where: eq(notes.id, h.noteId) });
    if (linked && !linked.deletedAt) return { ...base, noteId: h.noteId, cardId: null, deckId: null, status: "already", hasAudio: Boolean(linked.sentenceAudioKey) };
  }
  // h.noteId only names a live note. A link to a note deleted since is forgotten here, and a new card is made; a live
  // link (another request's, made since this one read the highlight) is never removed, so its note stays the one.
  const liveNotes = d.select({ id: notes.id }).from(notes).where(isNull(notes.deletedAt));
  await d.delete(listenCards).where(and(eq(listenCards.highlightId, highlightId), notInArray(listenCards.noteId, liveNotes)));
  const already = async () => {
    const now = await d.query.listenCards.findFirst({ where: eq(listenCards.highlightId, highlightId) });
    return now ? ({ ...base, noteId: now.noteId, cardId: null, deckId: null, status: "already", hasAudio: false } as const) : null;
  };
  const link = (noteId: string) => ({ highlightId, noteId, bookId: h.bookId, trackId: h.trackId, createdAt: Date.now() });

  const fields = noteFieldsFor(h, await wordOffset(h));
  const dup = await findDuplicate(d, fields.word_form, fields.reading);
  if (dup) {
    const added = await d.insert(listenCards).values(link(dup.id)).onConflictDoNothing().returning({ h: listenCards.highlightId });
    if (!added.length) {
      const now = await already();
      if (now) return now;
    }
    return { ...base, noteId: dup.id, cardId: null, deckId: null, status: "linked", hasAudio: Boolean(dup.sentenceAudioKey) };
  }

  // The sentence clip, when the chapter's audio is there. A card without audio is still a card.
  let audioKey: string | null = null;
  const track = await getTrack(h.trackId);
  if (track) {
    try {
      const clip = await clipMp3(abMedia(), track.audio_key, h.sentenceStartMs, h.sentenceEndMs, track.duration_ms);
      if (clip) {
        audioKey = `media/${ulid()}.mp3`;
        await env().MEDIA.put(audioKey, clip, { httpMetadata: { contentType: "audio/mpeg" } });
      }
    } catch (e) {
      console.error("listen clip failed", highlightId, e);
      audioKey = null;
    }
  }

  const deckId = await booksDeck(d);
  const edge = (await newQueueEdge(d, "end", deckId)).get(deckId);
  try {
    const p = await prepareNote(d, { ...fields, sentence_audio_key: audioKey }, { deckId, newPosition: edge ?? 1 });
    // The link goes in the same batch: a double tap that races this one fails on listen_cards' key and writes nothing.
    await d.batch([...p.stmts, d.insert(listenCards).values(link(p.noteId))] as unknown as Parameters<typeof d.batch>[0]);
    return { ...base, noteId: p.noteId, cardId: p.cardId, deckId, status: "created", hasAudio: Boolean(audioKey) };
  } catch (e) {
    if (audioKey) await env().MEDIA.delete(audioKey).catch(() => undefined);
    // A concurrent call linked first: its batch won on listen_cards' key, and this one's wrote nothing.
    const now = await already();
    if (now) return now;
    throw e;
  }
}

export const MAX_CARDS_PER_CALL = 50;

/** Several highlights at once ("Make all"): each on its own, so one failure doesn't stop the rest. */
export async function makeCards(d: Db, ids: number[]) {
  if (ids.length > MAX_CARDS_PER_CALL) throw new HttpError(400, `At most ${MAX_CARDS_PER_CALL} highlights per call`);
  const results: (MakeCardResult | { highlightId: number; error: string })[] = [];
  for (const id of ids) {
    try {
      results.push(await makeCardFromHighlight(d, id));
    } catch (e) {
      results.push({ highlightId: id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { results, created: results.filter((r) => "status" in r && r.status === "created").length };
}
