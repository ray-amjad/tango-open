import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

// Shadowing on a phone: Shadow takes Replay's place in the bottom bar on a card's back, and the idle
// panel under the sentence stays hidden until a take starts. Same seeding as shadow.spec.ts; local only.
test.skip(!!process.env.E2E_BASE_URL, "seeds local D1/R2 with wrangler");
// Chromium with the iPhone viewport and touch: only Chromium has a fake microphone.
test.use({
  browserName: "chromium",
  permissions: ["microphone"],
  launchOptions: { args: ["--autoplay-policy=no-user-gesture-required", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] },
});

const WRANGLER = path.resolve("node_modules/.bin/wrangler");
const wrangler = (args: string[]) => execFileSync(WRANGLER, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const sql = (command: string) => wrangler(["d1", "execute", "tango", "--local", "--command", command]);
const BUCKET = "tango-media";
const RUN = Date.now().toString(36).toUpperCase();
const DECK = `d_e2e_shadowm_${RUN}`;
const CONFIG = `dc_e2e_shadowm_${RUN}`;
const DECK_NAME = `E2E Shadow mobile ${RUN}`;
const AUDIO = `media/E2ESHADOWM${RUN}.mp3`;
const NOTE = `n_e2e_shadowm_${RUN}`;
const CARD = `c_e2e_shadowm_${RUN}`;
const WORD = "学校";

function adminToken() {
  return process.env.ADMIN_TOKEN ?? fs.readFileSync(".dev.vars", "utf8").match(/^ADMIN_TOKEN=(.+)$/m)![1].trim();
}
async function insert(request: APIRequestContext, table: string, rows: Record<string, unknown>[]) {
  const res = await request.post("/api/admin/import", { headers: { authorization: `Bearer ${adminToken()}` }, data: { op: "insert", table, rows } });
  expect(res.status(), await res.text()).toBe(200);
}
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
      english: "Talk about school tomorrow.",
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

test("phone: icon-only bar, Shadow replaces Replay on the back; the panel shows only once a take starts", async ({ page }) => {
  await page.goto(`/review/${DECK}?card=${CARD}`);
  const review = page.locator(".review");
  await expect(review).toHaveAttribute("data-card-id", CARD);
  const bar = page.locator(".pill .tools");
  // The front keeps Replay: there is nothing to shadow yet.
  await expect(bar.getByRole("button", { name: "Replay" })).toBeVisible();
  await expect(bar.getByRole("button", { name: "Shadow" })).toHaveCount(0);
  await page.getByRole("button", { name: "Show answer" }).click();
  await expect(review).toHaveAttribute("data-side", "back");

  const shadow = bar.getByRole("button", { name: "Shadow" });
  await expect(shadow).toBeVisible();
  await expect(bar.getByRole("button", { name: "Replay" })).toHaveCount(0);
  await expect(page.locator(".echo")).toBeHidden();
  // The bar is icons only: no visible words, each button still named.
  for (const name of ["Undo", "English", "Note"]) await expect(bar.getByRole("button", { name, exact: true })).toBeVisible();
  await expect(bar).toHaveText("");
  await page.screenshot({ path: "test-results/shadow-mobile-idle.png" });

  const upload = waitFor(page, "POST", "/api/recordings?");
  await shadow.click();
  const panel = page.locator(".echo");
  await expect(panel).toBeVisible();
  await expect(panel).toHaveAttribute("data-phase", "rec", { timeout: 8000 });
  await expect(bar.getByRole("button", { name: "Stop" })).toBeVisible();
  await page.screenshot({ path: "test-results/shadow-mobile-rec.png" });
  await bar.getByRole("button", { name: "Stop" }).click();
  expect((await upload).status()).toBe(200);
  await expect(panel.locator(".echo-status")).toHaveText("Take 1 saved · in Shadow");
  await expect(panel.locator(".echo-lane")).toHaveCount(2);
  await expect(bar.getByRole("button", { name: "Shadow" })).toBeVisible();
  await page.screenshot({ path: "test-results/shadow-mobile-take.png" });
  expect((await takes(page.request)).length).toBe(1);
});
