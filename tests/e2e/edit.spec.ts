import { expect, test } from "@playwright/test";
import { cardId, MAIN_DECK, openReview, origin, queueItem, setButtonMode } from "./helpers";

test("edit from the reviewer, save, and see the change on the same card", async ({ page, request, baseURL }) => {
  await setButtonMode(request, baseURL, "pass_fail");
  const review = await openReview(page);
  const id = await cardId(page);
  const { note } = await queueItem(page.request, id!);
  const marker = `E2E編集${Date.now()}`;

  await page.keyboard.press("e");
  await expect(page).toHaveURL(new RegExp(`/notes/${note.id}$`));
  const explanation = page.getByLabel("Explanation (HTML)");
  await expect(explanation).toHaveValue(note.explanationHtml);
  await explanation.fill(`${note.explanationHtml}<p>${marker}</p>`);
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();

  try {
    // Back returns to the same card, not a new random one.
    await page.getByRole("button", { name: "Back" }).click();
    await expect(page).toHaveURL(new RegExp(`/review/${MAIN_DECK}\\?card=${id}$`));
    await expect(review).toHaveAttribute("data-card-id", id!);
    await page.keyboard.press("Space");
    await expect(page.locator(".explanation")).toContainText(marker);

    // A reload keeps the card too, and the editor shows the saved value.
    await page.reload();
    await expect(review).toHaveAttribute("data-card-id", id!);
    await page.goto(`/notes/${note.id}`);
    await expect(page.getByLabel("Explanation (HTML)")).toHaveValue(new RegExp(marker));
  } finally {
    const cur = await (await request.get(`/api/notes/${note.id}`)).json();
    const res = await request.patch(`/api/notes/${note.id}`, {
      headers: origin(baseURL),
      data: { version: cur.note.version, explanation: note.explanationHtml },
    });
    expect(res.status()).toBe(200);
  }
});

test("the editor keeps a held card held on a tags-only save and releases it on a content save", async ({ page, request, baseURL }) => {
  const { results } = await (await request.get("/api/notes?limit=1")).json();
  const n = results[0];
  const held = await request.patch(`/api/notes/${n.id}`, { headers: origin(baseURL), data: { ai_instructions: "E2E: fix the English" } });
  expect(held.status()).toBe(200);
  const aiNote = async () => (await (await request.get(`/api/notes/${n.id}`)).json()).note.aiInstructions;
  try {
    await page.goto(`/notes/${n.id}`);
    const heldLine = page.getByText("Held out of review until the AI fixes it");
    await expect(heldLine).toBeVisible();

    const tags = page.getByLabel("Tags (space-separated)");
    await tags.fill(`${await tags.inputValue()} e2e_tag`);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    await expect(heldLine).toBeVisible();
    expect(await aiNote()).toBe("E2E: fix the English");

    const english = page.getByLabel("English (HTML)");
    await english.fill(`${await english.inputValue()} `);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Saved · released to review")).toBeVisible();
    await expect(heldLine).toBeHidden();
    expect(await aiNote()).toBe("");
  } finally {
    const cur = await (await request.get(`/api/notes/${n.id}`)).json();
    const res = await request.patch(`/api/notes/${n.id}`, {
      headers: origin(baseURL),
      data: { version: cur.note.version, english: n.englishHtml, tags: n.tags, ai_instructions: n.aiInstructions },
    });
    expect(res.status()).toBe(200);
  }
});

test("a stale version is refused with 409 instead of overwriting", async ({ request, baseURL }) => {
  const { results } = await (await request.get("/api/notes?limit=1")).json();
  const n = results[0];
  const res = await request.patch(`/api/notes/${n.id}`, { headers: origin(baseURL), data: { version: n.version - 1, reading: n.reading } });
  expect(res.status()).toBe(409);
});
