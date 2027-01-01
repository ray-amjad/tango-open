import { expect, test as setup } from "@playwright/test";
import { clearLockout, PASSWORD } from "./helpers";

setup("sign in once for the other projects", async ({ page, request }) => {
  await clearLockout(request);
  await page.goto("/login");
  await page.getByPlaceholder("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Decks" })).toBeVisible();
  await page.context().storageState({ path: "tests/e2e/.auth/session.json" });
});
