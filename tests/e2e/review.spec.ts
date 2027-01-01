import { expect, test } from "@playwright/test";
import { cardId, MAIN_DECK, openReview, origin, plays, queueItem, setButtonMode, setRevealAudio, spyOnAudio } from "./helpers";

test.beforeEach(async ({ request, baseURL }) => {
  await setButtonMode(request, baseURL, "pass_fail");
  await setRevealAudio(request, baseURL, "explanation");
});

test("keyboard: space reveals and passes, 1 fails, z undoes, r replays, e edits", async ({ page }) => {
  await spyOnAudio(page);
  const requested: string[] = [];
  page.on("request", (r) => requested.push(new URL(r.url()).pathname));
  const review = await openReview(page);
  const first = await cardId(page);

  // Front is the listening card: reading and sentence audio, no sentence text.
  await expect(review).toHaveAttribute("data-side", "front");
  await expect(page.locator(".word.front")).toBeVisible();
  await expect(page.locator(".sentence")).toHaveCount(0);
  // The single <audio> element was asked to play the sentence audio, and fetched it.
  const { note: front } = await queueItem(page.request, first!);
  const audioUrl = new URL(front.sentenceAudioUrl, "http://x").pathname;
  await expect.poll(() => plays(page)).toEqual([audioUrl]);
  await expect.poll(() => requested).toContain(audioUrl);

  await page.keyboard.press("Space");
  await expect(review).toHaveAttribute("data-side", "back");
  await expect(page.locator(".sentence")).toBeVisible();
  await expect(page.getByRole("button", { name: /Fail$/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Pass$/ })).toBeVisible();

  await page.keyboard.press("Space");
  await expect(review).not.toHaveAttribute("data-card-id", first!);
  await expect(review).toHaveAttribute("data-side", "front");

  // Fail the next card, then undo: the same card comes back on its front, counts restored.
  const second = await cardId(page);
  const countsBefore = await page.locator(".topbar .counts").textContent();
  await page.keyboard.press("Space");
  await expect(review).toHaveAttribute("data-side", "back");
  const failed = page.waitForResponse((r) => r.url().includes("/api/review/answer"));
  await page.keyboard.press("1");
  expect((await (await failed).json()).ok).toBe(true);
  await expect(review).not.toHaveAttribute("data-card-id", second!);

  await page.keyboard.press("z");
  await expect(page.locator(".toast")).toHaveText("Undone");
  await expect(review).toHaveAttribute("data-card-id", second!);
  await expect(review).toHaveAttribute("data-side", "front");
  await expect(page.locator(".topbar .counts")).toHaveText(countsBefore!);

  // r replays the sentence audio.
  const n = (await plays(page)).length;
  await page.keyboard.press("r");
  await expect.poll(async () => (await plays(page)).length).toBeGreaterThan(n);

  // e opens the editor for this card's note.
  const { note } = await queueItem(page.request, second!);
  await page.keyboard.press("e");
  await expect(page).toHaveURL(new RegExp(`/notes/${note.id}$`));
  await expect(page.getByLabel("Word")).toHaveValue(note.wordForm);
});

test("turning over plays only the explanation; with \"both\" the sentence replays first", async ({ page, request, baseURL }) => {
  await spyOnAudio(page);
  const review = await openReview(page);
  const id = await cardId(page);
  const { note } = await queueItem(page.request, id!);
  // Buffered cards play from blob: URLs, so this counts plays rather than comparing addresses.
  const count = async () => (await plays(page)).length;
  await expect.poll(count).toBe(1);
  await page.keyboard.press("Space");
  await expect(review).toHaveAttribute("data-side", "back");
  await expect(page.locator(".word")).toContainText(note.wordForm);
  if (note.explanationAudioUrl) {
    // It cuts the front's sentence short and plays the explanation at once; the sentence is not replayed.
    await expect.poll(count).toBe(2);
  }

  await setRevealAudio(request, baseURL, "both");
  await page.reload();
  await expect(review).toHaveAttribute("data-side", "front");
  await expect.poll(count).toBe(1);
  await page.keyboard.press("Space");
  await expect.poll(count, { timeout: 30_000 }).toBe(note.explanationAudioUrl ? 3 : 2);
});

test("t shows the English; n leaves a note for the AI, which holds the card out of review until cleared", async ({ page, baseURL }) => {
  const review = await openReview(page);
  const id = await cardId(page);
  const { note } = await queueItem(page.request, id!);
  await page.keyboard.press("Space");
  await expect(review).toHaveAttribute("data-side", "back");
  if (note.englishHtml) {
    await expect(page.locator(".english")).not.toHaveClass(/open/);
    await page.keyboard.press("t");
    await expect(page.locator(".english")).toHaveClass(/open/);
  }

  await page.keyboard.press("n");
  const sheet = page.getByRole("dialog", { name: "Note for the AI" });
  await expect(sheet).toBeVisible();
  // Review keys are off while it is open: 1 toggles the first quick note instead of failing the card.
  await page.keyboard.press("1");
  await expect(sheet.getByRole("button", { name: "Sentence audio is bad" })).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.type("too quiet"); // typing jumps into the text box
  await expect(sheet.locator("textarea")).toHaveValue("Sentence audio is bad. too quiet");
  const saved = page.waitForResponse((r) => r.url().includes(`/api/notes/${note.id}`) && r.request().method() === "PATCH");
  await page.keyboard.press("Enter");
  expect((await saved).ok()).toBe(true);
  await expect(sheet).toBeHidden();
  // The card is held out of review until the note is cleared: it leaves at once, unanswered, and is not served.
  await expect(review).not.toHaveAttribute("data-card-id", id!);
  expect((await (await page.request.get(`/api/notes/${note.id}`)).json()).note.aiInstructions).toContain("Sentence audio is bad.");
  const held = await (await page.request.get(`/api/review/queue?deck=${MAIN_DECK}&n=12&card=${id}`)).json();
  expect(held.cards.map((c: { card: { id: string } }) => c.card.id)).not.toContain(id);
  const clear = await page.request.patch(`/api/notes/${note.id}`, { headers: origin(baseURL), data: { ai_instructions: "" } });
  expect(clear.ok()).toBe(true);
  expect((await queueItem(page.request, id!)).note.aiInstructions).toBe("");

  await page.keyboard.press("?");
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeHidden();
});

test("undo after save + Fail removes the Fail and the note for the AI, and the card comes back", async ({ page }) => {
  const review = await openReview(page);
  const id = await cardId(page);
  const { note } = await queueItem(page.request, id!);
  const before = note.aiInstructions;
  await page.keyboard.press("Space");
  await expect(review).toHaveAttribute("data-side", "back");
  await page.keyboard.press("n");
  const sheet = page.getByRole("dialog", { name: "Note for the AI" });
  await expect(sheet).toBeVisible();
  await page.keyboard.type("too quiet");
  const failed = page.waitForResponse((r) => r.url().includes("/api/review/answer"));
  await page.keyboard.press("Shift+Enter"); // save + fail
  expect((await (await failed).json()).ok).toBe(true);
  await expect(review).not.toHaveAttribute("data-card-id", id!);

  const undone = page.waitForResponse((r) => r.url().includes("/api/review/undo"));
  await page.keyboard.press("z");
  expect((await undone).ok()).toBe(true);
  await expect(review).toHaveAttribute("data-card-id", id!);
  await expect(review).toHaveAttribute("data-side", "front");
  await expect(page.getByText("Undone · note for the AI removed")).toBeVisible();
  expect((await (await page.request.get(`/api/notes/${note.id}`)).json()).note.aiInstructions).toBe(before);
});

test("Fail / Pass mode: 2 passes, 3 and 4 do nothing", async ({ page }) => {
  const review = await openReview(page);
  const first = await cardId(page);
  await page.keyboard.press("Space");
  await expect(review).toHaveAttribute("data-side", "back");
  await expect(page.getByRole("button", { name: /Pass$/ }).locator("kbd")).toHaveText("2");

  await page.keyboard.press("3");
  await page.keyboard.press("4");
  await page.waitForTimeout(300);
  await expect(review).toHaveAttribute("data-card-id", first!);
  await expect(review).toHaveAttribute("data-side", "back");

  const passed = page.waitForResponse((r) => r.url().includes("/api/review/answer"));
  await page.keyboard.press("2");
  expect((await (await passed).json()).ok).toBe(true);
  await expect(review).not.toHaveAttribute("data-card-id", first!);
  await page.keyboard.press("z");
  await expect(review).toHaveAttribute("data-card-id", first!);
});

test("4-button mode from /settings shows Again/Hard/Good/Easy with intervals", async ({ page, request, baseURL }) => {
  await page.goto("/settings");
  const saved = page.waitForResponse((r) => r.url().includes("/api/settings") && r.request().method() === "PATCH");
  await page.getByRole("button", { name: "Again / Hard / Good / Easy" }).click();
  expect((await saved).status()).toBe(200);
  try {
    const review = await openReview(page);
    const first = await cardId(page);
    await page.getByRole("button", { name: /Show answer/ }).click();
    const buttons = page.locator(".answers.four button");
    await expect(buttons).toHaveCount(4);
    for (const [i, label] of ["Again", "Hard", "Good", "Easy"].entries()) {
      await expect(buttons.nth(i)).toContainText(label);
      await expect(buttons.nth(i).locator("small")).toHaveText(/^<?\d+(\.\d+)?(m|h|d|mo|y)$/);
    }
    await page.keyboard.press("3");
    await expect(review).not.toHaveAttribute("data-card-id", first!);
    await page.keyboard.press("ControlOrMeta+z"); // Anki's undo;
    await expect(review).toHaveAttribute("data-card-id", first!);
  } finally {
    await setButtonMode(request, baseURL, "pass_fail");
  }
  await page.goto("/settings");
  await expect(page.getByRole("button", { name: "Fail / Pass" })).toHaveAttribute("aria-pressed", "true");
});

test("undo from another deck goes back to the restored card's deck", async ({ page }) => {
  const review = await openReview(page);
  const first = await cardId(page);
  await page.keyboard.press("Space");
  await expect(review).toHaveAttribute("data-side", "back");
  await page.keyboard.press("Space");
  await expect(review).not.toHaveAttribute("data-card-id", first!);

  await openReview(page, "d_deferred");
  await page.keyboard.press("z");
  await expect(page).toHaveURL(new RegExp(`/review/${MAIN_DECK}\\?card=${first}$`));
  await expect(page.locator(".review")).toHaveAttribute("data-card-id", first!);
});

test("English stays blurred until t or a tap, and on each new card", async ({ page, request, baseURL }) => {
  const review = await openReview(page);
  const id = await cardId(page);
  const { note } = await queueItem(request, id!);
  const set = (english: string, version: number) =>
    request.patch(`/api/notes/${note.id}`, { headers: origin(baseURL), data: { version, english } });
  const res = await set("<b>Test</b> English <script>x()</script>", Number(note.version));
  expect(res.status()).toBe(200);
  const { version } = (await res.json()).note;
  try {
    await page.goto(`/review/${MAIN_DECK}?card=${id}`);
    await expect(review).toHaveAttribute("data-card-id", id!);
    await page.keyboard.press("t"); // nothing to show on the front
    await page.keyboard.press("Space");
    const english = page.locator(".english");
    await expect(english).not.toHaveClass(/open/);
    await expect(english.locator(".veil")).toHaveText(/^Show English/);
    await expect(english.locator(".en")).toHaveCSS("filter", "blur(6px)");
    expect(await english.locator(".en").innerHTML()).toBe("<b>Test</b> English ");
    await page.keyboard.press("t");
    await expect(english).toHaveClass(/open/);
    await expect(english.locator(".en")).toHaveCSS("filter", "none");
    await english.click();
    await expect(english).not.toHaveClass(/open/);
    await english.click();
    await expect(english).toHaveClass(/open/);
    // Undo brings the card back on its front; revealed again, its English is blurred again.
    await page.keyboard.press("Space");
    await expect(review).not.toHaveAttribute("data-card-id", id!);
    await page.keyboard.press("z");
    await expect(review).toHaveAttribute("data-card-id", id!);
    await page.keyboard.press("Space");
    await expect(english).not.toHaveClass(/open/);
  } finally {
    expect((await set("", Number(version))).status()).toBe(200);
  }
});
