import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CRT, startD1, type D1Proxy } from "./support/d1";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ulid } from "ulid";
import { z } from "zod";
import { db } from "@/server/env";
import { buildMcpServer, SHAPES } from "@/server/mcp";

// delete_unreferenced_media against an in-memory D1 + R2 (wrangler's platform proxy, nothing persisted).
const DAY = 86_400_000;
const now = Date.now();
const old = now - 30 * DAY;

let proxy: D1Proxy;
let client: Client;

async function call<T = Record<string, unknown>>(name: string, args: Record<string, unknown>): Promise<T> {
  const r = await client.callTool({ name, arguments: args });
  const text = (r.content as { text: string }[])[0].text;
  if (r.isError) throw new Error(text);
  return JSON.parse(text) as T;
}
const sql = <T = Record<string, unknown>>(q: string, ...binds: unknown[]) =>
  proxy.env.DB.prepare(q).bind(...binds).all<T>().then((r) => r.results);
const rowExists = async (key: string) => (await sql("SELECT key FROM media WHERE key = ?", key)).length === 1;
const fileExists = async (key: string) => (await proxy.env.MEDIA.head(key)) !== null;

const k = (ext = "mp3") => `media/${ulid()}.${ext}`;
const keys = {
  orphan: k(), // ref 0, old, used by nothing: the one to delete
  orphan2: k(), // same, younger than orphan (still older than 7 days)
  young: k(), // ref 0, unused, but created yesterday
  counted: k(), // ref 2, unused: ref_count > 0 is never a candidate
  column: k(), // ref 0 (a miscount) but a live note's sentence_audio_key
  sound: k(), // ref 0 but a [sound:] tag in a live note's sentence HTML
  img: k("png"), // ref 0 but an /m/ image in a note's english (a field noteMediaKeys doesn't read)
  deleted: k("png"), // ref 0 but the picture of a soft-deleted note
  staged: k(), // ref 0 but a staged 見る card's payload
  thumb: k("jpg"), // ref 0 but a 見る video's thumbnail
};
const rec = `rec/${ulid()}.webm`; // a row-less prefix the tool must never touch, even with a media row
const batch = `batches/${ulid()}.json`; // an R2 object with no row: out of scope

beforeAll(async () => {
  proxy = await startD1();
  const DB = proxy.env.DB;
  const row = (key: string, ref: number, created: number, bytes = 1000) =>
    DB.prepare("INSERT INTO media (key, sha256, content_type, bytes, ref_count, created_at) VALUES (?, '', 'audio/mpeg', ?, ?, ?)").bind(key, bytes, ref, created);
  const help = JSON.stringify({ segments: [] });
  await DB.batch([
    DB.prepare("INSERT INTO settings VALUES ('crt_ms', ?)").bind(String(CRT)),
    row(keys.orphan, 0, old, 1234),
    row(keys.orphan2, 0, old + DAY, 10),
    row(keys.young, 0, now - DAY),
    row(keys.counted, 2, old),
    row(keys.column, 0, old),
    row(keys.sound, 0, old),
    row(keys.img, 0, old),
    row(keys.deleted, 0, old),
    row(keys.staged, 0, old),
    row(keys.thumb, 0, old),
    row(rec, 0, old),
    DB.prepare("INSERT INTO notes (id, word_form, reading, sentence, sentence_audio_key, created_at, updated_at) VALUES ('n_col','列','れつ','x',?,?,?)").bind(keys.column, now, now),
    DB.prepare("INSERT INTO notes (id, word_form, reading, sentence, created_at, updated_at) VALUES ('n_sound','音','おと',?,?,?)").bind(`<b>音</b>だ[sound:${keys.sound}]`, now, now),
    DB.prepare("INSERT INTO notes (id, word_form, reading, sentence, english, created_at, updated_at) VALUES ('n_img','絵','え','x',?,?,?)").bind(`<img src="/m/${keys.img}" />`, now, now),
    DB.prepare("INSERT INTO notes (id, word_form, reading, sentence, picture_key, created_at, updated_at, deleted_at) VALUES ('n_del','消','けし','x',?,?,?,?)").bind(keys.deleted, now, now, now),
    DB.prepare(
      "INSERT INTO videos (id, youtube_id, title, duration_s, difficulty, video_key, thumb_key, help_json, transcript_json, created_at, updated_at) VALUES ('v_1','yt_abcdef','t',60,'easy','video/yt_abcdef/x.mp4',?,?,'{\"cues\":[]}',?,?)",
    ).bind(keys.thumb, help, now, now),
    DB.prepare("INSERT INTO video_cards (id, video_id, position, word_form, payload_json, state, created_at, updated_at) VALUES ('vc_1','v_1',0,'段',?,'staged',?,?)").bind(
      JSON.stringify({ word_form: "段", sentence: "x", sentence_audio_key: keys.staged }),
      now,
      now,
    ),
  ]);
  for (const key of [...Object.values(keys), rec, batch]) await proxy.env.MEDIA.put(key, "x");
  const server = buildMcpServer(db);
  client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
}, 60_000);

afterAll(async () => {
  await client?.close();
  await proxy?.dispose();
});

type Listed = { key: string; bytes: number; created_at: string };
type Result = {
  dry_run: boolean;
  files?: number;
  deleted?: number;
  bytes: number;
  sample: Listed[];
  still_referenced: (Listed & { referenced_by: string[] })[];
  still_referenced_total: number;
  remaining: number;
  total?: { files: number; bytes: number };
  changed_concurrently?: string[];
  re_referenced?: string[];
};
const PROTECTED = [keys.column, keys.sound, keys.img, keys.deleted, keys.staged, keys.thumb];

describe("delete_unreferenced_media", () => {
  it("defaults to a dry run, 7 days and a capped limit; it is not an apply_batch op", async () => {
    expect(z.object(SHAPES.delete_unreferenced_media).parse({})).toEqual({ dry_run: true, min_age_days: 7, limit: 500 });
    expect(z.object(SHAPES.delete_unreferenced_media).safeParse({ min_age_days: -1 }).success).toBe(false);
    expect(z.object(SHAPES.delete_unreferenced_media).safeParse({ limit: 1001 }).success).toBe(false);
    const { tools } = await client.listTools();
    const t = tools.find((x) => x.name === "delete_unreferenced_media")!;
    expect(t.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.find((x) => x.name === "apply_batch")!.description).not.toMatch(/delete_unreferenced_media/);
  });

  it("dry run lists the old unreferenced files and the miscounted ones, and changes nothing", async () => {
    const before = await sql("SELECT key, ref_count FROM media ORDER BY key");
    const r = await call<Result>("delete_unreferenced_media", {});
    expect(r.dry_run).toBe(true);
    expect(r.sample.map((x) => x.key)).toEqual([keys.orphan, keys.orphan2]); // oldest first
    expect(r).toMatchObject({ files: 2, bytes: 1244, remaining: 0, total: { files: 2, bytes: 1244 } });
    expect(r.sample[0]).toEqual({ key: keys.orphan, bytes: 1234, created_at: new Date(old).toISOString() });
    expect(r.still_referenced.map((x) => x.key).sort()).toEqual([...PROTECTED].sort());
    expect(r.still_referenced_total).toBe(PROTECTED.length);
    const by = Object.fromEntries(r.still_referenced.map((x) => [x.key, x.referenced_by]));
    expect(by[keys.column]).toEqual(["note n_col"]);
    expect(by[keys.sound]).toEqual(["note n_sound"]);
    expect(by[keys.img]).toEqual(["note n_img"]);
    expect(by[keys.deleted]).toEqual(["note n_del (deleted)"]);
    expect(by[keys.staged]).toEqual(["video_card vc_1"]);
    expect(by[keys.thumb]).toEqual(["video v_1"]);
    // Nothing changed: rows, counts and files all as before.
    expect(await sql("SELECT key, ref_count FROM media ORDER BY key")).toEqual(before);
    for (const key of [...Object.values(keys), rec, batch]) expect(await fileExists(key), key).toBe(true);
    // A dry run is still a logged call of a write tool.
    expect(await sql("SELECT tool FROM mcp_log WHERE tool = 'delete_unreferenced_media'")).toHaveLength(1);
  });

  it("limit takes the oldest first and reports the rest as remaining", async () => {
    const r = await call<Result>("delete_unreferenced_media", { limit: 1 });
    expect(r).toMatchObject({ files: 1, bytes: 1234, remaining: 1 });
    expect(r.sample.map((x) => x.key)).toEqual([keys.orphan]);
  });

  it("dry_run false deletes the row and the R2 object of unreferenced old media only", async () => {
    const r = await call<Result>("delete_unreferenced_media", { dry_run: false, limit: 1 });
    expect(r).toMatchObject({ dry_run: false, deleted: 1, bytes: 1234, remaining: 1, changed_concurrently: [], re_referenced: [] });
    expect(await rowExists(keys.orphan)).toBe(false);
    expect(await fileExists(keys.orphan)).toBe(false);
    expect(r.still_referenced.map((x) => x.key).sort()).toEqual([...PROTECTED].sort());

    const r2 = await call<Result>("delete_unreferenced_media", { dry_run: false });
    expect(r2).toMatchObject({ deleted: 1, bytes: 10, remaining: 0 });
    expect(await rowExists(keys.orphan2)).toBe(false);
    expect(await fileExists(keys.orphan2)).toBe(false);

    // Kept: too young, counted, every miscount a note or video still uses, other prefixes, row-less objects.
    for (const key of [keys.young, keys.counted, ...PROTECTED, rec]) {
      expect(await rowExists(key), key).toBe(true);
      expect(await fileExists(key), key).toBe(true);
    }
    expect(await fileExists(batch)).toBe(true);
    expect(await sql("SELECT ref_count FROM media WHERE key = ?", keys.counted)).toEqual([{ ref_count: 2 }]);
    // Still-referenced rows are reported, not repaired.
    expect(await sql("SELECT ref_count FROM media WHERE key = ?", keys.column)).toEqual([{ ref_count: 0 }]);
  });

  it("min_age_days 0 reaches young files too, and a second run finds nothing", async () => {
    const r = await call<Result>("delete_unreferenced_media", { dry_run: false, min_age_days: 0 });
    expect(r).toMatchObject({ deleted: 1, remaining: 0 });
    expect(r.sample.map((x) => x.key)).toEqual([keys.young]);
    expect(await fileExists(keys.young)).toBe(false);
    expect(await call<Result>("delete_unreferenced_media", { dry_run: false, min_age_days: 0 })).toMatchObject({ deleted: 0, bytes: 0, remaining: 0 });
    for (const key of [keys.counted, ...PROTECTED, rec]) expect(await fileExists(key), key).toBe(true);
  });
});
