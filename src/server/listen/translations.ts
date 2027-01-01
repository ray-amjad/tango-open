import { and, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { listenTranslations } from "@/db/schema";
import { anthropicText, firstJsonObject, MODELS } from "../ai";
import type { Db } from "../env";
import { HttpError } from "../errors";
import { abDb } from "./env";

// English per transcript sentence: Tango's listen_translations, keyed (track_id, sentence_index). the agent writes them
// over MCP (put_translations) after finding the gaps (list_untranslated); the player asks for the rest itself as the learner reads
// with English on (translateSentences).

export const MAX_TRANSLATIONS = 500;

type SentenceRow = { track_id: number; sentence_index: number; text: string };

/** Sentences of the given tracks (available ones of a book, or one track), in order. */
async function sentencesOf(f: { bookId?: number; trackId?: number }) {
  const a = abDb();
  if (f.trackId !== undefined) {
    const track = await a.prepare("SELECT id, title FROM tracks WHERE id = ?").bind(f.trackId).first<{ id: number; title: string }>();
    if (!track) throw new HttpError(404, `No track ${f.trackId}`);
    const { results } = await a.prepare("SELECT track_id, sentence_index, text FROM sentences WHERE track_id = ? ORDER BY sentence_index").bind(f.trackId).all<SentenceRow>();
    return { tracks: [track], sentences: results };
  }
  const [tracks, sentences] = await a.batch([
    a.prepare("SELECT id, title FROM tracks WHERE book_id = ? AND is_available = 1 ORDER BY sort_index").bind(f.bookId!),
    a
      .prepare(
        `SELECT s.track_id, s.sentence_index, s.text FROM sentences s JOIN tracks t ON t.id = s.track_id
        WHERE t.book_id = ? AND t.is_available = 1 ORDER BY t.sort_index, s.sentence_index`,
      )
      .bind(f.bookId!),
  ]);
  return { tracks: tracks.results as { id: number; title: string }[], sentences: sentences.results as SentenceRow[] };
}

/** Sentences translated in one request of the player's English lines. */
export const TRANSLATE_AT_ONCE = 40;
const Lines = z.object({ lines: z.array(z.object({ i: z.number().int(), en: z.string() })) });
const TRANSLATE_SYSTEM =
  "You translate the transcript of a Japanese audiobook or podcast for a learner who reads your English under each line. You get numbered lines in order; " +
  "the ones marked context are only there to understand the rest. A line can be part of a longer sentence: translate just what that line says, so that lines read on naturally. " +
  "Natural English in the speaker's register, no notes, no romaji. The transcript is automatic: where a word is plainly misheard, translate what was meant. " +
  'Return only one compact JSON object, no markdown: {"lines": [{"i": number, "en": string}]}, one entry per line that is not context.';

/** The player's English lines, on the learner's own switch: the sentences from `from` that have no English yet (or whose
 *  Japanese changed) are translated by Claude Haiku and stored like the agent's, so each is paid for once. */
export async function translateSentences(d: Db, trackId: number, from: number, count: number): Promise<{ translations: Record<number, string> }> {
  const [{ results }, stored] = await Promise.all([
    abDb().prepare("SELECT sentence_index AS i, text FROM sentences WHERE track_id = ? AND sentence_index >= ? AND sentence_index < ? ORDER BY sentence_index").bind(trackId, from - 4, from + count).all<{ i: number; text: string }>(),
    d.select().from(listenTranslations).where(and(eq(listenTranslations.trackId, trackId), gte(listenTranslations.sentenceIndex, from), lt(listenTranslations.sentenceIndex, from + count))),
  ]);
  const asked = results.filter((r) => r.i >= from);
  if (!asked.length) throw new HttpError(404, "No sentences there");
  const have = new Map(stored.map((r) => [r.sentenceIndex, r]));
  const todo = asked.filter((r) => !have.has(r.i) || (have.get(r.i)!.ja && have.get(r.i)!.ja !== r.text));
  const out: Record<number, string> = Object.fromEntries(asked.filter((r) => !todo.includes(r)).map((r) => [r.i, have.get(r.i)!.en]));
  if (!todo.length) return { translations: out };
  const want = new Set(todo.map((r) => r.i));
  const answer = await anthropicText({
    model: MODELS.haiku,
    system: TRANSLATE_SYSTEM,
    messages: [{ role: "user", content: results.map((r) => `${r.i}${want.has(r.i) ? "" : " (context)"}: ${r.text}`).join("\n") }],
    maxTokens: 6000,
  });
  let lines: z.infer<typeof Lines>["lines"];
  try {
    lines = Lines.parse(firstJsonObject(answer)).lines;
  } catch {
    throw new HttpError(502, "The English came back unreadable. Try again");
  }
  const good = new Map(lines.filter((l) => want.has(l.i) && l.en.trim()).map((l) => [l.i, l.en.trim().slice(0, 2000)]));
  if (!good.size) throw new HttpError(502, "No English came back. Try again");
  await putTranslations(d, trackId, [...good].map(([index, en]) => ({ index, en })));
  return { translations: { ...out, ...Object.fromEntries(good) } };
}

export interface UntranslatedTrack {
  track_id: number;
  title: string;
  sentence_count: number;
  translated: number;
  /** Sentences with no English yet, with their Japanese (so one call is enough to translate them). */
  missing: { index: number; text: string }[];
  /** Translated, but the sentence text changed since (a re-pushed or proofread transcript). */
  stale: { index: number; text: string; translated_from: string; en: string }[];
}

/** Per track: how many sentences have English, and which lack it (or are stale), up to `limit` listed in total. */
export async function listUntranslated(d: Db, f: { bookId?: number; trackId?: number; limit: number }) {
  const { tracks, sentences } = await sentencesOf(f);
  const ids = tracks.map((t) => t.id);
  const have = new Map<string, { en: string; ja: string }>();
  for (let i = 0; i < ids.length; i += 90) {
    const rows = await d.select().from(listenTranslations).where(inArray(listenTranslations.trackId, ids.slice(i, i + 90)));
    for (const r of rows) have.set(`${r.trackId}:${r.sentenceIndex}`, { en: r.en, ja: r.ja });
  }
  let listed = 0;
  let total = 0;
  const out: UntranslatedTrack[] = tracks.map((t) => ({ track_id: t.id, title: t.title, sentence_count: 0, translated: 0, missing: [], stale: [] }));
  const byId = new Map(out.map((t) => [t.track_id, t]));
  for (const s of sentences) {
    const t = byId.get(s.track_id)!;
    t.sentence_count++;
    const h = have.get(`${s.track_id}:${s.sentence_index}`);
    if (h) t.translated++;
    const gap = !h || (h.ja && h.ja !== s.text);
    if (!gap) continue;
    total++;
    if (listed >= f.limit) continue;
    listed++;
    if (!h) t.missing.push({ index: s.sentence_index, text: s.text });
    else t.stale.push({ index: s.sentence_index, text: s.text, translated_from: h.ja, en: h.en });
  }
  return { total_untranslated: total, listed, truncated: total > listed, tracks: out };
}

/** Upserts English for sentences of one track. Every index must exist; `ja` records the text it was made from. */
export async function putTranslations(d: Db, trackId: number, items: { index: number; en: string }[]) {
  if (!items.length) throw new HttpError(400, "translations is empty");
  if (new Set(items.map((i) => i.index)).size !== items.length) throw new HttpError(400, "translations has the same index twice");
  const { results } = await abDb().prepare("SELECT sentence_index, text FROM sentences WHERE track_id = ?").bind(trackId).all<{ sentence_index: number; text: string }>();
  if (!results.length) {
    const track = await abDb().prepare("SELECT id FROM tracks WHERE id = ?").bind(trackId).first();
    throw new HttpError(track ? 400 : 404, track ? `Track ${trackId} has no transcript yet` : `No track ${trackId}`);
  }
  const text = new Map(results.map((r) => [r.sentence_index, r.text]));
  const bad = items.filter((i) => !text.has(i.index)).map((i) => i.index);
  if (bad.length) throw new HttpError(400, `Track ${trackId} has no sentence ${bad.slice(0, 10).join(", ")} (indexes are 0-based, see get_transcript)`);
  const now = Date.now();
  const rows = items.map((i) => ({ trackId, sentenceIndex: i.index, en: i.en.trim(), ja: text.get(i.index)!, updatedAt: now }));
  const stmts = [];
  for (let i = 0; i < rows.length; i += 15) {
    stmts.push(
      d
        .insert(listenTranslations)
        .values(rows.slice(i, i + 15))
        .onConflictDoUpdate({ target: [listenTranslations.trackId, listenTranslations.sentenceIndex], set: { en: sql`excluded.en`, ja: sql`excluded.ja`, updatedAt: sql`excluded.updated_at` } }),
    );
  }
  await d.batch(stmts as unknown as Parameters<typeof d.batch>[0]);
  const [{ n }] = await d.select({ n: sql<number>`count(*)` }).from(listenTranslations).where(and(eq(listenTranslations.trackId, trackId)));
  return { track_id: trackId, written: rows.length, translated: n, sentence_count: results.length };
}
