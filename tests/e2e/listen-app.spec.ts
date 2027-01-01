import { expect, test, type Page } from "@playwright/test";

// The iPhone app parts of 聴く. Needs the fixture book: `pnpm seed:listen` first.
const sound = (page: Page) =>
  page.evaluate(() => {
    const a = document.getElementById("listen-audio") as HTMLAudioElement;
    return { local: a.src.startsWith("blob:"), ms: a.currentTime * 1000, paused: a.paused };
  });
const waiting = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<{ fromMs: number; toMs: number }[]>((ok) => {
        const r = indexedDB.open("tango", 1);
        r.onsuccess = () => {
          const q = r.result.transaction("heard").objectStore("heard").getAll();
          q.onsuccess = () => ok(q.result);
        };
      }),
  );

test("a downloaded chapter opens and plays without signal, and what was heard is sent once, later", async ({ page, context }) => {
  await page.goto("/listen");
  await page.waitForFunction(() => navigator.serviceWorker.controller);
  await page.locator(".ls-book").first().click();
  await page.getByRole("button", { name: "Chapters and downloads" }).click();
  await page.getByRole("button", { name: /^Download book/ }).click();
  await expect(page.getByText("On this phone")).toBeVisible();

  await context.setOffline(true);
  await page.goto("/listen");
  await expect(page.getByText("No signal. The ones with a green mark play without it.")).toBeVisible();
  await page.locator(".ls-book:not(.away)").first().click();
  await expect(page.locator(".ls-row").first()).toBeVisible();
  await page.getByLabel("Position").evaluate((e: HTMLInputElement) => {
    e.value = "2000";
    e.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const speed = page.getByRole("button", { name: "Playback speed" });
  const rate = () => page.evaluate(() => (document.getElementById("listen-audio") as HTMLAudioElement).playbackRate);
  do await speed.click();
  while ((await rate()) === 1);
  const chosen = await rate();
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await page.waitForTimeout(3000);
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  const at = await sound(page);
  expect(at.local).toBe(true);
  await expect.poll(async () => (await waiting(page)).length).toBe(1);
  const [span] = await waiting(page);
  expect(Math.abs(span.fromMs - 2000)).toBeLessThan(300);
  expect(Math.abs(span.toMs - at.ms)).toBeLessThan(300);

  const sent: number[] = [];
  page.on("request", (r) => void (r.url().endsWith("/api/heard") && sent.push(r.postDataJSON().spans.length)));
  await context.setOffline(false);
  await expect.poll(async () => (await waiting(page)).length).toBe(0);
  expect(sent).toEqual([1]);

  // The speed is kept, and the button says the speed it really plays at.
  await page.goto("/listen");
  await page.locator(".ls-book:not(.away)").first().click();
  await expect(page.locator(".ls-row").first()).toBeVisible();
  await expect.poll(rate).toBe(chosen);
  await expect(speed).toHaveText(`${chosen}×`);
});
