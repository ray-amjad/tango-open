import { expect, test } from "@playwright/test";

test("deck list renders the same due counts as the API", async ({ page }) => {
  await page.goto("/");
  const { decks } = await (await page.request.get("/api/decks")).json();
  expect(decks.slice(0, 2).map((d: { name: string }) => d.name)).toEqual(["Main", "Deferred"]);
  const rows = page.getByTestId("deck");
  await expect(rows).toHaveCount(decks.length);
  for (const [i, d] of decks.entries()) {
    const row = rows.nth(i);
    await expect(row.locator(".name")).toHaveText(d.name);
    await expect(row.locator(".c-new")).toHaveText(String(d.counts.new));
    await expect(row.locator(".c-learn")).toHaveText(String(d.counts.learning));
    await expect(row.locator(".c-due")).toHaveText(String(d.counts.review));
    await expect(row).toHaveAttribute("href", `/review/${d.id}`);
  }
});
