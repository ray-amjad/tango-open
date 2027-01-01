import { env, type Db } from "./env";
import { HttpError } from "./errors";
import { plainText, statusOf } from "./recordings";
import { SHADOWABLE, shadowQueue } from "./shadow";
import { raw } from "./sql";
import type { AppSettings } from "./study";
import { soundKey } from "./videoSound";
import { mediaUrl, type ShadowToday, type ShadowTodayItem, type ShadowTodayTake, type Transcript } from "@/lib/contract";
import { DAY_MS, dayNumber, dayStartMs } from "@/lib/time";

type Kind = "card" | "book" | "video";
type Why = "again" | "new";
export type DayInput =
  | { kind: "card"; noteId: string; why: Why; reason: string; focus?: string }
  | { kind: "book"; trackId: number; sentenceId: number; why: Why; reason: string; focus?: string };
type Row = { id: number; day: number; position: number; kind: Kind; note_id: string | null; track_id: number | null; start_ms: number | null; video_id: string | null; cue: number | null; why: Why; reason: string; focus: string | null; picked_by: "agent" | "tango"; carried: number; done_at: number | null; created_at: number };
type Draft = Omit<Row, "id" | "day" | "position" | "done_at" | "created_at">;

/** SQL: row `x` of shadow_days has a take of its card or its book sentence, on its day ("day") or since it began ("since").
 *  A take says the sentence is done even when its tick went to a list the agent has replaced since. */
const takenSql = (crtMs: number, span: "day" | "since") => {
  const from = `x.day * ${DAY_MS} + ${Math.trunc(crtMs)}`;
  const within = (at: string) => `${at} >= ${from}${span === "day" ? ` AND ${at} < ${from} + ${DAY_MS}` : ""}`;
  return `(EXISTS (SELECT 1 FROM recordings r WHERE x.kind = 'card' AND r.note_id = x.note_id AND ${within("r.created_at")})
    OR EXISTS (SELECT 1 FROM shadowing_recordings b WHERE x.kind = 'book' AND b.track_id = x.track_id AND b.sentence_start_ms = x.start_ms
      AND ${within("CAST(strftime('%s', b.created_at) AS INTEGER) * 1000")}))`;
};
const rowsFor = async (d: Db, day: number, crtMs: number) => (await raw(d)
  .prepare(`SELECT x.*, ${takenSql(crtMs, "day")} AS taken FROM shadow_days x WHERE x.day = ? ORDER BY x.position`).bind(day).all<Row & { taken: number }>()).results;
const key = (x: Pick<Row, "kind" | "note_id" | "track_id" | "start_ms" | "video_id" | "cue">) =>
  x.kind === "card" ? `card:${x.note_id}` : x.kind === "book" ? `book:${x.track_id}:${x.start_ms}` : `video:${x.video_id}:${x.cue}`;

async function detail(d: Db, r: Row & { taken: number }): Promise<ShadowTodayItem | null> {
  const D = raw(d);
  const base = { id: r.id, position: r.position, kind: r.kind, why: r.why, reason: r.reason, focus: r.focus, pickedBy: r.picked_by, carried: r.carried, done: r.done_at !== null || !!r.taken };
  if (r.kind === "card") {
    const c = await D.prepare(`SELECT n.sentence, n.sentence_audio_key, c.id AS card_id, COALESCE(dk.name, '') AS source,
      (SELECT COUNT(*) FROM recordings x WHERE x.note_id = n.id) AS times_kept,
      (SELECT x.key FROM recordings x WHERE x.note_id = n.id ORDER BY x.created_at DESC, x.id DESC LIMIT 1) AS last_key
      FROM notes n JOIN cards c ON c.id = (SELECT MIN(c2.id) FROM cards c2 WHERE c2.note_id = n.id AND c2.queue <> 'suspended')
      LEFT JOIN decks dk ON dk.id = c.deck_id WHERE n.id = ? AND ${SHADOWABLE}`)
      .bind(r.note_id).first<Record<string, unknown>>();
    if (!c) return null;
    return { ...base, text: plainText(c.sentence as string), source: c.source as string,
      noteId: r.note_id, cardId: c.card_id as string, nativeAudioUrl: mediaUrl(c.sentence_audio_key as string), lastTakeUrl: mediaUrl(c.last_key as string | null), timesKept: Number(c.times_kept) };
  }
  if (r.kind === "book") {
    const b = await D.prepare(`SELECT s.id, s.text, s.start_ms, s.end_ms, b.title AS source FROM sentences s
      JOIN tracks t ON t.id = s.track_id JOIN books b ON b.id = t.book_id WHERE s.track_id = ? AND s.start_ms = ? ORDER BY s.end_ms DESC LIMIT 1`)
      .bind(r.track_id, r.start_ms).first<{ id: number; text: string; start_ms: number; end_ms: number; source: string }>();
    if (!b) return null;
    return { ...base, text: b.text, source: b.source, trackId: r.track_id, sentenceId: b.id,
      startMs: b.start_ms, endMs: b.end_ms, audioUrl: `/api/listen/audio/${r.track_id}` };
  }
  const v = await D.prepare("SELECT title, video_key, transcript_json FROM videos WHERE id = ?").bind(r.video_id).first<{ title: string; video_key: string; transcript_json: string }>();
  const cue = v && (JSON.parse(v.transcript_json) as Transcript).cues[r.cue!];
  if (!v || !cue) return null;
  const sound = soundKey({ id: r.video_id!, videoKey: v.video_key });
  const hasSound = await env().MEDIA.head(sound);
  return { ...base, text: cue.text, source: v.title, videoId: r.video_id, cue: r.cue,
    startMs: Math.round(cue.start * 1000), endMs: Math.round(cue.end * 1000), soundUrl: hasSound ? mediaUrl(sound) : null };
}

type LastRow = { kind: "card" | "book"; id: string; at: number; take: number; text: string | null; audio: string; native_key: string | null; start_ms: number | null; end_ms: number | null; track_id: number | null; reviewed_at: number | null; drill: number; feedback_text: string };
async function lastTakes(d: Db, s: AppSettings, day: number): Promise<ShadowToday["last"]> {
  const from = dayStartMs(day - 7, s.crtMs);
  const until = dayStartMs(day, s.crtMs);
  const { results } = await raw(d).prepare(`SELECT * FROM (
    SELECT 'card' AS kind, r.id, r.created_at AS at, r.take, n.sentence AS text, r.key AS audio,
      n.sentence_audio_key AS native_key, NULL AS start_ms, NULL AS end_ms, NULL AS track_id,
      r.reviewed_at, r.drill, r.feedback_text FROM recordings r LEFT JOIN notes n ON n.id = r.note_id
    UNION ALL
    SELECT 'book', r.id, CAST(strftime('%s', r.created_at) AS INTEGER) * 1000, r.take_number, r.sentence_text,
      r.id, t.audio_key, r.sentence_start_ms, r.sentence_end_ms, r.track_id,
      r.reviewed_at, r.drill, r.feedback_text FROM shadowing_recordings r LEFT JOIN tracks t ON t.id = r.track_id
  ) WHERE at >= ? AND at < ? ORDER BY at DESC, id DESC`).bind(from, until).all<LastRow>();
  if (!results.length) return null;
  const mostRecent = dayNumber(results[0].at, s.crtMs);
  const takes: ShadowTodayTake[] = results.filter((r) => dayNumber(r.at, s.crtMs) === mostRecent).reverse().map((r) => ({
    kind: r.kind, id: r.id, text: r.kind === "card" ? plainText(r.text ?? "") : r.text ?? "",
    url: r.kind === "card" ? mediaUrl(r.audio)! : `/api/listen/shadowing/${r.id}/audio`,
    at: r.at, take: r.take, status: statusOf({ reviewedAt: r.reviewed_at, drill: !!r.drill }), feedback: r.feedback_text,
    native: r.native_key ? (r.kind === "card" ? { url: mediaUrl(r.native_key)! } : { url: `/api/listen/audio/${r.track_id}`, startMs: r.start_ms!, endMs: r.end_ms! }) : null,
  }));
  return { daysAgo: day - mostRecent, takes };
}

export async function getDay(d: Db, s: AppSettings, day = dayNumber(Date.now(), s.crtMs)): Promise<ShadowToday> {
  const rows = await rowsFor(d, day, s.crtMs);
  const items = (await Promise.all(rows.map((r) => detail(d, r)))).filter((x) => x !== null);
  const note = await raw(d).prepare("SELECT text FROM shadow_day_notes WHERE day = ?").bind(day).first<{ text: string }>();
  return { day, items, note: note?.text ?? null, last: await lastTakes(d, s, day) };
}

function draft(x: DayInput, pickedBy: "agent" | "tango", startMs: number | null = null): Draft {
  return { kind: x.kind, note_id: x.kind === "card" ? x.noteId : null, track_id: x.kind === "book" ? x.trackId : null,
    start_ms: startMs, video_id: null,
    cue: null, why: x.why, reason: x.reason.trim(), focus: x.focus?.trim() ?? null, picked_by: pickedBy, carried: 0 };
}
const insert = (d: Db, day: number, position: number, x: Draft, now: number, guard: "done" | "first") => raw(d).prepare(
  `INSERT INTO shadow_days (day, position, kind, note_id, track_id, start_ms, video_id, cue, why, reason, focus, picked_by, carried, created_at)
   SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM shadow_days WHERE day = ? AND ${guard === "done" ? "done_at IS NOT NULL" : "position = 0"})`,
).bind(day, position, x.kind, x.note_id, x.track_id, x.start_ms, x.video_id, x.cue, x.why, x.reason, x.focus, x.picked_by, x.carried, now, day);

async function exists(d: Db, x: Draft): Promise<boolean> {
  const D = raw(d);
  if (x.kind === "card") return !!(await D.prepare(`SELECT 1 FROM notes n JOIN cards c ON c.note_id = n.id WHERE n.id = ? AND ${SHADOWABLE} LIMIT 1`).bind(x.note_id).first());
  if (x.kind === "book") return !!(await D.prepare("SELECT 1 FROM sentences WHERE track_id = ? AND start_ms = ?").bind(x.track_id, x.start_ms).first());
  const v = await D.prepare("SELECT transcript_json FROM videos WHERE id = ?").bind(x.video_id).first<{ transcript_json: string }>();
  return !!v && Number.isInteger(x.cue) && x.cue! >= 0 && !!(JSON.parse(v.transcript_json) as Transcript).cues[x.cue!];
}

/** What the latest list before `day` still has open, in order, `carried` counted up to `day` (days without opening Tango
 *  count too). Out: ticked, recorded since that day began, or skipped with a mark that is still active. */
async function unfinished(d: Db, s: AppSettings, day: number, now: number): Promise<Draft[]> {
  const { results } = await raw(d).prepare(
    `SELECT x.* FROM shadow_days x WHERE x.day = (SELECT MAX(day) FROM shadow_days WHERE day < ?1) AND x.done_at IS NULL
       AND NOT ${takenSql(s.crtMs, "since")}
       AND NOT EXISTS (SELECT 1 FROM shadow_marks m WHERE m.note_id = x.note_id AND (m.until_at IS NULL OR m.until_at > ?2))
     ORDER BY x.position`,
  ).bind(day, now).all<Row>();
  return results.map((r) => ({ kind: r.kind, note_id: r.note_id, track_id: r.track_id, start_ms: r.start_ms, video_id: r.video_id, cue: r.cue,
    why: r.why, reason: r.reason, focus: r.focus, picked_by: r.picked_by, carried: r.carried + day - r.day }));
}

/** An agent replaces only an untouched day. D1 batches delete and insert as one transaction. */
export async function setDay(d: Db, s: AppSettings, input: { day?: number; items?: DayInput[]; note?: string }, now = Date.now()) {
  const current = dayNumber(now, s.crtMs);
  const day = input.day ?? current;
  if (!Number.isInteger(day) || day < current || day > current + 1) throw new HttpError(400, "day must be today or tomorrow");
  if (input.items === undefined && input.note === undefined) throw new HttpError(400, "items or note is required");
  if (input.items !== undefined && (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > 10)) throw new HttpError(400, "items must contain 1 to 10 sentences");
  const note = input.note?.trim();
  if (input.note !== undefined && (!note || note.length > 400)) throw new HttpError(400, "note must be 1 to 400 characters after trimming");
  const items = await Promise.all((input.items ?? []).map(async (x) => {
    if (x.kind !== "book") return draft(x, "agent");
    const at = await raw(d).prepare("SELECT start_ms FROM sentences WHERE id = ? AND track_id = ?").bind(x.sentenceId, x.trackId).first<{ start_ms: number }>();
    if (!at) throw new HttpError(400, `No sentence ${x.sentenceId} in track ${x.trackId}`);
    return draft(x, "agent", at.start_ms);
  }));
  const open = new Map((await unfinished(d, s, day, now)).map((x) => [key(x), x.carried]));
  for (const x of items) x.carried = open.get(key(x)) ?? 0;
  const seen = new Set<string>();
  for (const x of items) {
    if (!(["card", "book"] as string[]).includes(x.kind) || !(["again", "new"] as string[]).includes(x.why)) throw new HttpError(400, "Invalid kind or why");
    if (!x.reason || x.reason.length > 80) throw new HttpError(400, "reason must be 1 to 80 characters after trimming");
    if (x.focus !== null && (!x.focus || x.focus.length > 40)) throw new HttpError(400, "focus must be 1 to 40 characters after trimming");
    if (seen.has(key(x))) throw new HttpError(400, "Duplicate sentence in day");
    seen.add(key(x));
    if (!(await exists(d, x))) throw new HttpError(400, `No shadowable ${x.kind} ${key(x)}`);
  }
  const previous = input.items === undefined ? [] : await rowsFor(d, day, s.crtMs);
  if (previous.some((r) => r.done_at !== null || r.taken))
    throw new HttpError(409, "Cannot replace a day after a sentence is done");
  const locked = `EXISTS (SELECT 1 FROM shadow_days x WHERE x.day = ? AND (x.done_at IS NOT NULL OR ${takenSql(s.crtMs, "day")}))`;
  const writes = [];
  if (note !== undefined) writes.push(input.items === undefined
    ? raw(d).prepare("INSERT INTO shadow_day_notes (day,text,created_at) VALUES (?,?,?) ON CONFLICT(day) DO UPDATE SET text=excluded.text, created_at=excluded.created_at").bind(day, note, now)
    : raw(d).prepare(`INSERT INTO shadow_day_notes (day,text,created_at) SELECT ?,?,? WHERE NOT ${locked} ON CONFLICT(day) DO UPDATE SET text=excluded.text, created_at=excluded.created_at`).bind(day, note, now, day));
  if (input.items !== undefined) writes.push(raw(d).prepare(`DELETE FROM shadow_days WHERE day = ? AND NOT ${locked}`).bind(day, day), ...items.map((x, i) => insert(d, day, i, x, now, "done")));
  await raw(d).batch(writes);
  if (input.items !== undefined && (await rowsFor(d, day, s.crtMs)).some((r) => r.done_at !== null)) throw new HttpError(409, "Cannot replace a day after a sentence is done");
  return getDay(d, s, day);
}

/** Create a stable list on first read; unique positions arbitrate concurrent first requests. */
export async function today(d: Db, s: AppSettings, now = Date.now()) {
  const day = dayNumber(now, s.crtMs);
  if (!(await rowsFor(d, day, s.crtMs)).length) {
    const carried: Draft[] = [];
    const seen = new Set<string>();
    for (const x of await unfinished(d, s, day, now)) {
      seen.add(key(x));
      if (x.why === "new" && x.carried > 3) continue;
      if (await exists(d, x)) carried.push(x);
    }
    const pool = await shadowQueue(d, s, { pool: "mix", n: 50 }, now);
    for (const c of pool.cards) {
      if (carried.length >= 10) break;
      const history = c.history;
      const x = draft({ kind: "card", noteId: c.note.id, why: history ? "again" : "new",
        reason: history ? (history.flagged ? "Marked to practise again." : `Back after ${day - dayNumber(history.lastAt, s.crtMs)} days.`) : "A card you know, new to shadow." }, "tango");
      if (seen.has(key(x))) continue;
      seen.add(key(x));
      carried.push(x);
    }
    // One first read writes the whole list: a second one at the same moment (its random picks differ) finds the day's first
    // position taken and adds nothing, also when the lists are shorter than ten.
    if (carried.length) await raw(d).batch([...carried.slice(0, 10).entries()].reverse().map(([i, x]) => insert(d, day, i, x, now, "first")));
  }
  return getDay(d, s, day);
}

/** Yesterday's list too: one opened before the rollover can be finished after it, also where
 *  today's list already carried the sentence. */
export async function markDone(d: Db, id: number, done: boolean, now = Date.now()) {
  if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(400, "Invalid shadow day item id");
  const crt = Number((await raw(d).prepare("SELECT value_json FROM settings WHERE key = 'crt_ms'").first<{ value_json: string }>())?.value_json);
  const result = await raw(d).prepare(
    `UPDATE shadow_days AS x SET done_at = ?1 FROM (SELECT * FROM shadow_days WHERE id = ?2 AND day >= ?3) AS y
     WHERE x.day BETWEEN y.day AND ?4 AND x.kind = y.kind AND x.note_id IS y.note_id AND x.track_id IS y.track_id AND x.start_ms IS y.start_ms
       AND x.video_id IS y.video_id AND x.cue IS y.cue`,
  ).bind(done ? now : null, id, dayNumber(now, crt) - 1, dayNumber(now, crt)).run();
  if (!result.meta.changes) throw new HttpError(404, `No shadow day item ${id}`);
  return { id, done };
}
