import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { setButtonMode } from "./helpers";

// The Daily session's deck picker (components/DailySession.tsx), end to end. The test brings two decks of its own, one
// due review card each, placed BEFORE every other deck with B first, so a session that ignored the pick would show B's
// card (or an imported deck's) first. It leaves every deck out but A, checks the waiting line and the zero-deck state,
// reloads (the pick is remembered), starts a session, and sees it take A's card only, then end "empty". Local only.
test.skip(!!process.env.E2E_BASE_URL, "seeds local D1 with wrangler");

const WRANGLER = path.resolve("node_modules/.bin/wrangler");
const sql = (command: string) => execFileSync(WRANGLER, ["d1", "execute", "tango", "--local", "--command", command], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const RUN = Date.now().toString(36).toUpperCase();
const CONFIG = `dc_e2e_daily_${RUN}`;
const A = { deck: `d_e2e_daily_a_${RUN}`, name: `E2E Daily A ${RUN}`, note: `n_e2e_daily_a_${RUN}`, card: `c_e2e_daily_a_${RUN}`, position: -1 };
const B = { deck: `d_e2e_daily_b_${RUN}`, name: `E2E Daily B ${RUN}`, note: `n_e2e_daily_b_${RUN}`, card: `c_e2e_daily_b_${RUN}`, position: -2 };
let sessionId: string | null = null;

function adminToken() {
  return process.env.ADMIN_TOKEN ?? fs.readFileSync(".dev.vars", "utf8").match(/^ADMIN_TOKEN=(.+)$/m)![1].trim();
}
async function insert(request: APIRequestContext, table: string, rows: Record<string, unknown>[]) {
  const res = await request.post("/api/admin/import", { headers: { authorization: `Bearer ${adminToken()}` }, data: { op: "insert", table, rows } });
  expect(res.status(), await res.text()).toBe(200);
}

test.beforeAll(async ({ request, baseURL }) => {
  await setButtonMode(request, baseURL, "pass_fail");
  const now = Date.now();
  const fsrs = JSON.stringify([0.2172, 1.1771, 3.2602, 16.1507, 7.0114, 0.57, 2.0966, 0.0069, 1.5261, 0.112, 1.0178, 1.849, 0.1133, 0.3127, 2.2934, 0.2191, 3.0004, 0.7536, 0.3332, 0.1437, 0.2]);
  await insert(request, "deck_configs", [
    { id: CONFIG, name: "e2e daily", new_per_day: 0, reviews_per_day: 50, learn_steps_json: "[1,10]", relearn_steps_json: "[10]", desired_retention: 0.9, fsrs_params_json: fsrs, max_interval: 36500, leech_threshold: 8, updated_at: now },
  ]);
  await insert(
    request,
    "decks",
    [A, B].map((d) => ({ id: d.deck, name: d.name, config_id: CONFIG, position: d.position })),
  );
  await insert(
    request,
    "notes",
    [A, B].map((d, i) => ({ id: d.note, word_form: i ? "電車" : "学校", reading: i ? "でんしゃ" : "がっこう", sentence: `${d.name}の文。`, tags_json: "[]", created_at: now, updated_at: now })),
  );
  await insert(
    request,
    "cards",
    [A, B].map((d) => ({ id: d.card, note_id: d.note, deck_id: d.deck, type: "review", queue: "review", due_day: 0, interval_days: 10, stability: 12, reps: 5, updated_at: now })),
  );
});

test.afterAll(() => {
  const cards = `'${A.card}', '${B.card}'`;
  sql(
    `DELETE FROM reviews WHERE card_id IN (${cards}); DELETE FROM cards WHERE id IN (${cards}); DELETE FROM notes WHERE id IN ('${A.note}', '${B.note}'); ` +
      `DELETE FROM decks WHERE id IN ('${A.deck}', '${B.deck}'); DELETE FROM deck_configs WHERE id = '${CONFIG}';` +
      (sessionId ? ` DELETE FROM study_sessions WHERE id = '${sessionId}';` : ""),
  );
});

test("Daily session: pick the decks; the waiting line, the start button and the session follow the pick", async ({ page }) => {
  await page.goto("/");
  const card = page.getByTestId("daily-session");
  const chips = card.getByTestId("daily-deck");
  const chipA = chips.filter({ hasText: A.name });
  const chipB = chips.filter({ hasText: B.name });
  await expect(chipA).toHaveAttribute("aria-pressed", "true");
  await expect(chipB).toHaveAttribute("aria-pressed", "true");
  await expect(chipA.locator(".c-due")).toHaveText("1");

  // Leave out every deck but A: the waiting line counts A only.
  for (const chip of await chips.all()) {
    if ((await chip.textContent())?.includes(A.name)) continue;
    await chip.click();
    await expect(chip).toHaveAttribute("aria-pressed", "false");
  }
  const waiting = card.getByTestId("daily-waiting");
  await expect(waiting).toHaveText("0 new · 1 due");

  // None picked: the button says so and is off.
  await chipA.click();
  await expect(waiting).toHaveText("0 new · 0 due");
  await expect(card.getByRole("button", { name: "Pick a deck to start" })).toBeDisabled();

  // Remembered on this device across a reload.
  await page.reload();
  await expect(chipA).toHaveAttribute("aria-pressed", "false");
  await expect(chipB).toHaveAttribute("aria-pressed", "false");
  await chipA.click();
  await expect(waiting).toHaveText("0 new · 1 due");

  await card.getByRole("radio", { name: "10 min" }).click();
  await card.getByRole("button", { name: "Start 10-min session" }).click();
  await expect(page).toHaveURL(/\/session$/);
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("tango.session")!) as { id: string; decks?: string[] });
  sessionId = saved.id;
  expect(saved.decks).toEqual([A.deck]);

  // B and the imported decks come first in Decks order, but the session takes A's card only, then ends: nothing else.
  const review = page.locator(".review");
  await expect(review).toHaveAttribute("data-card-id", A.card);
  await page.keyboard.press("Space");
  await expect(review).toHaveAttribute("data-side", "back");
  const answered = page.waitForResponse((r) => r.url().includes("/api/review/answer"));
  await page.keyboard.press("Space");
  expect((await (await answered).json()).ok).toBe(true);
  const done = page.getByTestId("session-done");
  await expect(done).toBeVisible();
  await expect(done).toContainText("1 card");
  await expect(done).toContainText("the session's decks are done for today");
});
