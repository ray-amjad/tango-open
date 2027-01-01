import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { reviewRows } from "./helpers";

// Shadowing in the reviewer (Echo), end to end in Chromium with its fake microphone, and the Shadow tab
// as the history of takes. The test brings its own deck with one card (local D1/R2 via wrangler), so it runs on an
// empty local D1 as well as on the import, and removes all of it afterwards. On the card's back: s plays the sentence
// and records the echo (auto-stop), s again records a second take stopped by hand, b plays native then you; both takes
// are saved as shadow recordings (source "review") and nothing is graded until Pass. Then the Shadow tab lists them,
// Claude's feedback over MCP shows there, and old Recordings / session URLs land on it. Local only.
test.skip(!!process.env.E2E_BASE_URL, "seeds local D1/R2 with wrangler");
test.use({
  permissions: ["microphone"],
  launchOptions: { args: ["--autoplay-policy=no-user-gesture-required", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] },
});

const WRANGLER = path.resolve("node_modules/.bin/wrangler");
const wrangler = (args: string[]) => execFileSync(WRANGLER, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const sql = (command: string) => wrangler(["d1", "execute", "tango", "--local", "--command", command]);
const BUCKET = "tango-media";
const RUN = Date.now().toString(36).toUpperCase();
const DECK = `d_e2e_shadow_${RUN}`;
const CONFIG = `dc_e2e_shadow_${RUN}`;
const DECK_NAME = `E2E Shadow ${RUN}`;
const AUDIO = `media/E2ESHADOW${RUN}.mp3`;
const NOTE = `n_e2e_shadow_${RUN}`;
const CARD = `c_e2e_shadow_${RUN}`;
const WORD = "学校";

function mcpToken() {
  return process.env.MCP_TOKEN ?? fs.readFileSync(".dev.vars", "utf8").match(/^MCP_TOKEN=(.+)$/m)![1].trim();
}
function adminToken() {
  return process.env.ADMIN_TOKEN ?? fs.readFileSync(".dev.vars", "utf8").match(/^ADMIN_TOKEN=(.+)$/m)![1].trim();
}
async function insert(request: APIRequestContext, table: string, rows: Record<string, unknown>[]) {
  const res = await request.post("/api/admin/import", { headers: { authorization: `Bearer ${adminToken()}` }, data: { op: "insert", table, rows } });
  expect(res.status(), await res.text()).toBe(200);
}
/** One stateless MCP tools/call, as Claude Code makes it. */
async function mcp(request: APIRequestContext, name: string, args: Record<string, unknown>) {
  const res = await request.post("/api/mcp", {
    headers: { authorization: `Bearer ${mcpToken()}`, accept: "application/json, text/event-stream", "content-type": "application/json" },
    data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
  });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { result: { isError?: boolean; content: { text: string }[] } };
  expect(body.result.isError ?? false, body.result.content[0].text).toBe(false);
  return JSON.parse(body.result.content[0].text) as Record<string, unknown>;
}
const cardRow = () => {
  const out = wrangler(["d1", "execute", "tango", "--local", "--json", "--command", `SELECT * FROM cards WHERE id = '${CARD}'`]);
  return (JSON.parse(out.slice(out.indexOf("["))) as { results: Record<string, unknown>[] }[])[0].results[0];
};
const waitFor = (page: Page, method: string, part: string) => page.waitForResponse((r) => r.url().includes(part) && r.request().method() === method);
type Rec = { id: string; noteId: string; take: number; speed: number; mode: string; source: string; url: string; durationMs: number };
async function takes(request: APIRequestContext) {
  const list = await request.get(`/api/recordings?limit=300`);
  return ((await list.json()) as { recordings: Rec[] }).recordings.filter((r) => r.noteId === NOTE);
}

test.beforeAll(async ({ request }) => {
  // 1.2 s of tone as the native sentence.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tango-shadow-e2e-"));
  const mp3 = path.join(dir, "native.mp3");
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1.2", "-ac", "1", "-b:a", "64k", mp3]);
  wrangler(["r2", "object", "put", `${BUCKET}/${AUDIO}`, "--file", mp3, "--content-type", "audio/mpeg", "--local"]);
  const now = Date.now();
  const fsrs = JSON.stringify([0.2172, 1.1771, 3.2602, 16.1507, 7.0114, 0.57, 2.0966, 0.0069, 1.5261, 0.112, 1.0178, 1.849, 0.1133, 0.3127, 2.2934, 0.2191, 3.0004, 0.7536, 0.3332, 0.1437, 0.2]);
  await insert(request, "deck_configs", [
    { id: CONFIG, name: "e2e", new_per_day: 0, reviews_per_day: 0, learn_steps_json: "[1,10]", relearn_steps_json: "[10]", desired_retention: 0.9, fsrs_params_json: fsrs, max_interval: 36500, leech_threshold: 8, updated_at: now },
  ]);
  await insert(request, "decks", [{ id: DECK, name: DECK_NAME, config_id: CONFIG, position: 999 }]);
  await insert(request, "notes", [
    {
      id: NOTE,
      word_form: WORD,
      reading: "がっこう",
      sentence: `明日<b>${WORD}</b>のことを話す。`,
      sentence_audio_key: AUDIO,
      tags_json: JSON.stringify([`e2e::shadow-${RUN}`]),
      created_at: now,
      updated_at: now,
    },
  ]);
  // A due review card in a deck with no daily limits left: the reviewer shows it only because the URL asks (?card=).
  await insert(request, "cards", [{ id: CARD, note_id: NOTE, deck_id: DECK, type: "review", queue: "review", due_day: 0, interval_days: 10, stability: 12, reps: 5, updated_at: now }]);
});

test.afterAll(() => {
  const keys = wrangler(["d1", "execute", "tango", "--local", "--json", "--command", `SELECT key FROM recordings WHERE note_id = '${NOTE}'`]);
  for (const [, key] of keys.matchAll(/"key":\s*"([^"]+)"/g)) wrangler(["r2", "object", "delete", `${BUCKET}/${key}`, "--local"]);
  wrangler(["r2", "object", "delete", `${BUCKET}/${AUDIO}`, "--local"]);
  sql(
    `DELETE FROM recordings WHERE note_id = '${NOTE}'; DELETE FROM reviews WHERE card_id = '${CARD}'; DELETE FROM cards WHERE id = '${CARD}'; ` +
      `DELETE FROM notes WHERE id = '${NOTE}'; DELETE FROM decks WHERE id = '${DECK}'; DELETE FROM deck_configs WHERE id = '${CONFIG}'; ` +
      `DELETE FROM mcp_log WHERE tool = 'save_recording_feedback' AND args_json LIKE '%shadow e2e ${RUN}%';`,
  );
});

test("Shadow on a card's back: listen, echo, compare, again; takes saved to the Shadow tab; nothing graded", async ({ page, request }) => {
  const res = await page.goto("/");
  expect(res!.headers()["permissions-policy"]).toBe("microphone=(self)");

  // The Shadow mode is the history now: no Practice / Revisit tabs, no way to start a session.
  const modes = page.getByRole("navigation", { name: "Mode" });
  await modes.getByRole("link", { name: "Shadow" }).click();
  await expect(page).toHaveURL(/\/shadow$/);
  await expect(page.getByRole("heading", { name: "Shadow" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Shadow" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /Practice|Revisit|Start/ })).toHaveCount(0);

  const before = cardRow();
  const reviewsBefore = await reviewRows(request);
  await page.goto(`/review/${DECK}?card=${CARD}`);
  const review = page.locator(".review");
  await expect(review).toHaveAttribute("data-card-id", CARD);
  // The front has no Shadow panel, and s does nothing there.
  await expect(page.locator(".echo")).toHaveCount(0);
  await page.keyboard.press("s");
  await expect(review).toHaveAttribute("data-side", "front");
  await page.keyboard.press(" ");
  await expect(review).toHaveAttribute("data-side", "back");

  // s: the sentence plays (listen), then the echo records and stops by itself (1.2 s × 1.4, at least 2.5 s).
  const panel = page.locator(".echo");
  await expect(panel.locator(".echo-status")).toHaveText("Shadow this line without leaving the card");
  const upload1 = waitFor(page, "POST", "/api/recordings?");
  await page.keyboard.press("s");
  await expect(panel).toHaveAttribute("data-phase", "listen");
  await expect(panel).toHaveAttribute("data-phase", "rec", { timeout: 8000 });
  await expect(panel.locator(".wave.live")).toBeVisible();
  await expect(panel).toHaveAttribute("data-phase", "idle", { timeout: 8000 });
  expect((await upload1).status()).toBe(200);
  const first = (await takes(request))[0];
  await expect(panel.locator(".echo-status")).toHaveText("Take 1 saved · in Shadow");
  await expect(panel.getByRole("link", { name: "in Shadow" })).toHaveAttribute("href", `/shadow/take/${first.id}`);
  await expect(panel.locator(".echo-lane")).toHaveCount(2);
  await expect(panel.locator(".echo-native rect").first()).toBeVisible(); // the native waveform decoded
  await expect(panel.locator(".echo-you rect").first()).toBeVisible();

  // Again (s), started early (s during the sentence) and stopped by hand (s): take 2, with take chips.
  const upload2 = waitFor(page, "POST", "/api/recordings?");
  await page.keyboard.press("s");
  await expect(panel).toHaveAttribute("data-phase", "listen");
  await page.keyboard.press("s");
  await expect(panel).toHaveAttribute("data-phase", "rec");
  await page.waitForTimeout(600);
  await page.keyboard.press("s");
  await expect(panel).toHaveAttribute("data-phase", "idle");
  expect((await upload2).status()).toBe(200);
  await expect(panel.locator(".echo-status")).toHaveText("Take 2 saved · in Shadow");
  await expect(panel.getByRole("radio")).toHaveText(["Take 1", "Take 2"]);
  await panel.getByRole("radio", { name: "Take 1" }).click();
  await expect(panel.getByRole("radio", { name: "Take 1" })).toHaveAttribute("aria-checked", "true");
  await expect(panel.locator(".echo-status")).toHaveText("Take 1 saved · in Shadow");

  // b: native, then the selected take, on the panel's element.
  await page.keyboard.press("b");
  await expect(panel.locator(".echo-native .play.playing")).toBeVisible();
  await expect(panel.locator(".echo-you .play.playing")).toBeVisible({ timeout: 5000 });

  // Shadowing graded and rescheduled nothing.
  await expect(review).toHaveAttribute("data-card-id", CARD);
  expect(await reviewRows(request)).toBe(reviewsBefore);
  expect(cardRow()).toEqual(before);

  // Both takes are shadow recordings from the reviewer.
  const mine = await takes(request);
  expect(mine.map((r) => [r.take, r.speed, r.mode, r.source])).toEqual([
    [2, 1, "repeat", "review"],
    [1, 1, "repeat", "review"],
  ]);
  expect(mine[1].durationMs).toBeGreaterThan(2000);
  const audio = await page.request.get(mine[1].url);
  expect(audio.status()).toBe(200);
  expect((await audio.body()).subarray(0, 4)).toEqual(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])); // webm from Chromium

  // Pass still works and is the only answer.
  await page.keyboard.press("2");
  await expect.poll(() => reviewRows(request)).toBe(reviewsBefore + 1);

  // The Shadow tab: the takes, newest first; Claude's feedback over MCP shows there.
  await page.goto("/shadow");
  const items = page.locator(".rec-item[data-testid=rec-item]");
  await expect(items.first()).toHaveAttribute("href", `/shadow/take/${mine[0].id}`);
  await page.locator(`.rec-item[data-testid=rec-item][href="/shadow/take/${mine[1].id}"]`).click();
  await expect(page).toHaveURL(new RegExp(`/shadow/take/${mine[1].id}$`));
  const detail = page.locator(`.rec-detail[data-recording-id="${mine[1].id}"]`);
  await expect(detail.locator(".sentence b")).toHaveText(WORD);
  await expect(detail.getByRole("link", { name: "Shadow again" })).toHaveCount(0);
  await mcp(request, "save_recording_feedback", { id: mine[1].id, text: `Pitch rises too late. (shadow e2e ${RUN})`, tags: ["pitch"], drill: true });
  await page.reload();
  await expect(detail.locator(".fb-text")).toContainText("Pitch rises too late");
  await expect(detail.locator(".tag")).toHaveText(["pitch", "drill this"]);

  // Old URLs land on the history.
  for (const [from, to] of [
    ["/recordings", "/shadow"],
    [`/recordings/${mine[1].id}`, `/shadow/take/${mine[1].id}`],
    ["/shadow/revisit", "/shadow"],
    [`/shadow/go?note=${NOTE}`, "/shadow"],
    [`/shadow/${DECK}?source=failed`, "/shadow"],
  ]) {
    await page.goto(from);
    await expect(page).toHaveURL(new RegExp(`${to.replace(/\//g, "\\/")}$`));
  }
});
