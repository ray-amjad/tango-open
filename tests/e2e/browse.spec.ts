import { expect, test } from "@playwright/test";

test("browse search finds a note by word and opens it", async ({ page }) => {
  const { results } = await (await page.request.get("/api/notes?limit=20")).json();
  const target = results.find((r: { wordForm: string }) => r.wordForm.length >= 2) ?? results[0];

  await page.goto("/browse");
  await expect(page.locator(".result").first()).toBeVisible();
  await page.getByPlaceholder(/Search word/).fill(target.wordForm);
  const hit = page.locator(".result", { has: page.locator(".w", { hasText: target.wordForm }) }).first();
  await expect(hit).toBeVisible();
  await expect(page.locator(".result .w").first()).toContainText(target.wordForm);
  await hit.click();
  await expect(page).toHaveURL(/\/notes\//);
  await expect(page.getByLabel("Word")).toHaveValue(target.wordForm);
});

test("browse tag: search and no-match message", async ({ page }) => {
  await page.goto("/browse");
  const search = page.getByPlaceholder(/Search word/);
  await search.fill("zzqx-no-such-note-zzqx");
  await expect(page.getByText("No matches")).toBeVisible();
  await search.fill("tag:sample");
  await expect(page.locator(".result").first()).toBeVisible();
});
