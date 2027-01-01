import { and, asc, eq, gt, inArray, isNull } from "drizzle-orm";
import { ulid } from "ulid";
import { cards, decks, notes } from "@/db/schema";
import { errorMessage, HttpError } from "./errors";
import { selectCards, type CardSelector } from "./cards";
import { env, type Db } from "./env";
import { chunk } from "./sql";
import { BATCH_KEY, MAX_MEDIA_BYTES, MEDIA_EXT, presignGet } from "./media";
import { MEDIA_KEY_FIELDS, resolveDeck } from "./notes";
import { loadSettings } from "./study";
import { dayNumber } from "@/lib/time";

// Bulk access for agents that run outside the server (the sentence-mining skill). Through a gateway every tool call
// can need a human approval and every result lands in the agent's context, so a whole-collection read or a 50-card
// write can't be 50 calls. Both go through R2 instead: the server writes a snapshot and hands back a presigned GET;
// the agent PUTs a batch file and applies it with one call.

const PAGE = 1000;
const MAX_BATCH_OPS = 500;
const MAX_BATCH_BYTES = 64 * 1024 * 1024;
const KEEP_MS = 24 * 3600_000;

/** Server-written objects (snapshots, batch results) older than a day; runs before every new write. */
async function pruneOld(prefix: string, now: number) {
  const { MEDIA } = env();
  const old: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await MEDIA.list({ prefix, cursor });
    for (const o of page.objects) if (now - o.uploaded.getTime() > KEEP_MS) old.push(o.key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  if (old.length) await MEDIA.delete(old);
}

/** Every live note with its card, written to R2 as one JSON file. `lean` drops the long HTML fields. */
export async function exportSnapshot(d: Db, opts: { deck?: string; lean: boolean }, now = Date.now()) {
  const deckId = opts.deck ? (await resolveDeck(d, opts.deck)).id : undefined;
  const deckNames = new Map((await d.select({ id: decks.id, name: decks.name }).from(decks)).map((r) => [r.id, r.name]));
  const rows: unknown[] = [];
  let after = "";
  for (;;) {
    const page = await d
      .select({ note: notes, card: cards })
      .from(notes)
      .innerJoin(cards, eq(cards.noteId, notes.id))
      .where(and(isNull(notes.deletedAt), gt(notes.id, after), deckId ? eq(cards.deckId, deckId) : undefined))
      .orderBy(asc(notes.id))
      .limit(PAGE);
    for (const { note: n, card: c } of page) {
      rows.push({
        id: n.id,
        version: n.version,
        word_form: n.wordForm,
        reading: n.reading,
        sentence: n.sentence,
        ...(opts.lean ? {} : { explanation: n.explanation, english: n.english, previous_versions: n.previousVersions }),
        has_explanation: n.explanation.trim() !== "",
        sentence_audio_key: n.sentenceAudioKey,
        explanation_audio_key: n.explanationAudioKey,
        picture_key: n.pictureKey,
        picture_text: n.pictureText,
        source_url: n.sourceUrl,
        frequency: n.frequencyAddon,
        ai_instructions: n.aiInstructions,
        tags: JSON.parse(n.tagsJson) as string[],
        created_at: new Date(n.createdAt).toISOString(),
        updated_at: new Date(n.updatedAt).toISOString(),
        card: {
          id: c.id,
          deck_id: c.deckId,
          deck: deckNames.get(c.deckId) ?? null,
          type: c.type,
          queue: c.queue,
          due_day: c.dueDay,
          new_position: c.newPosition,
          interval_days: c.intervalDays,
          reps: c.reps,
          lapses: c.lapses,
          flag: c.flag,
        },
      });
    }
    if (page.length < PAGE) break;
    after = page[page.length - 1].note.id;
  }
  await pruneOld("exports/", now);
  const key = `exports/${ulid(now)}.json`;
  // due_day is a day number since the collection's creation; today_day lets a reader compare against it.
  const todayDay = dayNumber(now, (await loadSettings(d)).crtMs);
  const body = JSON.stringify({ exported_at: new Date(now).toISOString(), today_day: todayDay, lean: opts.lean, deck_id: deckId ?? null, notes: rows });
  await env().MEDIA.put(key, body, { httpMetadata: { contentType: "application/json" } });
  return { key, notes: rows.length, today_day: todayDay, bytes: body.length, ...(await presignGet(key)) };
}

/** Sets the flag (0 clears, 1–7 the Anki colours) on the selected cards. */
export async function setFlag(d: Db, sel: CardSelector, flag: number) {
  const ids = (await selectCards(d, sel)).map((c) => c.id);
  for (const part of chunk(ids)) {
    await d.update(cards).set({ flag, updatedAt: Date.now() }).where(inArray(cards.id, part));
  }
  return { flagged: ids.length, flag };
}

export type BatchOp = { op: string; args?: Record<string, unknown> };
type BatchMedia = Record<string, { content_type?: string; data_base64?: string }>;
const MEDIA_FIELDS = Object.keys(MEDIA_KEY_FIELDS) as (keyof typeof MEDIA_KEY_FIELDS)[];

/** Inline media: {"media": {"a1": {content_type, data_base64}}} and "@a1" in a media key field. Each entry gets an
 *  issued media/<ULID>.<ext> key up front so the ops validate; the bytes are written to R2 only when applying. */
function planMedia(media: BatchMedia | undefined, now: number) {
  const keys = new Map<string, string>();
  const bad: string[] = [];
  for (const [name, m] of Object.entries(media ?? {})) {
    const ext = m?.content_type ? MEDIA_EXT[m.content_type] : undefined;
    if (!ext) bad.push(`media ${name}: content_type must be one of ${Object.keys(MEDIA_EXT).join(", ")}`);
    else if (typeof m.data_base64 !== "string" || !m.data_base64) bad.push(`media ${name}: data_base64 is missing`);
    else if (Math.floor((m.data_base64.length * 3) / 4) > MAX_MEDIA_BYTES) bad.push(`media ${name}: larger than ${MAX_MEDIA_BYTES} bytes`);
    else keys.set(name, `media/${ulid(now)}.${ext}`);
  }
  return { keys, bad };
}

function substituteMedia(args: Record<string, unknown>, keys: Map<string, string>) {
  const out = { ...args };
  for (const f of MEDIA_FIELDS) {
    const v = out[f];
    if (typeof v === "string" && v.startsWith("@")) {
      const key = keys.get(v.slice(1));
      if (!key) throw new HttpError(400, `${f}: ${v} is not in this batch's media`);
      out[f] = key;
    }
  }
  return out;
}
type OpResult = { i: number; op: string; ok: true; result: unknown } | { i: number; op: string; ok: false; error: string };

/** "$3" in an id field means "the note (or card) op 3 created", so one batch can create and then queue. */
function resolveRefs(args: Record<string, unknown>, results: OpResult[]) {
  const ref = (v: unknown, want: "note_id" | "card_id") => {
    const m = typeof v === "string" ? /^\$(\d+)$/.exec(v) : null;
    if (!m) return v;
    const r = results[Number(m[1])];
    if (!r) throw new HttpError(400, `${v} refers to a later or missing op`);
    if (!r.ok) throw new HttpError(400, `${v} refers to op ${m[1]}, which failed`);
    const id = (r.result as Record<string, unknown>)[want];
    if (typeof id !== "string") throw new HttpError(400, `${v}: op ${m[1]} (${r.op}) did not create a note`);
    return id;
  };
  const out = { ...args };
  if ("id" in out) out.id = ref(out.id, "note_id");
  if (Array.isArray(out.note_ids)) out.note_ids = out.note_ids.map((v) => ref(v, "note_id"));
  if (Array.isArray(out.card_ids)) out.card_ids = out.card_ids.map((v) => ref(v, "card_id"));
  return out;
}

/** Reads an uploaded batch, validates every op, and (unless dry_run) applies them in order, continuing past
 *  failures. The input is deleted once applied, so the same file can't be applied twice. */
export async function applyBatch(
  key: string,
  dryRun: boolean,
  ops: Record<string, { validate: (args: unknown) => { success: true; data: unknown } | { success: false; error: { message: string } }; run: (args: unknown) => Promise<unknown> }>,
  log: (op: string, args: unknown, summary: string) => Promise<void>,
  now = Date.now(),
) {
  if (!BATCH_KEY.test(key)) throw new HttpError(400, `Bad batch key ${key}; upload the JSON via create_upload_urls (content_type application/json)`);
  const { MEDIA } = env();
  const obj = await MEDIA.get(key);
  if (!obj) throw new HttpError(404, `Batch ${key} not found: not uploaded yet, expired, or already applied`);
  if (obj.size > MAX_BATCH_BYTES) throw new HttpError(400, `Batch ${key} is ${obj.size} bytes; split it below ${MAX_BATCH_BYTES}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await obj.text());
  } catch {
    throw new HttpError(400, `Batch ${key} is not valid JSON`);
  }
  const list = (Array.isArray(parsed) ? parsed : (parsed as { ops?: unknown })?.ops) as BatchOp[] | undefined;
  const media = Array.isArray(parsed) ? undefined : (parsed as { media?: BatchMedia })?.media;
  if (!Array.isArray(list) || !list.length) throw new HttpError(400, 'A batch is {"ops": [{"op": "create_note", "args": {...}}, ...]} with at least one op');
  if (list.length > MAX_BATCH_OPS) throw new HttpError(400, `A batch holds at most ${MAX_BATCH_OPS} ops; split it`);

  // Validate everything up front ($refs can't be resolved yet, so they get a placeholder id of the right shape).
  const { keys, bad } = planMedia(media, now);
  const invalid: { i: number; op: string; error: string }[] = bad.map((error) => ({ i: -1, op: "media", error }));
  list.forEach((o, i) => {
    const def = ops[o?.op];
    if (!def) return invalid.push({ i, op: String(o?.op), error: `Unknown op; use one of ${Object.keys(ops).join(", ")}` });
    try {
      const probe = JSON.parse(JSON.stringify(substituteMedia(o.args ?? {}, keys)).replace(/"\$\d+"/g, '"ref"'));
      const v = def.validate(probe);
      if (!v.success) invalid.push({ i, op: o.op, error: v.error.message.slice(0, 500) });
    } catch (e) {
      invalid.push({ i, op: o.op, error: (e as Error).message });
    }
  });
  if (dryRun || invalid.length) {
    return { key, applied: false, ops: list.length, invalid, ...(invalid.length ? { note: "Nothing was applied. Fix the listed ops and upload again." } : {}) };
  }

  // Media first (in parallel), so create_note/update_note find the objects when they HEAD them.
  await Promise.all(
    [...keys].map(([name, key]) => {
      const m = media![name];
      return MEDIA.put(key, Buffer.from(m.data_base64!, "base64"), { httpMetadata: { contentType: m.content_type! } });
    }),
  );
  const results: OpResult[] = [];
  for (const [i, o] of list.entries()) {
    try {
      const args = resolveRefs(substituteMedia(o.args ?? {}, keys), results);
      const v = ops[o.op].validate(args);
      if (!v.success) throw new HttpError(400, v.error.message.slice(0, 500));
      const result = await ops[o.op].run(v.data);
      results.push({ i, op: o.op, ok: true, result });
      await log(`apply_batch:${o.op}`, args, JSON.stringify(result));
    } catch (e) {
      const msg = errorMessage(e);
      results.push({ i, op: o.op, ok: false, error: msg });
      await log(`apply_batch:${o.op}`, o.args ?? {}, `error: ${msg}`);
    }
  }
  await MEDIA.delete(key);
  await pruneOld("batch-results/", now);
  const resultKey = `batch-results/${ulid(now)}.json`;
  await MEDIA.put(resultKey, JSON.stringify({ key, results }), { httpMetadata: { contentType: "application/json" } });
  const failed = results.filter((r) => !r.ok) as Extract<OpResult, { ok: false }>[];
  const created = results.flatMap((r) => {
    const res = r.ok ? (r.result as Record<string, unknown>) : null;
    return res && typeof res.note_id === "string" ? [{ i: r.i, note_id: res.note_id, card_id: res.card_id }] : [];
  });
  return {
    key,
    applied: true,
    ops: list.length,
    media_uploaded: keys.size,
    succeeded: results.length - failed.length,
    failed: failed.slice(0, 50).map(({ i, op, error }) => ({ i, op, error })),
    ...(created.length <= 100 ? { created } : { created_count: created.length, note: "created ids are in the results file" }),
    results_key: resultKey,
    results: await presignGet(resultKey),
  };
}
