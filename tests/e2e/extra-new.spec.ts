import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, test, type APIRequestContext } from "@playwright/test";

// The + on a Decks row (pages/Decks.tsx): more new cards from one deck for today only, end to end. The test brings a deck
// of its own, placed first, with a limit of 1 new card a day and 4 unseen: + must not open the reviewer, +10 clamps to the
// 3 that are left, the row, the Daily session line and the reviewer's queue all count 4, and Undo puts it back. Local only.
test.skip(!!process.env.E2E_BASE_URL, "seeds local D1 with wrangler");

const WRANGLER = path.resolve("node_modules/.bin/wrangler");
const sql = (command: string) => execFileSync(WRANGLER, ["d1", "execute", "tango", "--local", "--command", command], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const RUN = Date.now().toString(36).toUpperCase();
const CONFIG = `dc_e2e_extra_${RUN}`;
const DECK = `d_e2e_extra_${RUN}`;
const NAME = `E2E Extra ${RUN}`;
const IDS = [0, 1, 2, 3].map((i) => ({ note: `n_e2e_extra_${RUN}_${i}`, card: `c_e2e_extra_${RUN}_${i}` }));

function adminToken() {
  return process.env.ADMIN_TOKEN ?? fs.readFileSync(".dev.vars", "utf8").match(/^ADMIN_TOKEN=(.+)$/m)![1].trim();
}
async function insert(request: APIRequestContext, table: string, rows: Record<string, unknown>[]) {
  const res = await request.post("/api/admin/import", { headers: { authorization: `Bearer ${adminToken()}` }, data: { op: "insert", table, rows } });
  expect(res.status(), await res.text()).toBe(200);
}

test.beforeAll(async ({ request }) => {
  const now = Date.now();
  const fsrs = JSON.stringify([0.2172, 1.1771, 3.2602, 16.1507, 7.0114, 0.57, 2.0966, 0.0069, 1.5261, 0.112, 1.0178, 1.849, 0.1133, 0.3127, 2.2934, 0.2191, 3.0004, 0.7536, 0.3332, 0.1437, 0.2]);
  await insert(request, "deck_configs", [
    { id: CONFIG, name: "e2e extra", new_per_day: 1, reviews_per_day: 50, learn_steps_json: "[1,10]", relearn_steps_json: "[10]", desired_retention: 0.9, fsrs_params_json: fsrs, max_interval: 36500, leech_threshold: 8, updated_at: now },
  ]);
  await insert(request, "decks", [{ id: DECK, name: NAME, config_id: CONFIG, position: -10 }]);
  await insert(request, "notes", IDS.map((x, i) => ({ id: x.note, word_form: "学校", reading: "がっこう", sentence: `文${i}。`, tags_json: "[]", created_at: now, updated_at: now })));
  await insert(request, "cards", IDS.map((x, i) => ({ id: x.card, note_id: x.note, deck_id: DECK, type: "new", queue: "new", new_position: i, updated_at: now })));
});

test.afterAll(() => {
  const cards = IDS.map((x) => `'${x.card}'`).join(", ");
  const notes = IDS.map((x) => `'${x.note}'`).join(", ");
  sql(
    `DELETE FROM reviews WHERE card_id IN (${cards}); DELETE FROM cards WHERE id IN (${cards}); DELETE FROM notes WHERE id IN (${notes}); ` +
      `DELETE FROM deck_day_extras WHERE deck_id = '${DECK}'; DELETE FROM decks WHERE id = '${DECK}'; DELETE FROM deck_configs WHERE id = '${CONFIG}';`,
  );
});

test("Decks: + on a row adds new cards for today, clamped to the unseen ones, everywhere counts go; Undo takes them back", async ({ page, request }) => {
  await page.goto("/");
  const row = page.getByTestId("deck-row").filter({ hasText: NAME });
  const link = row.getByTestId("deck");
  await expect(link).toHaveAttribute("href", `/review/${DECK}`);
  await expect(link.locator(".c-new")).toHaveText("1");
  await expect(row.getByTestId("deck-badge")).toHaveCount(0);

  // Only this deck in the Daily session, so its waiting line is this deck's.
  const daily = page.getByTestId("daily-session");
  for (const chip of await daily.getByTestId("daily-deck").all()) {
    if ((await chip.textContent())?.includes(NAME)) continue;
    if ((await chip.getAttribute("aria-pressed")) === "true") await chip.click();
  }
  const waiting = daily.getByTestId("daily-waiting");
  await expect(waiting).toHaveText("1 new · 0 due");

  // + opens the chips and stays on the page.
  const plus = row.getByTestId("deck-plus");
  await plus.click();
  await expect(page).toHaveURL(/\/$/);
  await expect(plus).toHaveAttribute("aria-expanded", "true");
  const note = row.getByTestId("deck-extra-note");
  await expect(note).toHaveText("+0 new today · 3 unseen left");

  // +10 clamps to the 3 unseen cards past today's limit.
  const saved = page.waitForResponse((r) => r.url().endsWith(`/api/decks/${DECK}/extra-new`));
  await row.getByRole("button", { name: "+10" }).click();
  expect((await saved).status()).toBe(200);
  await expect(row.getByTestId("deck-badge")).toHaveText("+3 today");
  await expect(link.locator(".c-new")).toHaveText("4");
  await expect(note).toContainText("+3 new today · 0 unseen left");
  await expect(row.getByRole("button", { name: "+5" })).toBeDisabled();
  await expect(waiting).toHaveText("4 new · 0 due");

  // The reviewer's queue serves all four.
  const q = await (await request.get(`/api/review/queue?deck=${DECK}&n=12`)).json();
  expect(q.counts.new).toBe(4);
  expect(q.cards.map((c: { card: { id: string } }) => c.card.id)).toEqual(IDS.map((x) => x.card));

  // Kept on reload (the server has it), then Undo.
  await page.reload();
  await expect(row.getByTestId("deck-badge")).toHaveText("+3 today");
  await plus.click();
  await row.getByRole("button", { name: "Undo" }).click();
  await expect(row.getByTestId("deck-badge")).toHaveCount(0);
  await expect(link.locator(".c-new")).toHaveText("1");
  await expect(note).toHaveText("+0 new today · 3 unseen left");

  // + again folds the row; the link still opens the reviewer.
  await plus.click();
  await expect(row.getByTestId("deck-extra")).toHaveCount(0);
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/review/${DECK}$`));
});
