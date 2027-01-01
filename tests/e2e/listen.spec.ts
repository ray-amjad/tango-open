import { expect, test, type Page } from "@playwright/test";

// Needs the 聴く fixture book: `pnpm seed:listen` first.
const book = (page: Page) => page.evaluate(() => (document.getElementById("listen-audio") as HTMLAudioElement).paused);

test("flashcards stop the audiobook, and coming back to the tab does not start it", async ({ page, context }) => {
  await page.goto("/listen");
  await page.locator('a[href^="/listen/book/"], .ls-book, .ls-cover').first().click();
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(() => book(page)).toBe(false);
  await page.evaluate(() => {
    history.pushState(null, "", "/review/none");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  await expect.poll(() => book(page)).toBe(true);
  const other = await context.newPage();
  await other.goto("/login");
  await other.close();
  await page.bringToFront();
  await page.waitForTimeout(1000);
  expect(await book(page)).toBe(true);
  await page.goBack();
  expect(await book(page)).toBe(true);
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(() => book(page)).toBe(false);
});
