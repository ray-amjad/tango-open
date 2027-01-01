import { and, eq, gt, gte, inArray, lt } from "drizzle-orm";
import { z } from "zod";
import { heardSpans, passiveParts, videos } from "@/db/schema";
import type { Transcript } from "@/lib/contract";
import { coveredShare, HEARD_KINDS, joinPlays, MAX_SPANS_PER_POST, mergeRanges, type HeardKind, type HeardPlay, type MsRange } from "@/lib/heard";
import type { Db } from "./env";
import { HttpError } from "./errors";
import { translationsOf } from "./listen/books";
import { abDb } from "./listen/env";
import { countRepeats } from "./passiveRepeats";
import { raw } from "./sql";
import { cuesWithLines } from "./watchLines";

// The exact record of what the learner heard: the phone's heartbeats in (POST /api/heard), and out again as plays, portions and
// the transcript sentences inside them (MCP list_heard). Spans are described in src/lib/heard.ts.

const ms = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const SpanBody = z
  .object({
    id: z.string().min(10).max(64),
    kind: z.enum(HEARD_KINDS),
    item: z.string().min(1).max(64),
    part: z.string().max(64),
    passive: z.number().int().positive().optional(),
    fromMs: ms,
    toMs: ms,
    rate: z.number().min(0.1).max(10),
    startedAt: ms,
    endedAt: ms,
  })
  .refine((s) => s.toMs >= s.fromMs && s.endedAt >= s.startedAt);
export const HeardBody = z.object({ spans: z.array(z.unknown()).min(1).max(MAX_SPANS_PER_POST), sentAt: ms });

/** Stores spans. The same id again only lengthens its span, so retries, late arrivals and two tabs never double or
 *  shorten anything. One malformed span is refused by itself (`refused`) rather than blocking the phone's queue.
 *  `sentAt` is the phone's clock as it sent: how wrong that clock is, for comparing its times with the server's. */
export async function saveHeard(d: Db, spans: unknown[], now = Date.now(), sentAt = now) {
  const good: z.infer<typeof SpanBody>[] = [];
  let refused = 0;
  for (const s of spans) {
    const r = SpanBody.safeParse(s);
    if (r.success) good.push(r.data);
    else refused++;
  }
  if (good.length) {
    // A walk can sync after its book was deleted and the book's id handed to a new one: it is not that book's listening.
    const ids = [...new Set(good.filter((s) => s.kind !== "video").map((s) => s.item))];
    const { results } = ids.length
      ? await abDb().prepare("SELECT id, created_at FROM books WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(ids.map(Number))).all<{ id: number; created_at: string }>()
      : { results: [] };
    const born = new Map(results.map((b) => [String(b.id), Date.parse(`${b.created_at.replace(" ", "T")}Z`)]));
    for (const s of good) if (s.kind !== "video" && s.startedAt + now - sentAt < (born.get(s.item) ?? Infinity)) s.item = `deleted-${s.item}`;
    const st = raw(d).prepare(
      `INSERT INTO heard_spans (id, kind, item, part, from_ms, to_ms, rate, started_at, ended_at, synced_at, passive_part) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET to_ms = excluded.to_ms, ended_at = MAX(ended_at, excluded.ended_at), synced_at = excluded.synced_at
       WHERE excluded.to_ms > to_ms`,
    );
    await raw(d).batch(good.map((s) => st.bind(s.id, s.kind, s.item, s.part, s.fromMs, s.toMs, s.rate, s.startedAt, s.endedAt, now, s.passive ?? null)));
    await countRepeats(d, [...new Set(good.flatMap((s) => (s.passive ? [s.passive] : [])))]);
  }
  return { saved: good.length, refused };
}

/** A deleted audiobook's or podcast's ids can be handed out again: its listening stays on record under a name no new book gets,
 *  and its passive parts go with it. */
export async function retireHeardBook(d: Db, bookId: number) {
  await d.update(heardSpans).set({ item: `deleted-${bookId}` }).where(and(inArray(heardSpans.kind, ["book", "podcast"]), eq(heardSpans.item, String(bookId))));
  await d.delete(passiveParts).where(and(inArray(passiveParts.kind, ["book", "podcast"]), eq(passiveParts.item, String(bookId))));
}

const MAX_SPANS_READ = 20_000;
const MAX_PERIOD_MS = 92 * 86_400_000;
/** Re-read this much before the last sync mark: Worker clocks differ a little, and a repeat is harmless, a gap is not. */
const SYNC_OVERLAP_MS = 5_000;

type Line = { index: number; text: string; startMs: number; endMs: number; en: string | null };
type Part = { title: string; partTitle: string | null; lines: Line[] };

async function bookPart(d: Db, trackId: number, span: MsRange, withLines: boolean): Promise<Part | null> {
  const a = abDb();
  const t = await a.prepare("SELECT t.title, b.title AS book FROM tracks t JOIN books b ON b.id = t.book_id WHERE t.id = ?").bind(trackId).first<{ title: string; book: string }>();
  if (!t) return null;
  if (!withLines) return { title: t.book, partTitle: t.title, lines: [] };
  const [rows, en] = await Promise.all([
    a
      .prepare("SELECT sentence_index, text, start_ms, end_ms FROM sentences WHERE track_id = ? AND end_ms > ? AND start_ms < ? ORDER BY sentence_index")
      .bind(trackId, span.fromMs, span.toMs)
      .all<{ sentence_index: number; text: string; start_ms: number; end_ms: number }>(),
    translationsOf(d, trackId),
  ]);
  return {
    title: t.book,
    partTitle: t.title,
    lines: rows.results.map((r) => ({ index: r.sentence_index, text: r.text, startMs: r.start_ms, endMs: r.end_ms, en: en[r.sentence_index] ?? null })),
  };
}

async function videoPart(d: Db, id: string, withLines: boolean): Promise<Part | null> {
  const v = await d.query.videos.findFirst({ where: eq(videos.id, id), columns: { title: true, transcriptJson: true } });
  if (!v) return null;
  const cues = withLines ? await cuesWithLines(d, id, (JSON.parse(v.transcriptJson) as Transcript).cues) : [];
  return { title: v.title, partTitle: null, lines: cues.map((c) => ({ index: c.i, text: c.text, startMs: Math.round(c.start * 1000), endMs: Math.round(c.end * 1000), en: c.en })) };
}

export type ListHeardArgs = {
  since?: number;
  until?: number;
  syncedSince?: number;
  kind?: HeardKind;
  item?: string;
  sentences: boolean;
  minShare: number;
  limit: number;
  offset: number;
};

const iso = (t: number) => new Date(t).toISOString();

/** What was heard in a period, per chapter or video: every play in order (replays and skips as they happened), the
 *  portions covered, and the sentences inside them. */
export async function listHeard(d: Db, a: ListHeardArgs, now = Date.now()) {
  const until = a.until ?? now + 60_000;
  const since = a.since ?? (a.syncedSince === undefined ? now - 86_400_000 : 0);
  if (until <= since) throw new HttpError(400, "until must be after since");
  if (a.syncedSince === undefined && until - since > MAX_PERIOD_MS) throw new HttpError(400, "At most 92 days in one call; ask for a shorter period");
  const where = [gte(heardSpans.startedAt, since), lt(heardSpans.startedAt, until)];
  if (a.syncedSince !== undefined) where.push(gt(heardSpans.syncedAt, a.syncedSince - SYNC_OVERLAP_MS));
  if (a.kind) where.push(eq(heardSpans.kind, a.kind));
  if (a.item) where.push(inArray(heardSpans.item, [a.item]));
  const spans = await d.select().from(heardSpans).where(and(...where)).orderBy(heardSpans.startedAt).limit(MAX_SPANS_READ + 1);
  if (spans.length > MAX_SPANS_READ) throw new HttpError(400, "Too much listening for one call; ask for a shorter period");

  const groups = new Map<string, typeof spans>();
  for (const s of spans) {
    const k = JSON.stringify([s.kind, s.item, s.part]);
    groups.set(k, [...(groups.get(k) ?? []), s]);
  }
  let skip = a.offset;
  let room = a.limit;
  let total = 0;
  const heard = [];
  for (const g of groups.values()) {
    const { kind, item, part } = g[0];
    const plays = joinPlays(g);
    const portions = mergeRanges(plays);
    const all: MsRange = { fromMs: portions[0].fromMs, toMs: portions[portions.length - 1].toMs };
    const gone = item.startsWith("deleted-");
    const p = gone ? null : kind === "video" ? await videoPart(d, item, a.sentences) : await bookPart(d, Number(part), all, a.sentences); // an episode is a track, as a chapter is
    const lines = (p?.lines ?? []).flatMap((l) => {
      const share = coveredShare(l, portions);
      if (share <= 0 || share < a.minShare) return [];
      const times = plays.filter((x) => coveredShare(l, [x]) >= Math.max(a.minShare, 0.01));
      const first = times[0] ?? plays.find((x) => coveredShare(l, [x]) > 0)!;
      return [{
        index: l.index, text: l.text, en: l.en, start_ms: l.startMs, end_ms: l.endMs, heard_share: Math.round(share * 100) / 100,
        times_heard: Math.max(1, times.length), first_heard_at: iso(first.startedAt + Math.max(0, l.startMs - first.fromMs) / first.rate),
      }];
    });
    total += lines.length;
    const page = lines.slice(skip, skip + room);
    skip = Math.max(0, skip - lines.length);
    room -= page.length;
    heard.push({
      kind, item, part: part || null, title: p?.title ?? null, part_title: p?.partTitle ?? null,
      listened_ms: sum(plays), covered_ms: sum(portions), passive_ms: sum(g.filter((s) => s.passivePart !== null)),
      plays: plays.map((x) => ({ from_ms: x.fromMs, to_ms: x.toMs, rate: x.rate, started_at: iso(x.startedAt), ended_at: iso(x.endedAt) })),
      portions: portions.map((x) => ({ from_ms: x.fromMs, to_ms: x.toMs })),
      ...(a.sentences ? { sentences: page } : {}),
    });
  }
  const end = a.offset + (a.limit - room);
  return {
    since: a.syncedSince === undefined || a.since !== undefined ? iso(since) : null,
    until: iso(Math.min(until, now)),
    synced_through: iso(spans.reduce((m, s) => Math.max(m, s.syncedAt), a.syncedSince ?? 0) || now),
    listened_ms: heard.reduce((n, h) => n + h.listened_ms, 0),
    heard,
    ...(a.sentences ? { total_sentences: total, offset: a.offset, next_offset: end < total ? end : null } : {}),
  };
}

const sum = (rs: readonly (MsRange | HeardPlay)[]) => rs.reduce((n, r) => n + r.toMs - r.fromMs, 0);
