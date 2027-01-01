import { env } from "../env";

// 聴く's books, tracks, sentences and words came from the earlier audiobook app and are read with raw prepared statements, as that
// app did: no drizzle schema (drizzle/0016_audiobooks.sql makes the tables). The mp3s stay in their own bucket.

export const abDb = (): D1Database => env().DB;
export const abMedia = (): R2Bucket => env().AUDIOBOOKS_MEDIA;

// The model names and the AI Gateway id live in src/server/ai.ts.
export { aiGatewayId, explanationModel } from "../ai";

/** Escapes LIKE wildcards; pair with `LIKE ? ESCAPE '\'` in SQL. */
export const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
