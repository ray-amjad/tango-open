import sanitizeHtml from "sanitize-html";
import { and, desc, eq, inArray, isNull, like, ne, or, sql, type SQL } from "drizzle-orm";
import { ulid } from "ulid";
import { cards, decks, media, notes, pitchDict } from "@/db/schema";
import { MEDIA_PATH, mediaUrl, type NoteView } from "@/lib/contract";
import { makePitch, normalizeReading, normalizeWord, type PitchData } from "@/lib/pitch";
import { clampTo, HttpError, type IntRange } from "./errors";
import type { Db } from "./env";
import { newQueueEdge, selectRow, type CardRow, type NoteRow } from "./sql";
import { checkMedia } from "./media";


// Yomitan definitions and pitch graphs are HTML + inline SVG, so SVG elements
// and case-sensitive attributes (viewBox) must survive.
const SVG_TAGS = ["svg", "g", "path", "circle", "rect", "line", "polyline", "polygon", "text", "tspan"];
const SVG_ATTRS = ["viewBox", "width", "height", "d", "cx", "cy", "r", "x", "y", "x1", "y1", "x2", "y2", "dx", "dy", "fill", "stroke", "stroke-width", "points", "transform", "xmlns", "font-size", "text-anchor", "class", "style"];

const ALLOWED_TAGS = [
  ...sanitizeHtml.defaults.allowedTags,
  "img", "span", "div", "ruby", "rt", "rp", "font", "u", "s", "sub", "sup", "br", "details", "summary",
  ...SVG_TAGS,
];
// Dropped together with their content (as nh3's clean_content_tags in import/common.py).
export const CONTENT_TAGS = ["script", "style", "iframe", "object", "embed", "template", "noscript", "textarea", "title",
  "xmp", "noembed", "noframes", "plaintext", "math", "select", "option"];

const SANITIZE: sanitizeHtml.IOptions = {
  allowedTags: ALLOWED_TAGS,
  nonTextTags: CONTENT_TAGS,
  allowedAttributes: {
    "*": ["class", "style", "lang", "title", "data-*"],
    a: ["href", "target", "rel"],
    img: ["src", "alt", "width", "height"],
    font: ["color"],
    ...Object.fromEntries(SVG_TAGS.map((t) => [t, SVG_ATTRS])),
  },
  allowedSchemes: ["https", "http"],
  // Images only from our own /m/ (relative URLs), so a note cannot load third-party trackers.
  allowedSchemesByTag: { img: [] },
  allowProtocolRelative: false,
  transformTags: { a: sanitizeHtml.simpleTransform("a", { target: "_blank", rel: "noopener noreferrer" }) },
  parser: { lowerCaseAttributeNames: false, lowerCaseTags: false },
};

const KEEP_TOKENS = new Set([...ALLOWED_TAGS, ...CONTENT_TAGS].map((t) => t.toLowerCase()));
const TAG_TOKEN = /<\/?([A-Za-z][\p{L}\p{N}_:-]*)(?:\s[^<>]*)?\/?>/gu;

/** Yomitan glosses contain pseudo-tags like `<in>midsummer` or `<to fly>`; a browser shows the text after them.
 *  Remove just the tag token, as the import did (import/common.py _drop_unknown_tag_tokens). */
export const dropUnknownTagTokens = (html: string) =>
  html.replace(TAG_TOKEN, (tok, name: string) => (KEEP_TOKENS.has(name.toLowerCase()) ? tok : ""));

// Bare uploaded keys in src attributes become served URLs.
const BARE_SRC = /(\ssrc\s*=\s*["']?)(media\/[A-Za-z0-9._-]+)/gi;

export const sanitize = (html: string) =>
  !html || !html.includes("<") ? (html ?? "") : sanitizeHtml(dropUnknownTagTokens(html).replace(BARE_SRC, `$1${MEDIA_PATH}$2`), SANITIZE);


const HTML_REF = new RegExp(`(?:${MEDIA_PATH}|\\[sound:)(media/[A-Za-z0-9._-]+)`, "g");

/** A note's media key fields (API name → column). An empty value clears the field. */
export const MEDIA_KEY_FIELDS = { sentence_audio_key: "sentenceAudioKey", explanation_audio_key: "explanationAudioKey", picture_key: "pictureKey" } as const;

/** The media keys an HTML field references: /m/ URLs and [sound:] tags. */
export const htmlMediaKeys = (html: string): string[] => [...html.matchAll(HTML_REF)].map((m) => m[1]);

/** Every media key a note references: the key fields plus /m/ URLs and [sound:] tags in its HTML. */
export function noteMediaKeys(n: Partial<typeof notes.$inferSelect>): Set<string> {
  const keys = new Set<string>();
  for (const col of Object.values(MEDIA_KEY_FIELDS)) if (n[col]) keys.add(n[col]);
  for (const html of [n.sentence, n.explanation, n.definition, n.previousVersions]) for (const k of htmlMediaKeys(html ?? "")) keys.add(k);
  return keys;
}

/** Validates keys newly referenced by a note and returns statements adjusting ref counts (one per referencing note).
 *  With `guard`, each statement applies only while the note is still at that version, so a batch that also holds
 *  the note's version-checked update (placed after these) adjusts nothing when that update loses a race. */
export async function mediaRefStmts(d: Db, before: Set<string>, after: Set<string>, guard?: { id: string; version: number } | SQL) {
  const added = [...after].filter((k) => !before.has(k));
  const removed = [...before].filter((k) => !after.has(k));
  const rows = [];
  for (const k of added) rows.push(await checkMedia(d, k));
  const live = !guard ? sql`1` : "id" in guard ? sql`EXISTS (SELECT 1 FROM notes WHERE id = ${guard.id} AND version = ${guard.version})` : guard;
  return [
    ...rows.map((r) =>
      d
        .insert(media)
        .select(selectRow(media, { ...r, originalName: r.originalName ?? null, refCount: 1 }, live))
        .onConflictDoUpdate({ target: media.key, set: { refCount: sql`${media.refCount} + 1` } }),
    ),
    ...removed.map((k) => d.update(media).set({ refCount: sql`MAX(0, ${media.refCount} - 1)` }).where(and(eq(media.key, k), live))),
  ];
}

export async function lookupPitch(d: Db, word: string, reading: string): Promise<PitchData | null> {
  const w = normalizeWord(word);
  const r = normalizeReading(reading || word);
  const rows = await d
    .select()
    .from(pitchDict)
    .where(or(and(eq(pitchDict.word, w), eq(pitchDict.reading, r)), and(eq(pitchDict.word, r), eq(pitchDict.reading, ""))));
  const rank = (s: string) => ["kanjium", "nhk", "wadoku"].indexOf(s);
  const best = rows.sort((a, b) => rank(a.source) - rank(b.source))[0];
  if (!best) return null;
  try {
    return makePitch(r, JSON.parse(best.accentsJson), best.source);
  } catch {
    return null;
  }
}

export type NoteFields = {
  word_form: string;
  reading: string;
  sentence: string;
  explanation?: string;
  english?: string;
  sentence_audio_key?: string | null;
  explanation_audio_key?: string | null;
  picture_key?: string | null;
  picture_text?: string;
  source_url?: string;
  frequency?: string;
  ai_instructions?: string;
  previous_versions?: string;
  tags?: string[];
};

/** Fields stored as sanitised HTML. */
const HTML_FIELDS = new Set(["sentence", "explanation", "english", "previous_versions"]);
const TEXT_FIELDS = {
  word_form: "wordForm",
  reading: "reading",
  sentence: "sentence",
  explanation: "explanation",
  english: "english",
  picture_text: "pictureText",
  source_url: "sourceUrl",
  frequency: "frequencyAddon",
  ai_instructions: "aiInstructions",
  previous_versions: "previousVersions",
} as const;

/** Update fields that change what the learner sees on the card. Passing any of them (pitch_accents included, null too) fixes
 *  the note, so a pending note for the AI is cleared and a held card returns to review. */
export const SHOWN_FIELDS = [
  "word_form", "reading", "sentence", "explanation", "english",
  "sentence_audio_key", "explanation_audio_key", "picture_key", "picture_text", "pitch_accents",
] as const;
/** Update fields that are bookkeeping, not a fix of what the learner reviews: bulk tagging, archiving the old sentence into
 *  previous_versions before a rewrite, a frequency backfill or a source_url correction must not release a held card
 *  or erase the learner's instruction. */
export const BOOKKEEPING_FIELDS = ["tags", "previous_versions", "frequency", "source_url"] as const;

/** True when an update fixes a shown field without saying what ai_instructions should be. An explicit ai_instructions
 *  (even "") always wins. The test is "the field was passed", not "the value changed". One rule for every caller of
 *  updateNote: MCP update_note (and its apply_batch op) and the web PATCH /api/notes/:id. */
export const releasesHold = (f: Record<string, unknown>) =>
  f.ai_instructions === undefined && SHOWN_FIELDS.some((k) => f[k] !== undefined);

export async function findDuplicate(d: Db, word: string, reading: string, exceptId?: string) {
  return d.query.notes.findFirst({
    where: and(
      eq(notes.wordForm, normalizeWord(word)),
      eq(notes.reading, reading.trim()),
      isNull(notes.deletedAt),
      exceptId ? ne(notes.id, exceptId) : undefined,
    ),
  });
}

const pitchFor = (reading: string, accents: number[]) => {
  try {
    return makePitch(normalizeReading(reading), accents, "manual");
  } catch (e) {
    throw new HttpError(400, `pitch_accents: ${(e as Error).message} (0 = heiban, n = downstep after mora n, at most the mora count)`);
  }
};

/** A deck by id or exact name; with no ref, the first deck. */
export async function resolveDeck(d: Db, ref?: string) {
  const all = await d.select().from(decks).orderBy(decks.position);
  const deck = ref ? all.find((x) => x.id === ref || x.name === ref) : all[0];
  if (!deck) throw new HttpError(400, `No deck ${ref ?? "(default)"}; decks: ${all.map((x) => `${x.id} "${x.name}"`).join(", ") || "none"}`);
  return deck;
}

/** The deck with this exact name, made when missing (end of the deck list, with the deck_configs settings of
 *  `configFrom`, a deck id or name; by default the first deck, the main one). */
export async function ensureDeck(d: Db, name: string, configFrom?: string) {
  const all = await d.select().from(decks).orderBy(decks.position);
  const found = all.find((x) => x.name === name);
  if (found) return { deck: found, existed: true };
  if (!all.length) throw new HttpError(400, "There are no decks yet to take settings from");
  const source = await resolveDeck(d, configFrom);
  const deck = { id: ulid(), name, configId: source.configId, ankiDeckId: null, position: Math.max(...all.map((x) => x.position)) + 1 };
  await d.insert(decks).values(deck);
  return { deck, existed: false };
}

export type NewNoteFields = NoteFields & { pitch_accents?: number[]; allow_duplicate?: boolean };

/** The statements that create one note and its new card at `newPosition` in `deckId`, after the duplicate check, pitch
 *  lookup and media checks. With `guard`, every statement writes only while that condition holds when the batch runs,
 *  so a caller can make the whole create depend on a claim earlier in the same batch (Save in src/server/watch.ts). */
export async function prepareNote(d: Db, f: NewNoteFields, o: { deckId: string; newPosition: number; guard?: SQL; now?: number; noteId?: string }) {
  if (!f.word_form?.trim() || !f.sentence?.trim()) throw new HttpError(400, "word_form and sentence are required");
  if (!f.allow_duplicate) {
    const dup = await findDuplicate(d, f.word_form, f.reading ?? "");
    if (dup) throw new HttpError(409, `Duplicate of note ${dup.id} (${dup.wordForm} / ${dup.reading}); pass allow_duplicate to add anyway`);
  }
  const pitch = f.pitch_accents?.length
    ? pitchFor(f.reading || f.word_form, f.pitch_accents)
    : await lookupPitch(d, f.word_form, f.reading);

  const now = o.now ?? Date.now();
  const noteId = o.noteId ?? ulid();
  const note: NoteRow = {
    id: noteId,
    ankiNoteId: null,
    wordForm: normalizeWord(f.word_form),
    reading: f.reading?.trim() ?? "",
    sentence: sanitize(f.sentence),
    sentenceAudioKey: f.sentence_audio_key || null,
    explanationAudioKey: f.explanation_audio_key || null,
    pictureKey: f.picture_key || null,
    pictureText: f.picture_text ?? "",
    explanation: sanitize(f.explanation ?? ""),
    english: sanitize(f.english ?? ""),
    definition: "",
    pitchJson: pitch ? JSON.stringify(pitch) : null,
    pitchHtml: "",
    frequencyYomitan: "",
    frequencyAddon: f.frequency ?? "",
    sourceUrl: f.source_url ?? "",
    previousVersions: sanitize(f.previous_versions ?? ""),
    aiInstructions: f.ai_instructions ?? "",
    tagsJson: JSON.stringify(f.tags ?? []),
    version: 1,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };
  const refs = await mediaRefStmts(d, new Set(), noteMediaKeys(note), o.guard);
  const card: CardRow = {
    id: ulid(),
    ankiCardId: null,
    noteId,
    deckId: o.deckId,
    type: "new",
    queue: "new",
    dueDay: null,
    dueAt: null,
    newPosition: o.newPosition,
    step: 0,
    intervalDays: 0,
    stability: null,
    difficulty: null,
    lastReviewAt: null,
    reps: 0,
    lapses: 0,
    flag: 0,
    buriedUntilDay: null,
    version: 1,
    updatedAt: now,
  };
  const stmts = o.guard
    ? [d.insert(notes).select(selectRow(notes, note, o.guard)), d.insert(cards).select(selectRow(cards, card, o.guard)), ...refs]
    : [d.insert(notes).values(note), d.insert(cards).values(card), ...refs];
  return { noteId, cardId: card.id, deckId: o.deckId, newPosition: o.newPosition, pitch, stmts };
}

export async function createNote(d: Db, f: NewNoteFields & { deck_id?: string; queue_next?: boolean }) {
  if (!f.word_form?.trim() || !f.sentence?.trim()) throw new HttpError(400, "word_form and sentence are required");
  const deck = await resolveDeck(d, f.deck_id);
  // End of the deck's new queue, or with queue_next just before its first new card (as reposition_new_cards "front").
  const edge = (await newQueueEdge(d, f.queue_next ? "front" : "end", deck.id)).get(deck.id);
  const p = await prepareNote(d, f, { deckId: deck.id, newPosition: f.queue_next ? (edge ?? 0) - 1 : (edge ?? 1) });
  await d.batch(p.stmts as unknown as Parameters<typeof d.batch>[0]);
  return { noteId: p.noteId, cardId: p.cardId, deckId: deck.id, pitch: p.pitch };
}

export async function updateNote(
  d: Db,
  id: string,
  version: number | undefined,
  update: Partial<NoteFields> & { pitch_accents?: number[] | null; allow_duplicate?: boolean },
) {
  // Fixing a note releases its card back into review (see releasesHold).
  const f = releasesHold(update) ? { ...update, ai_instructions: "" } : update;
  const note = await liveNote(d, id);
  if (version !== undefined && note.version !== version) throw new HttpError(409, `Note ${id} is at version ${note.version}, not ${version}; re-read it`);
  const word = f.word_form !== undefined ? normalizeWord(f.word_form) : note.wordForm;
  const reading = f.reading !== undefined ? f.reading.trim() : note.reading;
  const renamed = word !== note.wordForm || reading !== note.reading;
  if (renamed && !f.allow_duplicate) {
    const dup = await findDuplicate(d, word, reading, id);
    if (dup) throw new HttpError(409, `Duplicate of note ${dup.id} (${dup.wordForm} / ${dup.reading}); pass allow_duplicate to save anyway`);
  }

  const set: Partial<typeof notes.$inferInsert> = { version: note.version + 1, updatedAt: Date.now() };
  for (const [k, col] of Object.entries(TEXT_FIELDS)) {
    const v = f[k as keyof typeof TEXT_FIELDS];
    if (v === undefined) continue;
    (set as Record<string, unknown>)[col] = HTML_FIELDS.has(k) ? sanitize(v) : k === "word_form" ? word : k === "reading" ? reading : v;
  }
  for (const [k, col] of Object.entries(MEDIA_KEY_FIELDS)) {
    const v = f[k as keyof typeof MEDIA_KEY_FIELDS];
    if (v !== undefined) set[col] = v || null;
  }
  if (f.tags) set.tagsJson = JSON.stringify(f.tags);
  if (f.pitch_accents === null) set.pitchJson = null;
  else if (f.pitch_accents?.length) set.pitchJson = JSON.stringify(pitchFor(reading || word, f.pitch_accents));
  else if (renamed) {
    // The stored pitch's morae belong to the old reading: look it up again, else re-derive the old accents, else drop it.
    const old = note.pitchJson ? (JSON.parse(note.pitchJson) as PitchData).accents : [];
    let p = await lookupPitch(d, word, reading);
    if (!p && old.length) {
      try {
        p = pitchFor(reading || word, old);
      } catch {
        p = null;
      }
    }
    set.pitchJson = p ? JSON.stringify(p) : null;
  }

  const refs = await mediaRefStmts(d, noteMediaKeys(note), noteMediaKeys({ ...note, ...set }), { id, version: note.version });
  const res = await d.batch([
    ...refs,
    d.update(notes).set(set).where(and(eq(notes.id, id), eq(notes.version, note.version))).returning(),
  ] as unknown as Parameters<typeof d.batch>[0]);
  const updated = res[res.length - 1] as NoteRow[];
  if (!updated.length) throw new HttpError(409, `Note ${id} changed while saving; re-read it`);
  return updated[0];
}

/** A note that exists and is not deleted, else a 404. */
export async function liveNote(d: Db, id: string): Promise<NoteRow> {
  const note = await d.query.notes.findFirst({ where: eq(notes.id, id) });
  if (!note || note.deletedAt) throw new HttpError(404, `No note ${id}`);
  return note;
}

/** A live note with its card (one note = one card). */
export async function noteWithCard(d: Db, id: string) {
  const [note, card] = await Promise.all([liveNote(d, id), d.query.cards.findFirst({ where: eq(cards.noteId, id) })]);
  return { note, card };
}

export async function softDeleteNote(d: Db, id: string) {
  const note = await liveNote(d, id);
  const now = Date.now();
  await d.batch([
    d.update(notes).set({ deletedAt: now, updatedAt: now, version: note.version + 1 }).where(eq(notes.id, id)),
    d.update(cards).set({ queue: "suspended", buriedUntilDay: null, updatedAt: now, version: sql`${cards.version} + 1` }).where(eq(cards.noteId, id)),
  ]);
}

export const SEARCH_LIMIT: IntRange = { min: 1, max: 200, default: 50 };

export async function searchNotes(
  d: Db,
  opts: { query?: string; tag?: string; deckId?: string; hasAiInstructions?: boolean; flag?: number; limit?: number; offset?: number },
) {
  const conds = [isNull(notes.deletedAt)];
  if (opts.query) {
    const q = `%${opts.query.replace(/[%_]/g, "")}%`;
    conds.push(or(like(notes.wordForm, q), like(notes.reading, q), like(notes.sentence, q))!);
  }
  if (opts.tag) conds.push(like(notes.tagsJson, `%"${opts.tag.replace(/[%_"]/g, "")}"%`));
  if (opts.hasAiInstructions !== undefined) conds.push(opts.hasAiInstructions ? ne(notes.aiInstructions, "") : eq(notes.aiInstructions, ""));
  if (opts.flag !== undefined) conds.push(eq(cards.flag, opts.flag));
  if (opts.deckId) conds.push(inArray(notes.id, d.select({ id: cards.noteId }).from(cards).where(eq(cards.deckId, opts.deckId))));
  const rows = await d
    .select({ note: notes, card: cards })
    .from(notes)
    .innerJoin(cards, eq(cards.noteId, notes.id))
    .where(and(...conds))
    .orderBy(desc(notes.createdAt))
    .limit(clampTo(SEARCH_LIMIT, opts.limit))
    .offset(opts.offset ?? 0);
  return rows;
}

/** What the review screen and the MCP return for a note. */
export function noteView(n: Omit<NoteRow, "definition" | "previousVersions">): NoteView {
  return {
    id: n.id,
    version: n.version,
    wordForm: n.wordForm,
    reading: n.reading,
    sentenceHtml: n.sentence,
    explanationHtml: n.explanation,
    englishHtml: n.english,
    pitch: n.pitchJson ? (JSON.parse(n.pitchJson) as PitchData) : null,
    pitchHtml: n.pitchHtml,
    pictureUrl: mediaUrl(n.pictureKey),
    pictureText: n.pictureText,
    sentenceAudioUrl: mediaUrl(n.sentenceAudioKey),
    explanationAudioUrl: mediaUrl(n.explanationAudioKey),
    sourceUrl: n.sourceUrl,
    aiInstructions: n.aiInstructions,
    tags: JSON.parse(n.tagsJson) as string[],
  };
}
