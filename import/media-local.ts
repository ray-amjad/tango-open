// Copies a SAMPLE of staged media (import/out/r2) into the LOCAL R2 bucket used by `wrangler dev`:
// every file referenced by notes whose cards are due today (learning, due reviews, and the next
// new cards up to each deck's daily limit), so the reviewer can be exercised locally.
//   node --experimental-strip-types import/media-local.ts [--extra-new=20]
// Writes .wrangler/state directly through getPlatformProxy (same store as `wrangler dev`),
// which is much faster than one `wrangler r2 object put --local` per file. Never touches remote.
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { getPlatformProxy } from "wrangler";

const ROOT = path.resolve(import.meta.dirname, "..");
const STAGED = path.join(ROOT, "import/out/r2");
const extraNew = Number(process.argv.find((a) => a.startsWith("--extra-new="))?.split("=")[1] ?? 20);

type Env = { DB: D1Database; MEDIA: R2Bucket };
const { env, dispose } = await getPlatformProxy<Env>({ configPath: path.join(ROOT, "wrangler.jsonc"), persist: true, remoteBindings: false });

const one = async <T>(sql: string, ...params: unknown[]) => (await env.DB.prepare(sql).bind(...params).all<T>()).results;
const crt = Number((await one<{ value_json: string }>("SELECT value_json FROM settings WHERE key = 'crt_ms'"))[0]?.value_json);
if (!crt) throw new Error("Local D1 has no settings.crt_ms — run the import first");
const today = Math.floor((Date.now() - crt) / 86_400_000);

const noteIds = new Set<string>();
for (const deck of await one<{ id: string; new_per_day: number }>(
  "SELECT d.id, c.new_per_day FROM decks d JOIN deck_configs c ON c.id = d.config_id",
)) {
  const rows = await one<{ note_id: string }>(
    `SELECT note_id FROM cards WHERE deck_id = ?1 AND (queue = 'learning' OR (queue = 'review' AND due_day <= ?2))
     UNION ALL SELECT * FROM (SELECT note_id FROM cards WHERE deck_id = ?1 AND queue = 'new' ORDER BY new_position, id LIMIT ?3)`,
    deck.id,
    today,
    deck.new_per_day + extraNew,
  );
  rows.forEach((r) => noteIds.add(r.note_id));
}

const keys = new Set<string>();
const ids = [...noteIds];
for (let i = 0; i < ids.length; i += 90) {
  const chunk = ids.slice(i, i + 90);
  const notes = await one<Record<string, unknown>>(`SELECT * FROM notes WHERE id IN (${chunk.map(() => "?").join(",")})`, ...chunk);
  for (const n of notes) for (const m of JSON.stringify(n).matchAll(/media\/[0-9a-f]{64}\.[a-z0-9]+/g)) keys.add(m[0]);
}

let put = 0;
let skipped = 0;
let missing = 0;
let bytes = 0;
for (const key of keys) {
  const file = path.join(STAGED, key);
  if (!existsSync(file)) {
    missing++;
    continue;
  }
  if (await env.MEDIA.head(key)) {
    skipped++;
    continue;
  }
  const type = (await one<{ content_type: string }>("SELECT content_type FROM media WHERE key = ?", key))[0]?.content_type ?? "application/octet-stream";
  await env.MEDIA.put(key, readFileSync(file), { httpMetadata: { contentType: type } });
  bytes += statSync(file).size;
  if (++put % 100 === 0) console.log(`  ${put} uploaded`);
}
console.log(`${noteIds.size} notes, ${keys.size} media keys: ${put} uploaded (${(bytes / 1e6).toFixed(1)} MB), ${skipped} already present, ${missing} not staged`);
await dispose();
