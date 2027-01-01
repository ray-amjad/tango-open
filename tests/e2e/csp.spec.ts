import { expect, test } from "@playwright/test";
import { openReview } from "./helpers";

// The SPA shell gets a strict CSP from dist/_headers (no inline script at all); injected note HTML must not run.
test("pages carry a strict CSP that the app satisfies and injected handlers can't run", async ({ page }) => {
  const violations: string[] = [];
  page.on("console", (m) => {
    if (/Content Security Policy/i.test(m.text())) violations.push(m.text());
  });
  const res = await page.goto("/");
  const h = res!.headers();
  const policy = h["content-security-policy"];
  expect(policy).toContain("script-src 'self';");
  expect(policy).not.toContain("unsafe-eval");
  expect(policy).toContain("frame-ancestors 'none'");
  expect(policy).toContain("img-src 'self'");
  expect(h["x-content-type-options"]).toBe("nosniff");
  expect(h["x-robots-tag"]).toBe("noindex");

  // A deep link is the SPA shell with the same headers; the API is never cached.
  const deep = await page.request.get("/review/whatever");
  expect(deep.status()).toBe(200);
  expect(deep.headers()["content-security-policy"]).toBe(policy);
  expect((await page.request.get("/api/me")).headers()["cache-control"]).toBe("no-store");

  const review = await openReview(page);
  await page.keyboard.press("Space");
  await expect(review).toHaveAttribute("data-side", "back");
  expect(violations).toEqual([]);

  // What a sanitiser gap would let through: an inline handler.
  const ran = await page.evaluate(async () => {
    const w = window as unknown as { __pwned?: boolean };
    document.querySelector(".card")!.insertAdjacentHTML("beforeend", '<img src="/m/none" onerror="window.__pwned = true">');
    await new Promise((r) => setTimeout(r, 500));
    return w.__pwned ?? false;
  });
  expect(ran).toBe(false);
  expect(violations.length).toBeGreaterThan(0);
});
