import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { cards, deckConfigs, decks, notes, reviews } from "@/db/schema";
import { answer } from "@/lib/scheduler";
import { dateOfDay, dayNumber, dayOfDate } from "@/lib/time";
import { HttpError } from "./errors";
import type { Db } from "./env";
import { resolveDeck } from "./notes";
import { chunk, newQueueEdge, QUEUE_FOR_TYPE_SQL, selectRow, type CardRow } from "./sql";
import { toSchedCard, toSchedConfig, type AppSettings } from "./study";

export type CardSelector = { card_ids?: string[]; note_ids?: string[] };

/** Cards by card id and/or note id; unknown ids and cards of deleted notes are an error. */
export async function selectCards(d: Db, sel: CardSelector): Promise<CardRow[]> {
  const ids = [...new Set(sel.card_ids ?? [])];
  const noteIds = [...new Set(sel.note_ids ?? [])];
  if (!ids.length && !noteIds.length) throw new HttpError(400, "Pass card_ids and/or note_ids");
  const live = (cond: ReturnType<typeof inArray>) =>
    d.select({ card: cards }).from(cards).innerJoin(notes, eq(notes.id, cards.noteId)).where(and(cond, isNull(notes.deletedAt)));
  const found = new Map<string, CardRow>();
  for (const part of chunk(ids)) for (const { card } of await live(inArray(cards.id, part))) found.set(card.id, card);
  const notesHit = new Set<string>();
  for (const part of chunk(noteIds)) {
    for (const { card } of await live(inArray(cards.noteId, part))) {
      found.set(card.id, card);
      notesHit.add(card.noteId);
    }
  }
  const missing = [...ids.filter((i) => !found.has(i)), ...noteIds.filter((i) => !notesHit.has(i))];
  if (missing.length) throw new HttpError(404, `Unknown ids (or deleted notes): ${missing.join(", ")}`);
  return [...found.values()];
}

async function bulkUpdate(d: Db, ids: string[], set: Record<string, unknown>, extra?: ReturnType<typeof eq>) {
  let changed = 0;
  for (const part of chunk(ids)) {
    const rows = await d
      .update(cards)
      .set({ ...set, version: sql`${cards.version} + 1`, updatedAt: Date.now() })
      .where(and(inArray(cards.id, part), extra))
      .returning({ id: cards.id });
    changed += rows.length;
  }
  return changed;
}

export async function moveCards(d: Db, sel: CardSelector, deckRef: string) {
  const deck = await resolveDeck(d, deckRef);
  const list = await selectCards(d, sel);
  const ids = list.filter((c) => c.deckId !== deck.id).map((c) => c.id);
  const moved = await bulkUpdate(d, ids, { deckId: deck.id });
  return { deck: { id: deck.id, name: deck.name }, moved, already_there: list.length - ids.length };
}

export async function suspendCards(d: Db, sel: CardSelector) {
  const list = await selectCards(d, sel);
  const ids = list.filter((c) => c.queue !== "suspended").map((c) => c.id);
  return { suspended: await bulkUpdate(d, ids, { queue: "suspended", buriedUntilDay: null }), already_suspended: list.length - ids.length };
}

export async function unsuspendCards(d: Db, sel: CardSelector) {
  const list = await selectCards(d, sel);
  const ids = list.filter((c) => c.queue === "suspended").map((c) => c.id);
  return { unsuspended: await bulkUpdate(d, ids, { queue: sql.raw(QUEUE_FOR_TYPE_SQL) }, eq(cards.queue, "suspended")), not_suspended: list.length - ids.length };
}

/** Manual history row (rating 0), as Anki writes for Forget / Set due date. History is only ever appended to.
 *  Written only if the preceding version-checked card update changed the row (`changes()` in the same batch). */
function manualReview(d: Db, before: CardRow, after: CardRow, now: number, extra?: { before?: object; after?: object }) {
  return d.insert(reviews).select(
    selectRow(
      reviews,
      {
        id: ulid(),
        cardId: before.id,
        kind: "manual",
        rating: 0,
        reviewedAt: now,
        durationMs: 0,
        intervalDays: after.intervalDays,
        lastIntervalDays: before.intervalDays,
        factor: 0,
        stateBeforeJson: JSON.stringify({ card: before, ...extra?.before }),
        stateAfterJson: JSON.stringify({ card: after, ...extra?.after }),
        source: "mcp",
        ankiRevlogId: null,
      },
      sql`changes() = 1`,
    ),
  );
}

/** Version-checked card updates in one batch, each optionally followed by its manual history row.
 *  Returns ids of cards that changed concurrently and were skipped. */
async function applyVersioned(d: Db, pairs: [CardRow, CardRow][], now: number, history: boolean) {
  const per = history ? 2 : 1;
  const stmts = pairs.flatMap(([before, after]) => {
    const update = d.update(cards).set(after).where(and(eq(cards.id, before.id), eq(cards.version, before.version)));
    return history ? [update, manualReview(d, before, after, now)] : [update];
  });
  if (!stmts.length) return [];
  const res = (await d.batch(stmts as unknown as Parameters<typeof d.batch>[0])) as unknown as { meta: { changes: number } }[];
  return pairs.filter((_, i) => res[per * i].meta.changes !== 1).map(([c]) => c.id);
}

/** Applies card updates with their history rows; returns ids of cards that changed concurrently and were skipped. */
export const applyManual = (d: Db, pairs: [CardRow, CardRow][], now: number) => applyVersioned(d, pairs, now, true);

/** Back to new at the end of each deck's new queue; memory state cleared, review history kept. */
export async function forgetCards(d: Db, sel: CardSelector, resetCounts = false, now = Date.now()) {
  const list = await selectCards(d, sel);
  const maxPos = new Map(
    (await d.all<{ deck_id: string; pos: number | null }>(sql`SELECT deck_id, MAX(new_position) AS pos FROM cards GROUP BY deck_id`)).map((r) => [
      r.deck_id,
      r.pos ?? 0,
    ]),
  );
  const pairs = list.map((c): [CardRow, CardRow] => {
    const pos = (maxPos.get(c.deckId) ?? 0) + 1;
    maxPos.set(c.deckId, pos);
    return [
      c,
      {
        ...c,
        type: "new",
        queue: c.queue === "suspended" ? "suspended" : "new",
        dueDay: null,
        dueAt: null,
        newPosition: pos,
        step: 0,
        intervalDays: 0,
        stability: null,
        difficulty: null,
        buriedUntilDay: null,
        reps: resetCounts ? 0 : c.reps,
        lapses: resetCounts ? 0 : c.lapses,
        version: c.version + 1,
        updatedAt: now,
      },
    ];
  });
  const conflicts = await applyManual(d, pairs, now);
  return {
    forgotten: pairs.filter(([c]) => !conflicts.includes(c.id)).map(([, a]) => ({ card_id: a.id, deck_id: a.deckId, new_position: a.newPosition })),
    ...(conflicts.length ? { changed_concurrently_retry: conflicts } : {}),
  };
}

/** The selected cards in the order the caller gave them: card_ids first, then each note's cards. */
export async function selectCardsInOrder(d: Db, sel: CardSelector): Promise<CardRow[]> {
  const list = await selectCards(d, sel);
  const byId = new Map(list.map((c) => [c.id, c]));
  const out = new Map<string, CardRow>();
  for (const id of sel.card_ids ?? []) out.set(id, byId.get(id)!);
  for (const noteId of sel.note_ids ?? []) for (const c of list) if (c.noteId === noteId && !out.has(c.id)) out.set(c.id, c);
  return [...out.values()];
}

/** Reorders new cards within their deck's new queue, like Anki's Reposition: "front" puts them before every other new
 *  card, "end" after every card, in the order given (the first id is shown first). Scheduling-neutral, so no history
 *  row is written (Anki logs no review for a reposition). Cards that are not new are reported, not changed. */
export async function repositionNewCards(d: Db, sel: CardSelector, position: "front" | "end" = "front", now = Date.now()) {
  const list = await selectCardsInOrder(d, sel);
  const skipped = list.filter((c) => c.type !== "new").map((c) => ({ card_id: c.id, type: c.type }));
  const moving = list.filter((c) => c.type === "new");
  const edge = await newQueueEdge(d, position);
  const perDeck = new Map<string, number>();
  for (const c of moving) perDeck.set(c.deckId, (perDeck.get(c.deckId) ?? 0) + 1);
  const next = new Map([...perDeck].map(([deck, n]) => [deck, position === "front" ? (edge.get(deck) ?? 0) - n : (edge.get(deck) ?? 1)]));
  const pairs = moving.map((c): [CardRow, CardRow] => {
    const pos = next.get(c.deckId)!;
    next.set(c.deckId, pos + 1);
    return [c, { ...c, newPosition: pos, version: c.version + 1, updatedAt: now }];
  });
  const conflicts = await applyVersioned(d, pairs, now, false);
  return {
    repositioned: pairs.filter(([c]) => !conflicts.includes(c.id)).map(([, a]) => ({ card_id: a.id, deck_id: a.deckId, new_position: a.newPosition })),
    skipped,
    ...(conflicts.length ? { changed_concurrently_retry: conflicts } : {}),
  };
}

/** Moves review cards' due day; other card types are reported, not changed. */
export async function setDue(
  d: Db,
  s: AppSettings,
  sel: CardSelector,
  when: { days?: number; date?: string },
  resetInterval = false,
  now = Date.now(),
) {
  if ((when.days === undefined) === (when.date === undefined)) throw new HttpError(400, "Pass exactly one of days or date");
  const today = dayNumber(now, s.crtMs);
  const target = when.days !== undefined ? today + when.days : dayOfDate(when.date!, s.crtMs);
  if (target < today) throw new HttpError(400, `${when.date} is before today (${dateOfDay(today, s.crtMs)})`);
  const list = await selectCards(d, sel);
  const pairs: [CardRow, CardRow][] = [];
  const skipped: { card_id: string; type: string }[] = [];
  for (const c of list) {
    if (c.type !== "review") {
      skipped.push({ card_id: c.id, type: c.type });
      continue;
    }
    pairs.push([
      c,
      {
        ...c,
        dueDay: target,
        intervalDays: resetInterval ? Math.max(1, target - today) : c.intervalDays,
        queue: c.queue === "suspended" ? "suspended" : "review",
        buriedUntilDay: null,
        version: c.version + 1,
        updatedAt: now,
      },
    ]);
  }
  const conflicts = await applyManual(d, pairs, now);
  return {
    due_date: dateOfDay(target, s.crtMs),
    due_in_days: target - today,
    updated: pairs.length - conflicts.length,
    skipped_not_review: skipped,
    ...(conflicts.length ? { changed_concurrently_retry: conflicts } : {}),
  };
}

/** Marks cards as failed, as if the learner pressed Again on each one now: the real scheduler answer (grade 1) runs, so a new
 *  card enters learning, a review card relearning with a lapse counted (and the leech tag at the threshold), and a
 *  (re)learning card goes back to its first step, with FSRS memory, reps and last-review time as a real Again leaves
 *  them. Then each card is made due at once, ahead of every other due learning card, in the order given (the first id
 *  first): both the server queue and the reviewer's buffer show due learning cards by `due_at` ascending.
 *  Unlike a real Again, the history row is manual (rating 0, so it is not a review in stats, daily limits, retention or
 *  the 3-Agains bury) and the card is never buried. Suspended cards are skipped. */
/** Room one apply_batch reserves below the due learning cards for all its fail_cards ops, in ms (one per card): 500 ops
 *  of at most 400 ids each fit with plenty to spare. */
const BATCH_FAIL_RESERVE = 1_000_000;
/** Shared by the fail_cards ops of one apply_batch: the next due_at to hand out, so a later op's cards come after an
 *  earlier op's (the order given holds across ops) while all stay ahead of the learning cards already due. */
export type FailCursor = { next: number | null };

export async function failCards(d: Db, s: AppSettings, sel: CardSelector, now = Date.now(), cursor?: FailCursor) {
  const list = await selectCardsInOrder(d, sel);
  const skipped = list.filter((c) => c.queue === "suspended").map((c) => ({ card_id: c.id, reason: "suspended" as const }));
  const failing = list.filter((c) => c.queue !== "suspended");

  const configs = new Map(
    (await d.select({ deckId: decks.id, config: deckConfigs }).from(decks).innerJoin(deckConfigs, eq(deckConfigs.id, decks.configId))).map((r) => [
      r.deckId,
      toSchedConfig(r.config),
    ]),
  );
  const noteRows = new Map<string, { id: string; version: number; tagsJson: string; aiInstructions: string }>();
  for (const part of chunk([...new Set(failing.map((c) => c.noteId))])) {
    const rows = await d
      .select({ id: notes.id, version: notes.version, tagsJson: notes.tagsJson, aiInstructions: notes.aiInstructions })
      .from(notes)
      .where(inArray(notes.id, part));
    for (const r of rows) noteRows.set(r.id, r);
  }
  // Due before every learning card that is already due (and never later than now), one ms apart in the order given.
  // A lone call goes to the very top; inside one apply_batch the first fail_cards op reserves a block and later ops
  // continue it, so their cards follow the earlier ops' cards.
  let base: number;
  if (cursor?.next != null) base = cursor.next;
  else {
    const [{ m }] = await d.all<{ m: number | null }>(sql`SELECT MIN(due_at) AS m FROM cards WHERE queue = 'learning'`);
    base = Math.min(now, m ?? now) - (cursor ? BATCH_FAIL_RESERVE : failing.length);
  }
  if (cursor) cursor.next = base + failing.length;
  const today = dayNumber(now, s.crtMs);

  const plans = failing.map((c, i) => {
    const cfg = configs.get(c.deckId);
    if (!cfg) throw new HttpError(500, `Deck ${c.deckId} or its config is missing`);
    const outcome = answer(toSchedCard(c), 1, cfg, { now, crtMs: s.crtMs });
    const learning = outcome.card.type === "learning" || outcome.card.type === "relearning";
    const after: CardRow = {
      ...c,
      ...outcome.card,
      // With no (re)learning steps Again leaves the card in review; it is then due today.
      ...(learning ? { dueAt: base + i, dueDay: null } : { dueAt: null, dueDay: today }),
      queue: learning ? "learning" : "review",
      buriedUntilDay: null,
      version: c.version + 1,
      updatedAt: now,
    };
    const note = noteRows.get(c.noteId)!;
    const tagsBefore: string[] = JSON.parse(note.tagsJson);
    const leech = outcome.leech && !tagsBefore.includes("leech");
    return { before: c, after, note, tagsBefore, leech, held: note.aiInstructions !== "" };
  });

  const stmts = plans.flatMap(({ before, after, note, tagsBefore, leech }) => {
    const tagsAfter = leech ? [...tagsBefore, "leech"] : null;
    return [
      d.update(cards).set(after).where(and(eq(cards.id, before.id), eq(cards.version, before.version))),
      manualReview(d, before, after, now, { before: { tags: tagsBefore }, after: { op: "fail", ...(tagsAfter ? { tags: tagsAfter } : {}) } }),
      ...(tagsAfter
        ? [
            d
              .update(notes)
              .set({ tagsJson: JSON.stringify(tagsAfter), updatedAt: now, version: note.version + 1 })
              .where(and(eq(notes.id, note.id), eq(notes.version, note.version), sql`changes() = 1`)),
          ]
        : []),
    ];
  });
  const res = stmts.length ? ((await d.batch(stmts as unknown as Parameters<typeof d.batch>[0])) as unknown as { meta: { changes: number } }[]) : [];
  const conflicts: string[] = [];
  let at = 0;
  for (const p of plans) {
    if (res[at].meta.changes !== 1) conflicts.push(p.before.id);
    at += p.leech ? 3 : 2;
  }
  const done = plans.filter((p) => !conflicts.includes(p.before.id));
  const held = done.filter((p) => p.held).map((p) => p.after.id);
  const leeches = done.filter((p) => p.leech).map((p) => p.after.id);
  return {
    failed: done.map(({ before, after }) => ({
      card_id: after.id,
      deck_id: after.deckId,
      was: before.type,
      type: after.type,
      queue: after.queue,
      due_at: after.dueAt,
      lapses: after.lapses,
    })),
    skipped,
    ...(held.length ? { held_for_ai: held, held_note: "These cards' notes have ai_instructions, so they stay out of review until update_note clears them." } : {}),
    ...(leeches.length ? { leech: leeches } : {}),
    ...(conflicts.length ? { changed_concurrently_retry: conflicts } : {}),
  };
}
