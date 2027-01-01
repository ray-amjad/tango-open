import { checkBearer } from "@/server/auth";
import { db, env, secret } from "@/server/env";
import { HttpError, jsonBody } from "@/server/errors";
import { D1_MAX_PARAMS } from "@/server/sql";
import { listDecks, loadSettings } from "@/server/study";

// Bulk loader used by import/load.ts. Values are always bound parameters: some notes
// are >100 KB, over D1's SQL statement limit, but well under its 2 MB value limit.
// Rows sharing a column set become multi-row INSERTs capped at D1's 100 bound
// parameters per statement; the whole request runs as one atomic DB.batch.
const TABLES = ["settings", "deck_configs", "decks", "media", "pitch_dict", "notes", "cards", "reviews"] as const;
type Table = (typeof TABLES)[number];
const RESET_ORDER: Table[] = ["reviews", "cards", "notes", "decks", "deck_configs", "media", "pitch_dict", "settings"];
const MAX_ROWS = 500;

type Body =
  | { op: "reset" }
  | { op: "count" }
  | { op: "clear_login_attempts" }
  | { op: "deck_counts"; now?: number }
  | { op: "insert"; table: Table; rows: Record<string, unknown>[] };

type Value = string | number | null;

function bindable(v: unknown, where: string): Value {
  if (v === undefined || v === null) return null;
  if (typeof v === "string" || typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  throw new HttpError(400, `${where}: values must be string, number, boolean or null`);
}

export async function adminImport(req: Request): Promise<Response> {
  checkBearer(req, secret("ADMIN_TOKEN"));
  const body = await jsonBody<Body>(req);
  const DB = env().DB;

  if (body.op === "reset") {
    await DB.batch([...RESET_ORDER.map((t) => DB.prepare(`DELETE FROM ${t}`)), DB.prepare("DELETE FROM mcp_log")]);
    return Response.json({ ok: true });
  }
  if (body.op === "clear_login_attempts") {
    // Lifts a login lockout, e.g. after the E2E lockout test.
    await DB.prepare("DELETE FROM login_attempts").run();
    return Response.json({ ok: true });
  }
  if (body.op === "count") {
    const counts: Record<string, number> = {};
    for (const t of TABLES) counts[t] = (await DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<{ n: number }>())!.n;
    return Response.json({ counts });
  }
  if (body.op === "deck_counts") {
    // Due counts at a chosen instant, e.g. the export moment, to compare with Anki's.
    const now = typeof body.now === "number" ? body.now : Date.now();
    const d = db();
    const all = await listDecks(d, await loadSettings(d), now);
    const decks = Object.fromEntries(all.map(({ id, name, counts: c }) => [id, { name, new: c.new, learn: c.learning, review: c.review }]));
    return Response.json({ now, decks });
  }
  if (body.op !== "insert" || !TABLES.includes(body.table)) throw new HttpError(400, "Unknown op/table");
  if (!Array.isArray(body.rows) || body.rows.length === 0 || body.rows.length > MAX_ROWS) {
    throw new HttpError(400, `rows must hold 1–${MAX_ROWS} items`);
  }

  const cols = new Set((await DB.prepare(`PRAGMA table_info(${body.table})`).all<{ name: string }>()).results.map((c) => c.name));
  const stmts: D1PreparedStatement[] = [];
  let group: { keys: string[]; values: Value[][] } | null = null;
  const flush = () => {
    if (!group) return;
    const row = `(${group.keys.map(() => "?").join(", ")})`;
    const sql = `INSERT OR REPLACE INTO ${body.table} (${group.keys.join(", ")}) VALUES ${group.values.map(() => row).join(", ")}`;
    stmts.push(DB.prepare(sql).bind(...group.values.flat()));
    group = null;
  };
  body.rows.forEach((row, i) => {
    const keys = Object.keys(row);
    const bad = keys.filter((k) => !cols.has(k));
    if (bad.length) throw new HttpError(400, `Row ${i}: unknown columns ${bad.join(", ")} for ${body.table}`);
    if (!keys.length || keys.length > D1_MAX_PARAMS) throw new HttpError(400, `Row ${i}: needs 1–${D1_MAX_PARAMS} columns`);
    const sig = keys.join(",");
    if (group && (group.keys.join(",") !== sig || (group.values.length + 1) * keys.length > D1_MAX_PARAMS)) flush();
    group ??= { keys, values: [] };
    group.values.push(keys.map((k) => bindable(row[k], `Row ${i}.${k}`)));
  });
  flush();
  await DB.batch(stmts);
  return Response.json({ ok: true, inserted: body.rows.length, statements: stmts.length });
}
