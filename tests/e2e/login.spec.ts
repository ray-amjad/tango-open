import { expect, test } from "@playwright/test";
import { clearLockout, PASSWORD } from "./helpers";

// Signed-out flows; runs after the other projects because the lockout blocks every sign-in.
test.describe.configure({ mode: "serial" });

test.beforeAll(async ({ request }) => clearLockout(request));
test.afterAll(async ({ request }) => clearLockout(request));

test("signed-out pages show the sign-in form and the API refuses", async ({ page }) => {
  // The SPA keeps the URL, so signing in lands on the page that was asked for.
  await page.goto("/review/d_main");
  await expect(page.getByPlaceholder("Password")).toBeVisible();
  await expect(page.locator(".review")).toHaveCount(0);
  expect((await page.request.get("/api/decks")).status()).toBe(401);
  expect((await page.request.get("/api/me")).status()).toBe(401);
  await page.getByPlaceholder("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator(".review")).toHaveAttribute("data-card-id", /.+/);
  await expect(page).toHaveURL(/\/review\/d_main/);
});

test("wrong password is rejected", async ({ page }) => {
  await page.goto("/login");
  await page.getByPlaceholder("Password").fill("not-the-password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("Wrong password")).toBeVisible();
  await expect(page).toHaveURL(/\/login$/);
});

test("correct password signs in and sign out works", async ({ page }) => {
  await page.goto("/login");
  await page.getByPlaceholder("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Decks" })).toBeVisible();
  await page.getByRole("link", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.goto("/");
  await expect(page.getByPlaceholder("Password")).toBeVisible();
});

test("10 failures lock sign-in, even with the right password", async ({ page, request }) => {
  await clearLockout(request);
  // Attempts are counted per 15-minute window; don't straddle a boundary.
  const window = 15 * 60_000;
  const left = window - (Date.now() % window);
  if (left < 20_000) await page.waitForTimeout(left + 500);

  for (let i = 0; i < 10; i++) {
    const res = await request.post("/api/login", { data: { password: `wrong-${i}` } });
    expect(res.status(), `attempt ${i + 1}`).toBe(401);
  }
  await page.goto("/login");
  await page.getByPlaceholder("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("Too many attempts; wait 15 minutes")).toBeVisible();
  expect((await request.post("/api/login", { data: { password: PASSWORD } })).status()).toBe(429);

  await clearLockout(request);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Decks" })).toBeVisible();
});
