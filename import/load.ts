// Loads import/out/*.jsonl into D1 through POST /api/admin/import (bound parameters).
//   node --experimental-strip-types import/load.ts [--url=http://localhost:8788] [--reset] [--only=notes,cards] [--no-parity] [--check]
// --check loads nothing and only runs the comparisons below.
// --dir=<path> reads the JSONL from there instead of import/out. --append (with --only) adds rows to what is
// already in D1 and checks that each table grew by the JSONL line count, e.g. import/out/pitch_backfill.
// Token: ADMIN_TOKEN in .prod.vars (.dev.vars for localhost), else the environment.
// Ends by comparing table counts with the JSONL line counts and, for a full load, the
// per-deck due counts at the export instant with Anki's (parity_meta.json). Exits 1 on any mismatch.
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const ORDER = ["settings", "deck_configs", "decks", "media", "pitch_dict", "notes", "cards", "reviews"];
const MAX_ROWS = 500;
const MAX_BYTES = 2_000_000;
const ATTEMPTS = 6;
const TTY = process.stdout.isTTY;

const args = new Map(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=");
    return [k, v.length ? v.join("=") : "true"] as const;
  }),
);
const url = (args.get("url") ?? "http://localhost:8788").replace(/\/$/, "") + "/api/admin/import";
const only = args.get("only")?.split(",").filter(Boolean);
const unknown = only?.filter((t) => !ORDER.includes(t)) ?? [];
if (unknown.length) fail(`--only: unknown tables ${unknown.join(", ")} (known: ${ORDER.join(", ")})`);
// reset empties every table, so with --only the rest would be left empty while the checks below pass.
if (only && args.has("reset")) fail("--reset empties every table; it cannot be combined with --only");
const checkOnly = args.has("check");
const OUT = path.resolve(ROOT, args.get("dir") ?? "import/out");
const append = args.has("append");
if (append && (!only || args.has("reset") || checkOnly)) fail("--append needs --only and can't be combined with --reset or --check");
const tables = only ? ORDER.filter((t) => only.includes(t)) : ORDER;
const token = saved("ADMIN_TOKEN") ?? process.env.ADMIN_TOKEN;
if (!token) fail("ADMIN_TOKEN is not in .prod.vars (.dev.vars for localhost) or the environment");

function fail(msg: string): never {
  console.error(`load: ${msg}`);
  process.exit(1);
}

/** From the file of secrets that goes with the URL; it wins over the environment, which may hold the other Tango's. */
function saved(name: string) {
  const file = path.join(ROOT, /^https?:\/\/(localhost|127\.0\.0\.1)[:/]/.test(url) ? ".dev.vars" : ".prod.vars");
  if (!existsSync(file)) return undefined;
  return readFileSync(file, "utf8").match(new RegExp(`^${name}=(.*)$`, "m"))?.[1]?.trim().replace(/^"|"$/g, "");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function post<T>(body: string): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    let retry: string;
    try {
      const res = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body });
      const text = await res.text();
      if (res.ok) return JSON.parse(text) as T;
      if (res.status < 500 && res.status !== 429) fail(`HTTP ${res.status}: ${text.slice(0, 500)}`);
      retry = `HTTP ${res.status}: ${text.slice(0, 200)}`;
    } catch (e) {
      retry = String(e);
    }
    if (attempt >= ATTEMPTS) fail(`gave up after ${attempt} attempts: ${retry}`);
    const wait = 500 * 2 ** (attempt - 1);
    console.warn(`  retry ${attempt}/${ATTEMPTS - 1} in ${wait} ms (${retry})`);
    await sleep(wait);
  }
}

async function loadTable(table: string): Promise<number> {
  const file = path.join(OUT, `${table}.jsonl`);
  if (!existsSync(file)) fail(`${file} missing — run import/run.sh first`);
  const started = Date.now();
  let lines = 0;
  let batch: string[] = [];
  let bytes = 0;
  const send = async () => {
    if (!batch.length) return;
    await post(`{"op":"insert","table":${JSON.stringify(table)},"rows":[${batch.join(",")}]}`);
    batch = [];
    bytes = 0;
    if (TTY) process.stdout.write(`\r  ${table}: ${lines.toLocaleString()} rows`);
  };
  for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    const size = Buffer.byteLength(line);
    if (checkOnly) {
      lines++;
      continue;
    }
    if (batch.length >= MAX_ROWS || (batch.length && bytes + size > MAX_BYTES)) await send();
    batch.push(line);
    bytes += size;
    lines++;
  }
  await send();
  if (checkOnly) return lines;
  console.log(`${TTY ? "\r" : ""}  ${table}: ${lines.toLocaleString()} rows in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  return lines;
}

const t0 = Date.now();
console.log(`${checkOnly ? "Checking" : "Loading"} ${tables.join(", ")} → ${url}`);
// Every file must be there before anything is emptied.
const absent = tables.filter((t) => !existsSync(path.join(OUT, `${t}.jsonl`)));
if (absent.length) fail(`missing in ${OUT}: ${absent.map((t) => `${t}.jsonl`).join(", ")}. Run import/run.sh first; nothing was changed`);
if (args.has("reset") && !checkOnly) {
  await post(`{"op":"reset"}`);
  console.log("  reset: all tables emptied");
}
const expected: Record<string, number> = {};
const before = append ? (await post<{ counts: Record<string, number> }>(`{"op":"count"}`)).counts : {};
for (const t of tables) expected[t] = (before[t] ?? 0) + (await loadTable(t));

const { counts } = await post<{ counts: Record<string, number> }>(`{"op":"count"}`);
let ok = true;
for (const t of tables) {
  const match = counts[t] === expected[t];
  ok &&= match;
  console.log(`  ${match ? "ok  " : "FAIL"} ${t}: ${counts[t]} in D1, ${expected[t]} expected${append ? ` (${before[t]} before + JSONL)` : " (JSONL)"}`);
}

const metaFile = path.join(OUT, "parity_meta.json");
if (!only && !args.has("no-parity") && existsSync(metaFile)) {
  const meta = JSON.parse(readFileSync(metaFile, "utf8")) as {
    now_ms: number;
    deck_counts: Record<string, { name: string; new: number; learn: number; review: number }>;
  };
  const got = await post<{ decks: Record<string, { new: number; learn: number; review: number }> }>(
    JSON.stringify({ op: "deck_counts", now: meta.now_ms }),
  );
  console.log(`Due counts at the export instant (${new Date(meta.now_ms).toISOString()}), ours vs Anki's:`);
  for (const [id, want] of Object.entries(meta.deck_counts)) {
    const have = got.decks[id];
    const match = !!have && (["new", "learn", "review"] as const).every((k) => have[k] === want[k]);
    ok &&= match;
    const fmt = (c?: { new: number; learn: number; review: number }) => (c ? `${c.new}/${c.learn}/${c.review}` : "missing");
    console.log(`  ${match ? "ok  " : "FAIL"} ${want.name}: ${fmt(have)} vs ${fmt(want)} (new/learn/review)`);
  }
}

console.log(`${ok ? "Done" : "MISMATCH"} in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
if (!ok) process.exit(1);
