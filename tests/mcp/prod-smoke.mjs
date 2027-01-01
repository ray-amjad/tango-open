// MCP smoke test against a deployment, including a real presigned PUT to R2.
//   node tests/mcp/prod-smoke.mjs --url=https://<your tango>      (MCP_TOKEN from .prod.vars, or .dev.vars for localhost)
// Creates one note tagged e2e::prod-smoke and soft-deletes it at the end.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const BASE = (process.argv.find((a) => a.startsWith("--url="))?.slice(6) ?? process.env.TANGO_URL ?? "").replace(/\/$/, "");
const VARS = path.join(import.meta.dirname, "../..", /^http:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(BASE) ? ".dev.vars" : ".prod.vars");
const TOKEN = (existsSync(VARS) ? readFileSync(VARS, "utf8").match(/^MCP_TOKEN=(.+)$/m)?.[1]?.trim() : undefined) ?? process.env.MCP_TOKEN;
if (!BASE) throw new Error("Pass --url=https://<your tango>");
if (!TOKEN) throw new Error("MCP_TOKEN is not in .prod.vars or the environment");

const step = (name) => console.log(`✓ ${name}`);
const transport = (token) => new StreamableHTTPClientTransport(new URL(`${BASE}/api/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } });

const bad = await fetch(`${BASE}/api/mcp`, { method: "POST", headers: { authorization: "Bearer nope", "content-type": "application/json" }, body: "{}" });
assert.equal(bad.status, 401);
step("wrong token → 401");

const client = new Client({ name: "prod-smoke", version: "1" });
await client.connect(transport(TOKEN));
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? "";
  if (r.isError) throw new Error(`${name}: ${text}`);
  return JSON.parse(text);
};
const { tools } = await client.listTools();
assert.ok(tools.length >= 13);
step(`tools/list → ${tools.length} tools`);

const bytes = new Uint8Array(2048).fill(0xff);
const up = await call("create_upload_urls", { files: [{ content_type: "audio/mpeg" }] });
const u = up.uploads[0];
const put = await fetch(u.upload_url, { method: "PUT", headers: u.headers, body: bytes });
assert.equal(put.status, 200, `R2 PUT ${put.status}: ${await put.text()}`);
step(`presigned PUT to R2 → ${u.key}`);

const wrongType = await fetch(u.upload_url, { method: "PUT", headers: { ...u.headers, "content-type": "text/html" }, body: "<b>x</b>" });
assert.notEqual(wrongType.status, 200);
step(`PUT with a different content-type refused (${wrongType.status})`);

const stamp = Date.now().toString(36);
const created = await call("create_note", {
  word_form: "学校",
  reading: "がっこう",
  sentence: `学校に行く<script>alert(1)</script><img src=x onerror=alert(1)> ${stamp}`,
  sentence_audio_key: u.key,
  tags: ["e2e::prod-smoke"],
  allow_duplicate: true,
});
const noteId = created.note_id;
const cardId = created.card_id;
assert.ok(noteId);
step(`create_note → ${noteId}`);

const got = await call("get_note", { id: noteId });
const note = got;
const html = JSON.stringify(note);
assert.ok(!/<script|onerror/i.test(html), "sanitised");
assert.deepEqual(note.pitch?.accents, [0]);
step("get_note: sanitised, pitch 学校 = heiban [0]");

const found = await call("search_notes", { query: stamp });
assert.ok(JSON.stringify(found).includes(noteId));
step("search_notes finds it");

await call("update_note", { id: noteId, version: note.version, explanation: "smoke" });
step("update_note");
await call("suspend_cards", { card_ids: [cardId] });
assert.equal((await call("get_note", { id: noteId })).card.queue, "suspended");
await call("unsuspend_cards", { card_ids: [cardId] });
step("suspend/unsuspend");
const stats = await call("get_stats", {});
console.log("  stats:", JSON.stringify(stats).slice(0, 300));
step("get_stats");
const pitch = await call("lookup_pitch", { word: "雨", reading: "あめ" });
assert.ok(JSON.stringify(pitch).includes("1"));
step("lookup_pitch 雨/あめ");

await call("delete_note", { id: noteId });
step("delete_note");
await client.close();
console.log("prod smoke passed");
