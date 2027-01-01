import { eq, sql } from "drizzle-orm";
import { listenFurigana } from "@/db/schema";
import { rubySpans, type RubySpan } from "@/lib/ruby";
import type { Db } from "../env";
import { HttpError } from "../errors";
import { abDb } from "./env";

// Furigana for 聴く's transcripts, books and podcasts alike. Tango never tokenizes: pipeline/podcast makes the readings
// (kuromoji, free) and sends each sentence's words; what is kept is where each reading sits in the sentence's text, so
// it fits however the transcript itself was cut into words.

/** An episode's own row changes a moment after its furigana is written (finishEpisode confirms the audio last). */
const SETTLE_MS = 60_000;

type Line = { i: number; ja: string; r: RubySpan[] };
export type FuriganaInput = { index: number; words: { text: string; reading?: string }[] };

const sentencesOf = async (trackId: number) =>
  (await abDb().prepare("SELECT sentence_index AS i, text FROM sentences WHERE track_id = ? ORDER BY sentence_index").bind(trackId).all<{ i: number; text: string }>()).results;
const linesOf = async (d: Db, trackId: number): Promise<Line[]> => {
  const row = await d.query.listenFurigana.findFirst({ where: eq(listenFurigana.trackId, trackId) });
  return row ? (JSON.parse(row.linesJson) as Line[]) : [];
};

/** Upserts by sentence. The words must spell the sentence as it is stored now. */
export async function putFurigana(d: Db, trackId: number, lines: FuriganaInput[]) {
  const text = new Map((await sentencesOf(trackId)).map((s) => [s.i, s.text]));
  if (!text.size) throw new HttpError(404, `Track ${trackId} has no transcript`);
  const kept = new Map((await linesOf(d, trackId)).filter((l) => text.get(l.i) === l.ja).map((l) => [l.i, l]));
  for (const l of lines) {
    const ja = l.words.map((w) => w.text).join("");
    if (text.get(l.index) !== ja) throw new HttpError(400, `The words of sentence ${l.index} spell ${JSON.stringify(ja.slice(0, 80))}, not the sentence as stored`);
    kept.set(l.index, { i: l.index, ja, r: rubySpans(l.words) });
  }
  const row = { trackId, linesJson: JSON.stringify([...kept.values()].sort((a, b) => a.i - b.i)), updatedAt: Date.now() };
  await d.insert(listenFurigana).values(row).onConflictDoUpdate({ target: listenFurigana.trackId, set: row });
  return { track_id: trackId, written: lines.length, done: kept.size, sentence_count: text.size };
}

/** Sentence index → furigana, for the player; a sentence that changed since shows none. */
export async function furiganaOf(d: Db, trackId: number, sentences: { index: number; text: string }[]): Promise<Record<number, RubySpan[]>> {
  const text = new Map(sentences.map((s) => [s.index, s.text]));
  return Object.fromEntries((await linesOf(d, trackId)).filter((l) => l.r.length && text.get(l.i) === l.ja).map((l) => [l.i, l.r]));
}

/** Without track_id: the tracks (book chapters and episodes) with furigana still to make, the ones being listened to
 *  first. With it: that track's sentences without furigana, up to `limit`. */
export async function listMissingFurigana(d: Db, a: { track_id?: number; limit: number }) {
  if (a.track_id !== undefined) {
    const have = new Map((await linesOf(d, a.track_id)).map((l) => [l.i, l.ja]));
    const missing = (await sentencesOf(a.track_id)).filter((s) => have.get(s.i) !== s.text);
    return { track_id: a.track_id, total_missing: missing.length, missing: missing.slice(0, a.limit).map((s) => ({ index: s.i, text: s.text })) };
  }
  const { results: tracks } = await abDb()
    .prepare(
      `SELECT t.id, t.title, b.title AS book, unixepoch(t.updated_at) * 1000 AS changed, (SELECT COUNT(*) FROM sentences s WHERE s.track_id = t.id) AS n
      FROM tracks t JOIN books b ON b.id = t.book_id WHERE t.is_available = 1 AND b.is_available = 1 AND t.status = 'completed'
      ORDER BY (b.shelf = 'listening') DESC, b.id, t.sort_index`,
    )
    .all<{ id: number; title: string; book: string; changed: number; n: number }>();
  const done = new Map(
    (await d.select({ id: listenFurigana.trackId, at: listenFurigana.updatedAt, n: sql<number>`json_array_length(${listenFurigana.linesJson})` }).from(listenFurigana)).map((r) => [r.id, r]),
  );
  // Some sentences have none yet, or the transcript was written again since (a proofread chapter).
  const left = tracks.filter((t) => t.n > 0 && (!done.has(t.id) || done.get(t.id)!.n < t.n || t.changed > done.get(t.id)!.at + SETTLE_MS));
  return { tracks_left: left.length, tracks: left.slice(0, a.limit).map((t) => ({ track_id: t.id, book: t.book, title: t.title, sentences: t.n })) };
}
