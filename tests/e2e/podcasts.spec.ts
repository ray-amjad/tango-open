import { expect, test, type Page } from "@playwright/test";

// 聴く's podcasts. Needs the fixture show: `pnpm seed:listen` first.
const rows = (page: Page) => page.locator(".ls-ep");
const openShow = async (page: Page) => {
  await page.goto("/listen");
  await page.getByRole("tab", { name: "Podcasts" }).click();
  await page.locator(".ls-book", { hasText: "テスト番組" }).click();
  await expect(rows(page)).toHaveCount(3);
};

test("an old episode is added and taken out again, and a failed one says why", async ({ page }) => {
  await openShow(page);
  await expect(rows(page).nth(2)).toContainText("The transcription failed");
  await page.getByRole("button", { name: "Add 第2回 駅" }).click();
  await expect(rows(page).nth(1)).toContainText("Processed tonight");
  await page.reload();
  await page.getByRole("button", { name: /第2回 駅 is queued/ }).click();
  await expect(page.getByRole("button", { name: "Add 第2回 駅" })).toBeVisible();
});

test("a link without a feed is refused in plain words, and the text stays", async ({ page }) => {
  await page.goto("/listen");
  await page.getByRole("tab", { name: "Podcasts" }).click();
  await page.getByLabel("Podcast link").fill("not a link");
  await page.getByRole("button", { name: "Follow", exact: true }).click();
  await expect(page.locator(".ls-follow-form .error")).toContainText("That is not a link");
  await expect(page.getByLabel("Podcast link")).toHaveValue("not a link");
});

test("when Apple refuses Tango's server, the browser asks Apple and follows again with its answer", async ({ page }) => {
  const ask = "https://itunes.apple.com/lookup?id=1&country=jp&entity=podcast";
  const sent: unknown[] = [];
  await page.route("**/api/listen/podcasts", async (r) => {
    if (r.request().method() !== "POST") return r.continue();
    const b = r.request().postDataJSON();
    sent.push(b.apple ?? null);
    return b.apple ? r.fulfill({ status: 422, json: { error: "Got Apple's answer" } }) : r.fulfill({ status: 502, json: { error: "Apple Podcasts is not answering Tango", askApple: ask } });
  });
  // Through the real content policy: a blocked call would never reach this route.
  await page.route("https://itunes.apple.com/**", (r) => r.fulfill({ body: '{"results":[]}', headers: { "access-control-allow-origin": "*" } }));
  await page.goto("/listen");
  await page.getByRole("tab", { name: "Podcasts" }).click();
  await page.getByLabel("Podcast link").fill("https://podcasts.apple.com/jp/podcast/x/id1");
  await page.getByRole("button", { name: "Follow", exact: true }).click();
  await expect(page.locator(".ls-follow-form .error")).toContainText("Got Apple's answer");
  expect(sent).toEqual([null, { url: ask, body: '{"results":[]}' }]);
});

test("the monthly limit is changed on the shelf and shows what it costs at most", async ({ page }) => {
  await page.goto("/listen");
  await page.getByRole("tab", { name: "Podcasts" }).click();
  for (const h of ["12", "30"]) {
    await page.getByRole("button", { name: "Change the limit" }).click();
    await page.getByLabel("Hours a month").fill(h);
    await expect(page.getByText(`at most $${(Number(h) * 0.23).toFixed(2)}`)).toBeVisible();
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.locator(".ls-limit")).toContainText(`of ${h} h`);
  }
});

test("an episode plays in the book's player, with furigana, and English only once it is turned on", async ({ page }) => {
  const asked: { from: number; count: number }[] = [];
  await page.route("**/api/listen/tracks/*/translate", async (r) => {
    asked.push(r.request().postDataJSON());
    await r.fulfill({ json: { translations: { 0: "EN zero", 1: "EN one", 2: "EN two" } } });
  });
  await openShow(page);
  await page.getByRole("button", { name: "Play 第3回 コンビニ" }).click();
  await expect(page.locator(".ls-row")).toHaveCount(3);
  await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
  await expect(page.locator(".ls-row").first().locator(".rt").first()).toHaveText("まえ");
  await page.getByRole("button", { name: "Furigana" }).click();
  await expect(page.locator(".ls-row .rt")).toHaveCount(0);
  await page.getByRole("button", { name: "Furigana" }).click();
  expect(asked).toEqual([]);
  await page.getByRole("button", { name: "English under each line" }).click();
  await expect(page.getByText("EN one")).toBeVisible();
  expect(asked).toHaveLength(1);
  // The setting is one for books and podcasts, and it stays.
  await page.waitForTimeout(1500);
  await page.getByRole("link", { name: "Library" }).click(); // not a reload: the episode stays loaded
  await expect(page.locator(".ls-cont").first()).toContainText("第3回 コンビニ");
  await page.getByRole("tab", { name: "Books" }).click();
  await page.locator(".ls-book", { hasText: "朝のコンビニ" }).first().click();
  await expect(page.getByRole("button", { name: "English under each line" })).toHaveAttribute("aria-pressed", "true");
  // Going from the episode to the book keeps each one's own place.
  await expect(page.locator(".ls-row")).toHaveCount(3);
  await page.getByRole("link", { name: "Library" }).click();
  const book = page.locator(".ls-cont", { hasText: "朝のコンビニ" });
  await expect(page.locator(".ls-cont", { hasText: "テスト番組" })).toContainText("第3回 コンビニ");
  await expect(book.getByText("第3回 コンビニ")).toHaveCount(0);
});

test("a queued episode says when the month's limit keeps it waiting", async ({ page }) => {
  const limit = async (h: string) => {
    await page.goto("/listen");
    await page.getByRole("tab", { name: "Podcasts" }).click();
    await page.getByRole("button", { name: "Change the limit" }).click();
    await page.getByLabel("Hours a month").fill(h);
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.locator(".ls-limit")).toContainText(`of ${h} h`);
  };
  await limit("0");
  await openShow(page);
  await page.getByRole("button", { name: "Add 第2回 駅" }).click();
  await expect(rows(page).nth(1)).toContainText("Over this month's limit");
  await limit("30");
  await openShow(page);
  await expect(rows(page).nth(1)).toContainText("Processed tonight");
  await page.getByRole("button", { name: /第2回 駅 is queued/ }).click();
  await expect(page.getByRole("button", { name: "Add 第2回 駅" })).toBeVisible();
});
