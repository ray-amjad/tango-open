// 見る lines: English and word tokens per transcript line (cue), so the player can show English under each line,
// furigana over kanji and a card per word. Written by the routine over MCP after finding the gaps, exactly like 聴く's
// translations (src/server/listen/translations.ts): list_video_lines_missing → put_video_lines (upsert by cue index).
// Tango never tokenizes: pipeline/watch/lines.mjs does it with Sudachi. Stored in video_lines with the cue text they
// were made from (`ja`), so a republish that changes a line makes it stale instead of showing mismatched words.
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { videoLines, videos } from "@/db/schema";
import { CUE_TEXT_MAX, VIDEO_KINDS, type LineCue, type LineToken, type Transcript, type VideoKind } from "@/lib/contract";
import type { Db } from "./env";
import { HttpError } from "./errors";
import { videoRow } from "./watch";

export const MAX_LINES_PER_PUT = 500;
// A token can be as long as its line (a Latin run or a URL can be one token), and a line has at most one
// token per character, so these caps never refuse a tokenization of a valid line (pipeline/watch/line-tokens.mjs keeps
// to the same numbers). A reading may be longer than its surface (一 → いち): up to 4× the line.
const MAX_TOKENS = CUE_TEXT_MAX;
const MAX_TOKEN_CHARS = CUE_TEXT_MAX;
const MAX_READING_CHARS = CUE_TEXT_MAX * 4;

export const LineTokenSchema = z
  .object({
    surface: z.string().min(1).max(MAX_TOKEN_CHARS).describe("The word as it appears in the line, endings included: 深掘った."),
    reading: z.string().min(1).max(MAX_READING_CHARS).optional().describe("Its reading in hiragana; give it for words with kanji (furigana). Leave out for kana and symbols."),
    base: z.string().min(1).max(MAX_TOKEN_CHARS).optional().describe("Dictionary form when different from surface, e.g. 深掘る for 深掘った."),
    new: z.boolean().optional().describe("true when the word is not in the learner's known words (lib/known-words.json): furigana 'new words only' shows these."),
  })
  .strict();

export const PutLinesShape = {
  video_id: z.string().min(1).max(64).describe("Video id or YouTube id."),
  kind: z.enum(VIDEO_KINDS).optional().describe("With a YouTube id: which kind (needed when it has both a hybrid and a summary)."),
  lines: z
    .array(
      z.object({
        index: z.number().int().min(0).describe("The cue index (transcript cue i, 0-based)."),
        en: z.string().trim().min(1).max(2000).describe("Natural English for the whole line, in the speaker's register."),
        tokens: z
          .array(LineTokenSchema)
          .min(1)
          .max(MAX_TOKENS)
          .describe("The line split into words, in order: joined, the surfaces must be the line's text (whitespace aside). From pipeline/watch/lines.mjs."),
      }),
    )
    .min(1)
    .max(MAX_LINES_PER_PUT)
    .describe(`Up to ${MAX_LINES_PER_PUT} lines; a line already written is replaced.`),
};

export const ListMissingShape = {
  video_id: z.string().min(1).max(64).optional().describe("One video (id or YouTube id). Absent: every ready video, newest first, that has gaps."),
  kind: z.enum(VIDEO_KINDS).optional().describe("Only this kind; with a YouTube id, which of its videos."),
  limit: z.number().int().min(1).max(2000).default(300).describe("At most this many missing + stale lines listed in total (counts are always complete)."),
  videos_limit: z.number().int().min(1).max(200).default(60).describe("Without video_id: how many of the newest ready videos to look at."),
};

const squash = (s: string) => s.replace(/\s+/g, "");
const cuesOf = (transcriptJson: string) => (JSON.parse(transcriptJson) as Transcript).cues;

type LineRow = typeof videoLines.$inferSelect;

/** The stored lines of some videos, by video id then cue. */
async function rowsOf(d: Db, ids: string[]) {
  const out = new Map<string, Map<number, LineRow>>();
  for (let i = 0; i < ids.length; i += 90) {
    const rows = await d.select().from(videoLines).where(inArray(videoLines.videoId, ids.slice(i, i + 90)));
    for (const r of rows) {
      if (!out.has(r.videoId)) out.set(r.videoId, new Map());
      out.get(r.videoId)!.set(r.cue, r);
    }
  }
  return out;
}

/** The cues with their English and tokens, as the web API returns them. A line written from other text (stale) shows
 *  none: its tokens would not match the words on screen. */
export async function cuesWithLines(d: Db, videoId: string, cues: Transcript["cues"]): Promise<LineCue[]> {
  // A few cues (Explain's line and its neighbours): read only those rows. The whole transcript: one read of the video's.
  const rows =
    cues.length <= 90
      ? new Map((await d.select().from(videoLines).where(and(eq(videoLines.videoId, videoId), inArray(videoLines.cue, cues.map((c) => c.i))))).map((r) => [r.cue, r]))
      : (await rowsOf(d, [videoId])).get(videoId);
  return cues.map((c) => {
    const r = rows?.get(c.i);
    if (!r || r.ja !== c.text) return { ...c, en: null, tokens: null };
    return { ...c, en: r.en, tokens: JSON.parse(r.tokensJson) as LineToken[] };
  });
}

/** Upserts English + tokens for lines of one video. Every index must be a cue; each line's tokens must spell its text. */
export async function putVideoLines(d: Db, ref: string, kind: VideoKind | undefined, lines: { index: number; en: string; tokens: LineToken[] }[], now = Date.now()) {
  const v = await videoRow(d, ref, kind);
  if (new Set(lines.map((l) => l.index)).size !== lines.length) throw new HttpError(400, "lines has the same index twice");
  const cues = cuesOf(v.transcriptJson);
  const bad: string[] = [];
  for (const l of lines) {
    const c = cues[l.index];
    if (!c) {
      bad.push(`no cue ${l.index} (the video has ${cues.length}: 0–${cues.length - 1})`);
      continue;
    }
    const joined = l.tokens.map((t) => t.surface).join("");
    if (squash(joined) !== squash(c.text)) bad.push(`cue ${l.index}: the tokens spell ${JSON.stringify(joined.slice(0, 80))}, but the line is ${JSON.stringify(c.text.slice(0, 80))}`);
  }
  if (bad.length) throw new HttpError(400, `${bad.slice(0, 8).join("; ")}${bad.length > 8 ? `; and ${bad.length - 8} more` : ""}`);
  const rows = lines.map((l) => ({
    videoId: v.id,
    cue: l.index,
    en: l.en.trim(),
    // Only the fields given, in a fixed order: the stored JSON stays small.
    tokensJson: JSON.stringify(
      l.tokens.map((t) => ({ surface: t.surface, ...(t.reading ? { reading: t.reading } : {}), ...(t.base && t.base !== t.surface ? { base: t.base } : {}), ...(t.new ? { new: true } : {}) })),
    ),
    ja: cues[l.index].text,
    updatedAt: now,
  }));
  const stmts = [];
  // D1 caps bound parameters per statement (100): 6 columns × 15 rows.
  for (let i = 0; i < rows.length; i += 15) {
    stmts.push(
      d
        .insert(videoLines)
        .values(rows.slice(i, i + 15))
        .onConflictDoUpdate({
          target: [videoLines.videoId, videoLines.cue],
          set: { en: sql`excluded.en`, tokensJson: sql`excluded.tokens_json`, ja: sql`excluded.ja`, updatedAt: sql`excluded.updated_at` },
        }),
    );
  }
  await d.batch(stmts as unknown as Parameters<typeof d.batch>[0]);
  const done = await doneCount(d, v.id, cues);
  return { video_id: v.id, youtube_id: v.youtubeId, kind: v.kind, written: rows.length, done, cue_count: cues.length };
}

/** Lines written from the cue's current text. */
async function doneCount(d: Db, videoId: string, cues: Transcript["cues"]) {
  const rows = await d.select({ cue: videoLines.cue, ja: videoLines.ja }).from(videoLines).where(eq(videoLines.videoId, videoId));
  return rows.filter((r) => cues[r.cue]?.text === r.ja).length;
}

export interface MissingLinesVideo {
  video_id: string;
  youtube_id: string;
  kind: VideoKind;
  title: string;
  created_at: string;
  cue_count: number;
  /** Lines with English + tokens made from the current text. */
  done: number;
  /** Lines with nothing yet, with their Japanese (and times, for cutting context). */
  missing: { index: number; text: string; start: number; end: number }[];
  /** Written, but the line's text changed since (a republish): write them again. */
  stale: { index: number; text: string; written_from: string; en: string }[];
}

/** Per video: how many lines have English + tokens, and which lack them (or are stale), up to `limit` listed in total. */
export async function listVideoLinesMissing(d: Db, o: { ref?: string; kind?: VideoKind; limit: number; videosLimit?: number }) {
  const vids = o.ref
    ? [await videoRow(d, o.ref, o.kind)]
    : await d
        .select()
        .from(videos)
        .where(and(eq(videos.status, "ready"), o.kind ? eq(videos.kind, o.kind) : undefined))
        .orderBy(desc(videos.createdAt), desc(videos.id))
        .limit(o.videosLimit ?? 60);
  const have = await rowsOf(
    d,
    vids.map((v) => v.id),
  );
  let listed = 0;
  let total = 0;
  const out: MissingLinesVideo[] = [];
  for (const v of vids) {
    const cues = cuesOf(v.transcriptJson);
    const rows = have.get(v.id);
    const item: MissingLinesVideo = { video_id: v.id, youtube_id: v.youtubeId, kind: v.kind, title: v.title, created_at: new Date(v.createdAt).toISOString(), cue_count: cues.length, done: 0, missing: [], stale: [] };
    let gaps = 0;
    for (const c of cues) {
      const r = rows?.get(c.i);
      if (r && r.ja === c.text) {
        item.done++;
        continue;
      }
      gaps++;
      total++;
      if (listed >= o.limit) continue;
      listed++;
      if (!r) item.missing.push({ index: c.i, text: c.text, start: c.start, end: c.end });
      else item.stale.push({ index: c.i, text: c.text, written_from: r.ja, en: r.en });
    }
    if (o.ref || gaps) out.push(item);
  }
  return { total_missing: total, listed, truncated: total > listed, videos: out };
}
