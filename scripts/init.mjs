#!/usr/bin/env node
// Gives an empty Tango what it needs to start: settings, the decks "Main" and "Deferred", the pitch accent
// dictionary, and (with --samples) 20 sample cards. Safe to run again: it only adds what is missing.
//
//   node scripts/init.mjs --samples                                          the local one (`pnpm preview` running)
//   node scripts/init.mjs --url=https://<your tango>                         a deployed one (tokens from .prod.vars)
//   --no-pitch          skip the dictionary (124,000 rows; over the daily write limit of Cloudflare's free plan)
//   --remove-samples    delete the sample cards again
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const arg = (n) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split("=").slice(1).join("=");
const flag = (n) => process.argv.includes(`--${n}`);
const BASE = (arg("url") ?? "http://localhost:8788").replace(/\/$/, "");
const LOCAL = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE);

if (flag("help")) {
  console.log("node scripts/init.mjs [--samples] [--no-pitch] [--remove-samples] [--url=https://<your tango>]");
  process.exit(0);
}

const fail = (msg) => {
  console.error(`init: ${msg}`);
  process.exit(1);
};
function token(name) {
  // The file wins over the environment, which may hold the other Tango's token.
  const file = path.join(ROOT, LOCAL ? ".dev.vars" : ".prod.vars");
  const saved = existsSync(file) ? readFileSync(file, "utf8").match(new RegExp(`^${name}=(.+)$`, "m"))?.[1]?.trim() : undefined;
  return saved ?? process.env[name] ?? fail(`${name} is not in ${path.basename(file)} or the environment (SETUP.md)`);
}

async function post(url, auth, body, headers = {}) {
  let res;
  try {
    res = await fetch(`${BASE}${url}`, { method: "POST", headers: { authorization: `Bearer ${auth}`, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  } catch (e) {
    fail(`nothing answers at ${BASE} (${e.cause?.code ?? e.message})${LOCAL ? ": start `pnpm preview` first" : ""}`);
  }
  const text = await res.text();
  if (!res.ok) throw new Error(`${url} answered ${res.status}: ${text.slice(0, 400)}`);
  return JSON.parse(text);
}
const admin = (body) => post("/api/admin/import", token("ADMIN_TOKEN"), body);
const insert = (table, rows) => admin({ op: "insert", table, rows });
async function mcp(name, args) {
  const r = await post("/api/mcp", token("MCP_TOKEN"), { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { accept: "application/json, text/event-stream" });
  const text = r.result?.content?.[0]?.text ?? JSON.stringify(r.error ?? r);
  if (r.error || r.result?.isError) throw new Error(`${name}: ${text.slice(0, 600)}`);
  return JSON.parse(text);
}

async function base(counts) {
  if (counts.decks) return console.log(`Decks: ${counts.decks} already there, left as they are`);
  const offset = Number(readFileSync(path.join(ROOT, "src/lib/time.ts"), "utf8").match(/TZ_OFFSET_HOURS = (-?[\d.]+)/)?.[1]);
  if (!Number.isFinite(offset)) fail("TZ_OFFSET_HOURS not found in src/lib/time.ts");
  const now = Date.now();
  // FSRS-6's default parameters.
  const fsrs = [0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542];
  await insert("settings", [
    // Day 0 of the scheduler: a moment when the day rolls over (04:00) in the learner's time zone.
    { key: "crt_ms", value_json: JSON.stringify(Date.UTC(2024, 0, 1, 4) - offset * 3_600_000) },
    { key: "test_db", value_json: "false" },
  ]);
  await insert("deck_configs", [
    { id: "dc_default", name: "Default", new_per_day: 10, reviews_per_day: 9999, learn_steps_json: "[1,10]", relearn_steps_json: "[10]", desired_retention: 0.9, fsrs_params_json: JSON.stringify(fsrs), max_interval: 36500, leech_threshold: 5, updated_at: now },
  ]);
  await insert("decks", [
    { id: "d_main", name: "Main", config_id: "dc_default", position: 0 },
    { id: "d_deferred", name: "Deferred", config_id: "dc_default", position: 1 },
  ]);
  console.log("Decks: added Main and Deferred (10 new cards a day)");
}

async function pitch(counts) {
  const entries = new Map();
  const hira = (s) => s.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
  for await (const line of createInterface({ input: createReadStream(path.join(ROOT, "import/data/kanjium_data.tsv")), crlfDelay: Infinity })) {
    const [word, reading, accents] = line.split("\t");
    if (accents === undefined) continue;
    const key = `${word}\t${hira(reading)}`;
    const list = entries.get(key) ?? [];
    for (const a of accents.split(",")) {
      const n = Number(a.match(/(\d{1,2})$/)?.[1] ?? NaN);
      if (Number.isInteger(n) && !list.includes(n)) list.push(n);
    }
    if (list.length) entries.set(key, list);
  }
  const rows = [...entries].map(([k, a]) => ({ word: k.split("\t")[0], reading: k.split("\t")[1], accents_json: JSON.stringify(a), source: "kanjium" }));
  if (counts.pitch_dict >= rows.length) return console.log(`Pitch accents: ${counts.pitch_dict} already there`);
  // Rows go in file order, so what is there already is the first part of it: a stopped run carries on.
  for (let i = counts.pitch_dict; i < rows.length; i += 500) {
    try {
      await insert("pitch_dict", rows.slice(i, i + 500));
    } catch (e) {
      console.log(`Pitch accents: stopped at ${i} of ${rows.length} (${e.message}). Run this again later; it carries on from there.`);
      process.exitCode = 1;
      return;
    }
    if (process.stdout.isTTY) process.stdout.write(`\rPitch accents: ${Math.min(i + 500, rows.length)} of ${rows.length}`);
  }
  console.log(`${process.stdout.isTTY ? "\r" : ""}Pitch accents: ${rows.length} entries          `);
}

const sampleNotes = () => mcp("search_notes", { tag: "sample", limit: 100 });
async function samples() {
  const have = await sampleNotes();
  if (have.total || have.results?.length) return console.log("Sample cards: already there");
  const dir = path.join(ROOT, "samples");
  const list = JSON.parse(readFileSync(path.join(dir, "cards.json"), "utf8"));
  const media = {};
  const attach = (file) => {
    const id = path.basename(file, ".mp3");
    media[id] = { content_type: "audio/mpeg", data_base64: readFileSync(path.join(dir, file)).toString("base64") };
    return `@${id}`;
  };
  // The last two go to Deferred, where cards wait whose sentence has more than one unknown word.
  const ops = list.map(({ sentence_audio, explanation_audio, ...note }, i) => ({
    op: "create_note",
    args: { ...note, sentence_audio_key: attach(sentence_audio), explanation_audio_key: attach(explanation_audio), tags: ["sample"], deck: i < list.length - 2 ? "Main" : "Deferred" },
  }));
  const { uploads: [slot] } = await mcp("create_upload_urls", { files: [{ content_type: "application/json" }] });
  const put = await fetch(slot.upload_url, { method: "PUT", headers: slot.headers, body: JSON.stringify({ media, ops }) });
  if (!put.ok) fail(`uploading the samples failed (${put.status}): ${(await put.text()).slice(0, 300)}`);
  const r = await mcp("apply_batch", { key: slot.key });
  console.log(`Sample cards: ${r.succeeded} added${r.failed.length ? `, ${r.failed.length} failed: ${JSON.stringify(r.failed[0])}` : ""}`);
  if (r.failed.length) process.exitCode = 1;
}
async function removeSamples() {
  const { results: notes } = await sampleNotes();
  for (const n of notes) await mcp("delete_note", { id: n.id });
  console.log(`Sample cards: ${notes.length} removed`);
}

const { counts } = await admin({ op: "count" });
if (flag("remove-samples")) await removeSamples();
else {
  await base(counts);
  if (!flag("no-pitch")) await pitch(counts);
  if (flag("samples")) await samples();
}
