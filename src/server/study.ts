import { and, desc, eq, getTableColumns, gt, inArray, sql } from "drizzle-orm";
import { cards, deckConfigs, notes, reviews, settings } from "@/db/schema";
import { answer, formatInterval, preview, type SchedCard, type SchedConfig } from "@/lib/scheduler";
import { DEFAULT_BUTTON_MODE, DEFAULT_REVEAL_AUDIO, type ButtonMode, type DeckCounts, type QItem, type Queue, type RevealAudio } from "@/lib/contract";
import type { Grade } from "@/lib/fsrs";
import { DAY_MS, dayNumber, dayStartMs } from "@/lib/time";
import { clampTo, HttpError, type IntRange } from "./errors";
import type { Db } from "./env";
import { QUEUE_FOR_TYPE_SQL, queueForType, rated, raw, selectRow, type CardRow, type Row } from "./sql";
import { noteView } from "./notes";

export type ConfigRow = typeof deckConfigs.$inferSelect;

// The reviewer never shows these, and they can be large (old Yomitan definitions run to 164 KB).
const { definition: _definition, previousVersions: _previousVersions, ...reviewColumns } = getTableColumns(notes);

export type AppSettings = {
  crtMs: number;
  learnAheadSecs: number;
  testDb: boolean;
  buttonMode: ButtonMode;
  revealAudio: RevealAudio;
  /** The phone app's offline layer (service worker). false removes it from every phone at its next online start. */
  offlineApp: boolean;
  /** Listen > Passive (src/server/passive.ts). On unless the learner turns it off. */
  passive: boolean;
  shadowDaily: boolean;
};

// Mortician: the third Again on a graduated card in one study day buries it until tomorrow and tags it
// potential_leech. Only Agains on review/relearning cards count, and only since today's 04:00 rollover:
// failing a word during its first learning steps is how a new word is learned, not a sign of a leech
// (a card they had just met went straight to potential_leech).
const MORTICIAN_AGAINS = 3;
const MORTICIAN_WINDOW_MS = DAY_MS;
const UNDO_WINDOW_MS = DAY_MS;
// D1 allows 100 bound parameters per statement; the client never holds more than a dozen or so cards.
const MAX_EXCLUDE = 60;

const SETTINGS_SQL = "SELECT key, value_json FROM settings";
/** Notes the learner left a note for the AI on (✦ Note in the reviewer). Their cards are held out of review, with their
 *  scheduling unchanged, until the note is cleared (MCP update_note clears it when it fixes the note). The partial
 *  index `notes_ai_pending` keeps this a read of the few pending notes rather than a scan of every note. */
const AI_PENDING = "SELECT id FROM notes WHERE ai_instructions <> ''";
const NOT_ON_HOLD = `note_id NOT IN (${AI_PENDING})`;

function parseSettings(rows: { key: string; value_json: string }[]): AppSettings {
  const m = new Map(rows.map((r) => [r.key, JSON.parse(r.value_json)]));
  const crt = m.get("crt_ms");
  if (typeof crt !== "number") throw new Error("settings.crt_ms missing — run the import first");
  return {
    crtMs: crt,
    learnAheadSecs: m.get("learn_ahead_secs") ?? 1200,
    testDb: m.get("test_db") ?? false,
    buttonMode: m.get("button_mode") ?? DEFAULT_BUTTON_MODE,
    revealAudio: m.get("reveal_audio") ?? DEFAULT_REVEAL_AUDIO,
    offlineApp: m.get("offline_app") ?? true,
    passive: m.get("passive") ?? true,
    shadowDaily: m.get("shadow_daily") ?? false,
  };
}

export async function loadSettings(d: Db): Promise<AppSettings> {
  return parseSettings((await raw(d).prepare(SETTINGS_SQL).all<{ key: string; value_json: string }>()).results);
}

export async function setSetting(d: Db, key: string, value: unknown) {
  await d
    .insert(settings)
    .values({ key, valueJson: JSON.stringify(value) })
    .onConflictDoUpdate({ target: settings.key, set: { valueJson: JSON.stringify(value) } });
}

export function toSchedConfig(c: ConfigRow): SchedConfig {
  return {
    learnSteps: JSON.parse(c.learnStepsJson),
    relearnSteps: JSON.parse(c.relearnStepsJson),
    desiredRetention: c.desiredRetention,
    fsrsParams: JSON.parse(c.fsrsParamsJson),
    maxInterval: c.maxInterval,
    leechThreshold: c.leechThreshold,
  };
}

export function toSchedCard(c: CardRow): SchedCard {
  return {
    id: c.id,
    type: c.type,
    step: c.step,
    intervalDays: c.intervalDays,
    stability: c.stability,
    difficulty: c.difficulty,
    lastReviewAt: c.lastReviewAt,
    dueDay: c.dueDay,
    dueAt: c.dueAt,
    reps: c.reps,
    lapses: c.lapses,
  };
}

/** Raw D1 rows are snake_case; map back to the Drizzle row shapes. */
function rowFromSql(r: Row): CardRow {
  return {
    id: r.id as string,
    ankiCardId: r.anki_card_id as number | null,
    noteId: r.note_id as string,
    deckId: r.deck_id as string,
    type: r.type as CardRow["type"],
    queue: r.queue as CardRow["queue"],
    dueDay: r.due_day as number | null,
    dueAt: r.due_at as number | null,
    newPosition: r.new_position as number | null,
    step: r.step as number,
    intervalDays: r.interval_days as number,
    stability: r.stability as number | null,
    difficulty: r.difficulty as number | null,
    lastReviewAt: r.last_review_at as number | null,
    reps: r.reps as number,
    lapses: r.lapses as number,
    flag: r.flag as number,
    buriedUntilDay: r.buried_until_day as number | null,
    version: r.version as number,
    updatedAt: r.updated_at as number,
  };
}

function configFromSql(r: Row): ConfigRow {
  return {
    id: r.id as string,
    name: r.name as string,
    newPerDay: r.new_per_day as number,
    reviewsPerDay: r.reviews_per_day as number,
    learnStepsJson: r.learn_steps_json as string,
    relearnStepsJson: r.relearn_steps_json as string,
    desiredRetention: r.desired_retention as number,
    fsrsParamsJson: r.fsrs_params_json as string,
    maxInterval: r.max_interval as number,
    leechThreshold: r.leech_threshold as number,
    updatedAt: r.updated_at as number,
  };
}


type Window = { today: number; dayStart: number; aheadUntil: number };

function dayWindow(s: AppSettings, now: number): Window {
  const today = dayNumber(now, s.crtMs);
  // A step that crossed the rollover is due at the next day's start and, as in Anki, waits for that day.
  return { today, dayStart: dayStartMs(today, s.crtMs), aheadUntil: Math.min(now + s.learnAheadSecs * 1000, dayStartMs(today + 1, s.crtMs) - 1) };
}

/** Four statements, run in order inside one batch: unbury, decks with config, done today, card totals.
 *  `deckId` narrows to one deck; null covers every deck. */
function countStmts(D: D1Database, w: Window, deckId: string | null): D1PreparedStatement[] {
  const one = deckId ? [deckId] : [];
  const andDeck = deckId ? " AND c.deck_id = ?" : "";
  return [
    // Buried cards come back once their day has passed.
    D.prepare(`UPDATE cards SET queue = ${QUEUE_FOR_TYPE_SQL},
      buried_until_day = NULL WHERE queue = 'buried' AND buried_until_day <= ?`).bind(w.today),
    // Today's extra new cards (the + on a Decks row) ride along with the config; another day's row is never read.
    D.prepare(`SELECT d.id AS deck_id, d.name AS deck_name, d.position AS deck_position, d.config_id AS deck_config_id,
      COALESCE(x.extra_new, 0) AS deck_extra_new, c.*
      FROM decks d LEFT JOIN deck_configs c ON c.id = d.config_id
      LEFT JOIN deck_day_extras x ON x.deck_id = d.id AND x.day = ?${deckId ? " WHERE d.id = ?" : ""} ORDER BY d.position`).bind(w.today, ...one),
    // New cards introduced and reviews done today, the inputs to the daily limits. Our rows record whether the card
    // was new; imported Anki rows count as new if they are the card's first rating.
    D.prepare(`SELECT c.deck_id AS deck,
      SUM(CASE WHEN r.kind = 'learn' AND CASE WHEN r.state_before_json IS NOT NULL
            THEN json_extract(r.state_before_json, '$.card.type') = 'new'
            ELSE NOT EXISTS (
              SELECT 1 FROM reviews p WHERE p.card_id = r.card_id AND p.reviewed_at < r.reviewed_at
                AND ${rated("p")}) END
          THEN 1 ELSE 0 END) AS introduced,
      SUM(CASE WHEN r.kind = 'review' THEN 1 ELSE 0 END) AS reviewed
      FROM reviews r JOIN cards c ON c.id = r.card_id
      WHERE r.reviewed_at >= ? AND ${rated("r")}${andDeck} GROUP BY c.deck_id`).bind(w.dayStart, ...one),
    D.prepare(`SELECT c.deck_id AS deck,
      SUM(CASE WHEN queue = 'new' THEN 1 ELSE 0 END) AS n,
      SUM(CASE WHEN queue = 'learning' AND due_at <= ? THEN 1 ELSE 0 END) AS l,
      SUM(CASE WHEN queue = 'review' AND due_day <= ? THEN 1 ELSE 0 END) AS r
      FROM cards c WHERE c.${NOT_ON_HOLD}${andDeck} GROUP BY c.deck_id`).bind(w.aheadUntil, w.today, ...one),
  ];
}

/** `extraNew`/`unseen`/`maxExtra`: see `Deck` in the contract. */
type DeckInfo = { id: string; name: string; position: number; configId: string; config: ConfigRow; counts: DeckCounts; extraNew: number; unseen: number; maxExtra: number };

/** Today's new-card limit: min(unseen new cards, newPerDay + today's extra − new cards introduced today). `maxExtra` is
 *  the extra past which the limit would only be capped by `unseen` (so more would add nothing). */
export function newLimit(unseen: number, newPerDay: number, extra: number, introduced: number) {
  return {
    new: Math.max(0, Math.min(unseen, newPerDay + extra - introduced)),
    maxExtra: Math.max(0, unseen + introduced - newPerDay),
  };
}

/** Applies the daily limits to the results of `countStmts`. */
function countsFrom([, deckRes, doneRes, totalRes]: D1Result<Row>[]): DeckInfo[] {
  const done = new Map(doneRes.results.map((r) => [r.deck as string, r as { introduced: number | null; reviewed: number | null }]));
  const totals = new Map(totalRes.results.map((r) => [r.deck as string, r as { n: number | null; l: number | null; r: number | null }]));
  return deckRes.results.map((r) => {
    const id = r.deck_id as string;
    if (r.id == null) throw new HttpError(500, `Deck ${id} has no config ${r.deck_config_id}`);
    const config = configFromSql(r);
    const dn = done.get(id), c = totals.get(id);
    const extraNew = (r.deck_extra_new as number | null) ?? 0;
    const unseen = c?.n ?? 0;
    const lim = newLimit(unseen, config.newPerDay, extraNew, dn?.introduced ?? 0);
    return {
      id,
      name: r.deck_name as string,
      position: r.deck_position as number,
      configId: r.deck_config_id as string,
      config,
      extraNew,
      unseen,
      maxExtra: lim.maxExtra,
      counts: {
        new: lim.new,
        learning: c?.l ?? 0,
        review: Math.max(0, Math.min(c?.r ?? 0, config.reviewsPerDay - (dn?.reviewed ?? 0))),
      },
    };
  });
}

export async function deckCounts(d: Db, deckId: string, s: AppSettings, now = Date.now()) {
  const w = dayWindow(s, now);
  const [deck] = countsFrom(await raw(d).batch<Row>(countStmts(raw(d), w, deckId)));
  if (!deck) throw new HttpError(404, `No deck ${deckId}`);
  return { counts: deck.counts, config: deck.config, today: w.today, aheadUntil: w.aheadUntil };
}

/** Every deck with its due counts, in one round trip. */
export async function listDecks(d: Db, s: AppSettings, now = Date.now()) {
  const decks = countsFrom(await raw(d).batch<Row>(countStmts(raw(d), dayWindow(s, now), null)));
  return decks.map(({ id, name, position, configId, counts, extraNew, unseen, maxExtra }) => ({ id, name, position, configId, counts, extraNew, unseen, maxExtra }));
}

/** Changes a deck's extra new cards for today: `add` to it or `set` it (0 = undo). Clamped to 0..maxExtra, so it never
 *  promises more new cards than the deck has unseen. Stored against today's app day; tomorrow reads no row. */
export async function setExtraNew(d: Db, deckId: string, s: AppSettings, change: { add?: number; set?: number }, now = Date.now()) {
  const w = dayWindow(s, now);
  const [deck] = countsFrom(await raw(d).batch<Row>(countStmts(raw(d), w, deckId)));
  if (!deck) throw new HttpError(404, `No deck ${deckId}`);
  // An add never lowers what is stored (a deck that shrank since keeps its extra); a set is clamped as given.
  const extra = change.set !== undefined
    ? Math.max(0, Math.min(Math.round(change.set), deck.maxExtra))
    : Math.max(deck.extraNew, Math.min(deck.extraNew + Math.round(change.add ?? 0), deck.maxExtra));
  await raw(d)
    .prepare(`INSERT INTO deck_day_extras (deck_id, day, extra_new, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(deck_id, day) DO UPDATE SET extra_new = excluded.extra_new, updated_at = excluded.updated_at`)
    .bind(deckId, w.today, extra, now)
    .run();
  return extra;
}

export function previews(card: CardRow, config: ConfigRow, s: AppSettings, now = Date.now()) {
  return preview(toSchedCard(card), toSchedConfig(config), { now, crtMs: s.crtMs });
}

/** `video`: only the cards saved from that 見る video (Watch's "Review N now"), with no daily limits: the learner chose them. */
export type QueueOpts = { n?: number; exclude?: string[]; forced?: string | null; now?: number; random?: () => number; video?: string | null };

/** Cards whose note was saved from video `?` (Watch's Save): a note it made (added), or an existing new card it moved to
 *  the front (moved, from PR #45); bind the video id. */
const FROM_VIDEO = " AND note_id IN (SELECT note_id FROM video_cards WHERE video_id = ? AND state IN ('added', 'moved') AND note_id IS NOT NULL)";

/** How many cards one queue request returns. */
export const QUEUE_N: IntRange = { min: 1, max: 12, default: 8 };

/** The next `n` cards in the order they would be shown if answered in turn, the way Anki's v3 queue orders them for
 *  the learner's options: due learning first, then reviews and new cards mixed by their remaining share, then learning cards
 *  inside the learn-ahead window. `exclude` holds cards the client already has (shown, buffered or being answered);
 *  they are left out and still use up their share of today's limits. `forced` (after an undo, or back from the
 *  editor) goes first. With `video`, every pick and the counts are limited to that video's saved
 *  cards and the daily limits do not apply (answers still count towards them, as any review does). The forced card
 *  is not: undo is global, so a restored card of this deck shows even if it is not one of the video's. Two round trips:
 *  one batch for counts and candidates, one for their notes. */
export async function buildQueue(d: Db, deckId: string, s: AppSettings, opts: QueueOpts = {}): Promise<Queue> {
  const now = opts.now ?? Date.now();
  const n = clampTo(QUEUE_N, opts.n);
  const rand = opts.random ?? Math.random;
  const held = [...new Set([...(opts.forced ? [opts.forced] : []), ...(opts.exclude ?? [])])].slice(0, MAX_EXCLUDE);
  const w = dayWindow(s, now);
  const D = raw(d);
  const notIn = held.length ? ` AND id NOT IN (${held.map(() => "?").join(", ")})` : "";
  const video = opts.video || null;
  const scope = video ? FROM_VIDEO : "";
  const vb = video ? [video] : [];
  const pick = (where: string, order: string, ...binds: unknown[]) =>
    D.prepare(`SELECT * FROM cards WHERE deck_id = ? AND ${where}${scope}${notIn} AND ${NOT_ON_HOLD} ORDER BY ${order} LIMIT ?`).bind(deckId, ...binds, ...vb, ...held, n);
  const res = await D.batch<Row>([
    ...countStmts(D, w, deckId),
    pick("queue = 'learning' AND due_at <= ?", "due_at", now),
    pick("queue = 'review' AND due_day <= ?", "due_day, random()", w.today),
    pick("queue = 'new'", "new_position, id"),
    pick("queue = 'learning' AND due_at > ? AND due_at <= ?", "due_at", now, w.aheadUntil),
    D.prepare(`SELECT MIN(due_at) AS at FROM cards WHERE deck_id = ? AND queue = 'learning'${scope} AND ${NOT_ON_HOLD}`).bind(deckId, ...vb),
    // A card on hold is in neither the counts nor the queue, so it uses up nothing and is never forced.
    D.prepare(`SELECT * FROM cards WHERE deck_id = ? AND id IN (${held.map(() => "?").join(", ") || "NULL"})${scope} AND ${NOT_ON_HOLD}`).bind(deckId, ...held, ...vb),
    ...(video
      ? [
          D.prepare("SELECT title FROM videos WHERE id = ?").bind(video),
          D.prepare(`SELECT COUNT(*) AS total,
            SUM(CASE WHEN queue = 'new' THEN 1 ELSE 0 END) AS n,
            SUM(CASE WHEN queue = 'learning' AND due_at <= ? THEN 1 ELSE 0 END) AS l,
            SUM(CASE WHEN queue = 'review' AND due_day <= ? THEN 1 ELSE 0 END) AS r
            FROM cards WHERE deck_id = ?${scope} AND ${NOT_ON_HOLD}`).bind(w.aheadUntil, w.today, deckId, ...vb),
          // The forced card from anywhere in the deck (held rows above are the video's only, for the counts).
          D.prepare(`SELECT * FROM cards WHERE deck_id = ? AND id = ? AND ${NOT_ON_HOLD}`).bind(deckId, opts.forced ?? null),
        ]
      : []),
  ]);
  const [deck] = countsFrom(res.slice(0, 4));
  if (!deck) throw new HttpError(404, `No deck ${deckId}`);
  const [learnDue, revs, news, ahead] = res.slice(4, 8).map((r) => r.results.map(rowFromSql));
  const nextLearningAt = (res[8].results[0]?.at as number | null) ?? null;
  const heldRows = res[9].results.map(rowFromSql);
  const forcedRows = video ? res[12].results.map(rowFromSql) : heldRows;
  let counts = deck.counts;
  let scoped: Queue["video"];
  if (video) {
    const title = res[10].results[0]?.title as string | undefined;
    if (title === undefined) throw new HttpError(404, `No video ${video}`);
    const t = res[11].results[0] as { total: number; n: number | null; l: number | null; r: number | null };
    counts = { new: t.n ?? 0, learning: t.l ?? 0, review: t.r ?? 0 };
    scoped = { id: video, title, total: t.total };
  }

  const left = { ...counts };
  for (const r of heldRows) {
    if (r.queue === "new") left.new--;
    else if (r.queue === "review" && (r.dueDay ?? Infinity) <= w.today) left.review--;
  }
  // Only a card that could be shown now (a stale ?card= link must not re-review a card answered since).
  const forced = forcedRows.find((r) => r.id === opts.forced && r.queue !== "suspended" && r.queue !== "buried" && (r.queue !== "review" || (r.dueDay ?? Infinity) <= w.today));
  const out: CardRow[] = forced ? [forced, ...learnDue] : [...learnDue];
  let ni = 0, ri = 0;
  while (out.length < n) {
    const canNew = left.new > 0 && ni < news.length, canRev = left.review > 0 && ri < revs.length;
    if (!canNew && !canRev) break;
    const wantNew = canNew && (left.review <= 0 || rand() < left.new / (left.new + left.review));
    if (wantNew || !canRev) {
      out.push(news[ni++]);
      left.new--;
    } else {
      out.push(revs[ri++]);
      left.review--;
    }
  }
  out.push(...ahead);
  const picked = out.slice(0, n);

  const noteRows = picked.length ? await d.select(reviewColumns).from(notes).where(inArray(notes.id, [...new Set(picked.map((c) => c.noteId))])) : [];
  const byId = new Map(noteRows.map((x) => [x.id, x]));
  const items = picked.flatMap((card): QItem[] => {
    const note = byId.get(card.noteId);
    if (!note) return [];
    const p = previews(card, deck.config, s, now);
    return [{
      card: { id: card.id, version: card.version, type: card.type, dueAt: card.queue === "learning" ? card.dueAt : null },
      note: noteView(note),
      intervals: { 1: formatInterval(p[1]), 2: formatInterval(p[2]), 3: formatInterval(p[3]), 4: formatInterval(p[4]) },
    }];
  });
  // A card due on a later day waits for that day's rollover as well as the learn-ahead window.
  const wakeAt = nextLearningAt == null ? null : Math.max(nextLearningAt - s.learnAheadSecs * 1000, dayStartMs(dayNumber(nextLearningAt, s.crtMs), s.crtMs));
  return { cards: items, counts, nextLearningAt, wakeAt, serverNow: now, ...(scoped ? { video: scoped } : {}) };
}

const DUP_SQL = "SELECT state_before_json AS b, state_after_json AS a FROM reviews WHERE id = ?";
/** A retried answer the server already took: report its bury/leech outcome again (the first response may be lost). */
function duplicateOf(r: Row, settings: AppSettings) {
  const before = r.b ? (JSON.parse(r.b as string) as { tags?: string[] }) : {};
  const after = r.a ? (JSON.parse(r.a as string) as { card?: { queue?: string }; tags?: string[] }) : {};
  const leech = !!after.tags?.includes("leech") && !before.tags?.includes("leech");
  return { duplicate: true as const, settings, buried: after.card?.queue === "buried", leech };
}

type AnswerInput = { cardId: string; grade: Grade; reviewId: string; durationMs: number; version: number };
type AnswerOpts = { source?: "web" | "mcp"; now?: number; gate?: Promise<unknown> };

/** Grades a card. `s` may be omitted to load settings in the same batch as the card. `gate` (the session check) runs
 *  alongside those reads and must resolve before anything is written. */
export async function answerCard(d: Db, s: AppSettings | null, input: AnswerInput, opts: AnswerOpts = {}) {
  const { source = "web", now = Date.now() } = opts;
  const D = raw(d);
  const [res] = await Promise.all([
    D.batch<Row>([
      D.prepare(DUP_SQL).bind(input.reviewId),
      D.prepare("SELECT * FROM cards WHERE id = ?").bind(input.cardId),
      D.prepare("SELECT n.id, n.version, n.tags_json FROM notes n JOIN cards c ON c.note_id = n.id WHERE c.id = ?").bind(input.cardId),
      D.prepare("SELECT dc.* FROM cards c JOIN decks d ON d.id = c.deck_id JOIN deck_configs dc ON dc.id = d.config_id WHERE c.id = ?").bind(input.cardId),
      D.prepare("SELECT reviewed_at FROM reviews WHERE card_id = ? AND rating = 1 AND kind IN ('review','relearn') AND reviewed_at > ?").bind(input.cardId, now - MORTICIAN_WINDOW_MS),
      ...(s ? [] : [D.prepare(SETTINGS_SQL)]),
    ]),
    opts.gate,
  ]);
  const settingsNow = s ?? parseSettings(res[5].results as { key: string; value_json: string }[]);
  if (res[0].results.length) return duplicateOf(res[0].results[0], settingsNow);
  const card = res[1].results[0] && rowFromSql(res[1].results[0]);
  if (!card) throw new HttpError(404, `No card ${input.cardId}`);
  if (card.version !== input.version) throw new HttpError(409, "Card changed since it was shown; reload");
  if (card.queue === "suspended") throw new HttpError(409, "Card is suspended");
  const note = res[2].results[0] as { id: string; version: number; tags_json: string } | undefined;
  if (!note) throw new HttpError(404, `No note ${card.noteId}`);
  if (!res[3].results[0]) throw new HttpError(500, `Deck ${card.deckId} or its config is missing`);
  const config = configFromSql(res[3].results[0]);
  const today = dayNumber(now, settingsNow.crtMs);

  const outcome = answer(toSchedCard(card), input.grade, toSchedConfig(config), { now, crtMs: settingsNow.crtMs });
  const tagsBefore: string[] = JSON.parse(note.tags_json);
  const tags = new Set(tagsBefore);
  if (outcome.leech) tags.add("leech");

  let queue = queueForType(outcome.card.type);
  let buriedUntilDay: number | null = null;
  const dayStart = dayStartMs(today, settingsNow.crtMs);
  const againsToday = res[4].results.filter((r) => (r.reviewed_at as number) >= dayStart).length;
  const graduated = card.type === "review" || card.type === "relearning";
  if (input.grade === 1 && graduated && againsToday + 1 >= MORTICIAN_AGAINS) {
    queue = "buried";
    buriedUntilDay = today + 1;
    tags.add("potential_leech");
  }

  const after: CardRow = {
    ...card,
    ...outcome.card,
    queue,
    buriedUntilDay,
    version: card.version + 1,
    updatedAt: now,
  };
  const tagsChanged = tags.size !== tagsBefore.length;
  const tagsAfter = [...tags];

  // The card update goes first and the history row and tags follow only if it applied (`changes()`),
  // so a concurrent answer or MCP change can't leave a review row for a state that never happened.
  const stmts = [
    d.update(cards).set(after).where(and(eq(cards.id, card.id), eq(cards.version, card.version))),
    d
      .insert(reviews)
      .select(
        selectRow(
          reviews,
          {
            id: input.reviewId,
            cardId: card.id,
            kind: outcome.kind,
            rating: input.grade,
            reviewedAt: now,
            durationMs: Math.max(0, Math.min(input.durationMs, 600_000)),
            intervalDays: outcome.card.type === "review" ? outcome.card.intervalDays : 0,
            lastIntervalDays: card.intervalDays,
            factor: Math.round((outcome.card.difficulty ?? 0) * 1000),
            stateBeforeJson: JSON.stringify({ card, tags: tagsBefore }),
            stateAfterJson: JSON.stringify({ card: after, ...(tagsChanged ? { tags: tagsAfter } : {}) }),
            source,
            ankiRevlogId: null,
          },
          sql`changes() = 1`,
        ),
      )
      .onConflictDoNothing(),
    ...(tagsChanged
      ? [
          d
            .update(notes)
            .set({ tagsJson: JSON.stringify(tagsAfter), updatedAt: now, version: note.version + 1 })
            .where(and(eq(notes.id, note.id), eq(notes.version, note.version), sql`changes() = 1`)),
        ]
      : []),
  ] as const;
  const out = (await d.batch(stmts as unknown as Parameters<typeof d.batch>[0])) as unknown as { meta: { changes: number } }[];
  if (out[0].meta.changes !== 1) {
    const dup = await D.prepare(DUP_SQL).bind(input.reviewId).first<Row>();
    if (dup) return duplicateOf(dup, settingsNow);
    throw new HttpError(409, "Card changed since it was shown; reload");
  }
  return { duplicate: false as const, settings: settingsNow, card: after, display: outcome.display, buried: queue === "buried", leech: outcome.leech };
}

/** Reverts the most recent web review: card state and the tags it added. Refuses if the card changed since
 *  (moved, rescheduled, note deleted), so a later change is never silently overwritten. */
export async function undoLast(d: Db, now = Date.now()) {
  const last = await d.query.reviews.findFirst({
    where: and(eq(reviews.source, "web"), gt(reviews.reviewedAt, now - UNDO_WINDOW_MS)),
    orderBy: [desc(reviews.reviewedAt)],
  });
  if (!last?.stateBeforeJson || !last.stateAfterJson) throw new HttpError(404, "Nothing to undo");
  const before = JSON.parse(last.stateBeforeJson) as { card: CardRow; tags: string[] };
  const after = JSON.parse(last.stateAfterJson) as { card: CardRow; tags?: string[] };
  const current = await d.query.cards.findFirst({ where: eq(cards.id, last.cardId) });
  if (!current) throw new HttpError(404, "Card no longer exists");
  if (current.version !== after.card.version) throw new HttpError(409, "The card changed after that answer (moved, rescheduled or deleted); not undone");
  const note = await d.query.notes.findFirst({ where: eq(notes.id, current.noteId) });
  const added = new Set((after.tags ?? []).filter((t) => !before.tags.includes(t)));
  const tagsNow: string[] = note ? JSON.parse(note.tagsJson) : [];
  const tags = tagsNow.filter((t) => !added.has(t));
  const restored = { ...before.card, version: current.version + 1, updatedAt: now };
  const res = (await d.batch([
    d.update(cards).set(restored).where(and(eq(cards.id, current.id), eq(cards.version, current.version))),
    d.delete(reviews).where(and(eq(reviews.id, last.id), sql`changes() = 1`)),
    ...(note && tags.length !== tagsNow.length
      ? [d.update(notes).set({ tagsJson: JSON.stringify(tags), updatedAt: now, version: note.version + 1 }).where(and(eq(notes.id, note.id), sql`changes() = 1`))]
      : []),
  ] as unknown as Parameters<typeof d.batch>[0])) as unknown as { meta: { changes: number } }[];
  if (res[0].meta.changes !== 1) throw new HttpError(409, "The card changed while undoing; try again");
  return { card: restored, reviewId: last.id };
}
