// What every module that talks to D1 shares: the row types, raw access for batched hot paths, D1's parameter limit,
// and the SQL fragments that encode a rule (what counts as a review, which queue a card type returns to).
import { getTableColumns, sql, type SQL } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import type { cards, notes } from "@/db/schema";
import type { Db } from "./env";

export type CardRow = typeof cards.$inferSelect;
export type NoteRow = typeof notes.$inferSelect;
export type Row = Record<string, unknown>;

/** Hot paths talk to D1 directly so that independent reads share one `DB.batch` round trip. */
export const raw = (d: Db) => d.$client as D1Database;

/** D1 allows 100 bound parameters per statement. */
export const D1_MAX_PARAMS = 100;
const CHUNK = 90;
/** `xs` in slices small enough to bind as one `IN (...)` next to a few other parameters. */
export const chunk = <T>(xs: T[]) => Array.from({ length: Math.ceil(xs.length / CHUNK) }, (_, i) => xs.slice(i * CHUNK, (i + 1) * CHUNK));

/** A rated review of `alias`: what Anki's graphs and daily limits count (import_baseline and manual rows are not reviews). */
export const rated = (alias: string) => `${alias}.kind IN ('learn','review','relearn') AND ${alias}.rating > 0`;

/** The queue a card goes back to when it leaves suspended or buried. */
export const queueForType = (type: CardRow["type"]): CardRow["queue"] => (type === "new" ? "new" : type === "review" ? "review" : "learning");
/** `queueForType` in SQL, over the `type` column of the card being updated. */
export const QUEUE_FOR_TYPE_SQL = "CASE type WHEN 'new' THEN 'new' WHEN 'review' THEN 'review' ELSE 'learning' END";

/** Per deck (or just `deckId`): the first position in the new queue ("front"), or one past the last position of any
 *  card ("end"). Decks with no such card are missing from the map. */
export async function newQueueEdge(d: Db, position: "front" | "end", deckId?: string) {
  const deck = deckId === undefined ? sql`` : sql` AND deck_id = ${deckId}`;
  const rows = await d.all<{ deck_id: string; pos: number | null }>(
    position === "front"
      ? sql`SELECT deck_id, MIN(new_position) AS pos FROM cards WHERE queue = 'new'${deck} GROUP BY deck_id`
      : sql`SELECT deck_id, MAX(new_position) + 1 AS pos FROM cards WHERE 1${deck} GROUP BY deck_id`,
  );
  return new Map(rows.map((r) => [r.deck_id, r.pos]));
}

/** The SELECT half of an insert-select that writes `row` only `where` holds. Values follow the table's own column
 *  order, so adding or reordering a column in the schema can't shift them. */
export function selectRow<T extends SQLiteTable>(table: T, row: T["$inferSelect"], where: SQL): SQL {
  const values = Object.keys(getTableColumns(table)).map((k) => sql`${(row as Row)[k] ?? null}`);
  return sql`SELECT ${sql.join(values, sql`, `)} WHERE ${where}`;
}
