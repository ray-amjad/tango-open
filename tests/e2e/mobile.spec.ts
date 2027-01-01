import { expect, test, type Locator, type Page } from "@playwright/test";
import { cardId, openReview, setButtonMode } from "./helpers";

async function startAudio(page: Page) {
  // iOS refuses autoplay until a gesture; the reviewer then offers a one-tap unlock.
  const unlock = page.getByRole("button", { name: "Tap to start audio" });
  if (await unlock.isVisible()) await unlock.tap();
  await expect(unlock).toBeHidden();
}

async function box(l: Locator) {
  const b = await l.boundingBox();
  expect(b).not.toBeNull();
  return b!;
}

/** The pill floats over the scroller; at full scroll nothing in the card may sit under it. */
async function expectPillClear(page: Page) {
  await page.locator(".card-scroll").evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await page.waitForTimeout(100);
  const pill = await box(page.locator(".pill"));
  const bottom = await page.locator(".card").evaluate((card) =>
    Math.max(
      ...[...card.querySelectorAll("*")]
        .filter((e) => e.checkVisibility()) // skips hidden elements
        .map((e) => e.getBoundingClientRect())
        .filter((r) => r.height > 0)
        .map((r) => r.bottom),
    ),
  );
  expect(bottom, "card content ends above the answer pill").toBeLessThanOrEqual(pill.y);
  const vw = page.viewportSize()!.width;
  expect(pill.x).toBeGreaterThanOrEqual(0);
  expect(pill.x + pill.width).toBeLessThanOrEqual(vw);
  expect(await page.evaluate(() => document.documentElement.scrollWidth), "no sideways scroll").toBeLessThanOrEqual(vw);
}

test("taps on a phone: show, pass, fail, undo; the pill never covers the card", async ({ page, request, baseURL }) => {
  await setButtonMode(request, baseURL, "pass_fail");
  const review = await openReview(page);
  await startAudio(page);
  const first = await cardId(page);

  const play = await box(page.locator(".play.big"));
  const pill = await box(page.locator(".pill"));
  expect(play.y + play.height).toBeLessThan(pill.y);

  await page.getByRole("button", { name: /Show answer/ }).tap();
  await expect(review).toHaveAttribute("data-side", "back");
  await expectPillClear(page);
  const pass = page.getByRole("button", { name: /Pass$/ });
  const fail = page.getByRole("button", { name: /Fail$/ });
  for (const b of [pass, fail]) expect((await box(b)).height, "thumb-sized target").toBeGreaterThanOrEqual(44);

  await pass.tap();
  // A second tap straight after Pass lands on Show answer; it is ignored, so the next card's answer stays hidden.
  await page.getByRole("button", { name: /Show answer/ }).tap();
  await expect(review).not.toHaveAttribute("data-card-id", first!);
  await expect(review).toHaveAttribute("data-side", "front");
  const second = await cardId(page);
  await page.waitForTimeout(300);
  await page.getByRole("button", { name: /Show answer/ }).tap();
  await expect(review).toHaveAttribute("data-side", "back");
  await expectPillClear(page);
  await fail.tap();
  await expect(review).not.toHaveAttribute("data-card-id", second!);

  await page.getByRole("button", { name: "Undo" }).tap();
  await expect(review).toHaveAttribute("data-card-id", second!);
  await expect(review).toHaveAttribute("data-side", "front");
});

test("tap zones: either half shows the answer, then right passes and left fails", async ({ page, request, baseURL }) => {
  await setButtonMode(request, baseURL, "pass_fail");
  const review = await openReview(page);
  await startAudio(page);
  const vw = page.viewportSize()!.width;
  // On the word itself: card, not a control.
  const y = 120;
  const left = { x: vw * 0.15, y };
  const right = { x: vw * 0.62, y };

  const first = await cardId(page);
  await page.touchscreen.tap(left.x, left.y);
  await expect(review).toHaveAttribute("data-side", "back");
  await expect(review).toHaveAttribute("data-card-id", first!); // revealing never answers
  await page.waitForTimeout(350);
  const passed = page.waitForResponse((r) => r.url().includes("/api/review/answer"));
  await page.touchscreen.tap(right.x, right.y);
  expect((await passed).request().postDataJSON().grade).toBe(3);
  await expect(page.locator(".zone-flash.r")).toBeAttached();
  await expect(review).not.toHaveAttribute("data-card-id", first!);

  const second = await cardId(page);
  await page.waitForTimeout(350); // a tap right after answering is ignored, like on Show answer
  await page.touchscreen.tap(right.x, right.y);
  await expect(review).toHaveAttribute("data-side", "back");
  // A second tap straight after revealing is ignored.
  await page.touchscreen.tap(left.x, left.y);
  await expect(review).toHaveAttribute("data-card-id", second!);
  await page.waitForTimeout(350);
  const failed = page.waitForResponse((r) => r.url().includes("/api/review/answer"));
  await page.touchscreen.tap(left.x, left.y);
  expect((await failed).request().postDataJSON().grade).toBe(1);
  await expect(review).not.toHaveAttribute("data-card-id", second!);

  // The undo button in the bottom bar is a control, not a zone.
  await page.getByRole("button", { name: "Undo" }).tap();
  await expect(review).toHaveAttribute("data-card-id", second!);
  await expect(review).toHaveAttribute("data-side", "front");
});

test("deck list, browse, the Shadow and the Watch tabs fit a phone screen", async ({ page }) => {
  for (const path of ["/", "/browse", "/settings", "/shadow", "/watch", "/watch/history", "/watch/saved", "/watch/domains"]) {
    await page.goto(path);
    await expect(page.locator("main, .page").first()).toBeVisible();
    const vw = page.viewportSize()!.width;
    expect(await page.evaluate(() => document.documentElement.scrollWidth), path).toBeLessThanOrEqual(vw);
  }
});
