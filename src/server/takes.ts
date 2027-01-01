import type { ShadowTake, TakeFilter, TakesPage } from "@/lib/contract";
import { mediaUrl } from "@/lib/contract";
import { env } from "./env";
import { plainText } from "./recordings";

// The Shadow page's one list: takes of card sentences (`recordings`) and of book and podcast sentences
// (`shadowing_recordings`), newest first. Reading only: each kind is still saved and deleted by its own module
// (./recordings.ts, ./listen/shadowing.ts).

type Row = {
  kind: "card" | "book"; id: string; at: number; take: number; duration_ms: number; audio: string; text: string | null;
  word: string | null; reading: string | null; speed: number | null; status: ShadowTake["status"]; title: string | null;
  podcast: number; book_id: number | null; track_id: number | null; start_ms: number | null;
};

const CARDS = `SELECT 'card' AS kind, r.id, r.created_at AS at, r.take, r.duration_ms, r.key AS audio, n.sentence AS text, n.word_form AS word,
  n.reading, r.speed, CASE WHEN r.drill = 1 THEN 'flagged' WHEN r.reviewed_at IS NOT NULL THEN 'feedback' ELSE 'not_reviewed' END AS status,
  NULL AS title, 0 AS podcast, NULL AS book_id, NULL AS track_id, NULL AS start_ms
  FROM recordings r LEFT JOIN notes n ON n.id = r.note_id`;
const BOOKS = `SELECT 'book', s.id, CAST(strftime('%s', s.created_at) AS INTEGER) * 1000, s.take_number, s.duration_ms, s.id, s.sentence_text, NULL,
  NULL, NULL, CASE WHEN s.drill = 1 THEN 'flagged' WHEN s.reviewed_at IS NOT NULL THEN 'feedback' ELSE 'not_reviewed' END,
  b.title, EXISTS (SELECT 1 FROM podcasts p WHERE p.book_id = b.id), b.id, s.track_id, s.sentence_start_ms
  FROM shadowing_recordings s JOIN tracks t ON t.id = s.track_id JOIN books b ON b.id = t.book_id`;

const FROM: Record<TakeFilter, string> = {
  all: `${CARDS} UNION ALL ${BOOKS}`,
  cards: CARDS,
  books: `${CARDS} WHERE 0 UNION ALL ${BOOKS}`,
  not_reviewed: `${CARDS} WHERE r.reviewed_at IS NULL AND r.drill = 0 UNION ALL ${BOOKS} WHERE s.reviewed_at IS NULL AND s.drill = 0`,
  flagged: `${CARDS} WHERE r.drill = 1 UNION ALL ${BOOKS} WHERE s.drill = 1`,
};

/** Takes older than `before` ("<at>:<id>" of the last one shown), so every take can be reached. */
export async function listTakes(o: { show: TakeFilter; before?: { at: number; id: string }; limit: number }): Promise<TakesPage> {
  const { results } = await env()
    .DB.prepare(`SELECT * FROM (${FROM[o.show]}) ${o.before ? "WHERE at < ?2 OR (at = ?2 AND id < ?3)" : ""} ORDER BY at DESC, id DESC LIMIT ?1`)
    .bind(o.limit + 1, ...(o.before ? [o.before.at, o.before.id] : []))
    .all<Row>();
  return {
    more: results.length > o.limit,
    takes: results.slice(0, o.limit).map((r) => ({
      kind: r.kind,
      id: r.id,
      at: r.at,
      take: r.take,
      durationMs: r.duration_ms,
      url: r.kind === "card" ? mediaUrl(r.audio)! : `/api/listen/shadowing/${r.audio}/audio`,
      text: r.kind === "card" ? plainText(r.text ?? "") : (r.text ?? ""),
      word: r.word ?? "",
      reading: r.reading ?? "",
      speed: r.speed,
      status: r.status,
      from: r.kind === "card" ? null : { title: r.title ?? "", podcast: r.podcast === 1, bookId: r.book_id!, trackId: r.track_id!, startMs: r.start_ms! },
    })),
  };
}
