import { expect, test, type Page, type Request } from "@playwright/test";
import { cardId, openReview, reviewRows, setButtonMode } from "./helpers";

// The reviewer's optimistic queue: the next card never waits on the network, and answers are never lost or doubled.

test.beforeEach(async ({ request, baseURL }) => setButtonMode(request, baseURL, "pass_fail"));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Every answer POST the page makes, and its status as the page saw it. */
function answers(page: Page) {
  const sent: { reviewId: string; cardId: string; status?: number }[] = [];
  const of = new Map<Request, (typeof sent)[number]>();
  page.on("request", (r) => {
    if (!r.url().includes("/api/review/answer")) return;
    const e = { ...(r.postDataJSON() as { reviewId: string; cardId: string }) };
    sent.push(e);
    of.set(r, e);
  });
  page.on("requestfinished", async (r) => {
    const e = of.get(r);
    if (e) e.status = (await r.response())?.status();
  });
  const ok = () => sent.filter((e) => e.status === 200);
  return { sent, ok };
}

/** Times, in the page, from each keydown to the reviewer showing a different card (DOM, then the next frame). */
async function timeCardChanges(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __key: number; __changes: { dom: number; paint: number; front: boolean }[] };
    w.__changes = [];
    addEventListener("keydown", () => (w.__key = performance.now()), true);
    const review = document.querySelector(".review")!;
    new MutationObserver(() => {
      const dom = performance.now() - w.__key;
      const front = !!document.querySelector(".word.front");
      requestAnimationFrame(() => w.__changes.push({ dom, paint: performance.now() - w.__key, front }));
    }).observe(review, { attributes: true, attributeFilter: ["data-card-id"] });
  });
  return () => page.evaluate(() => (window as unknown as { __changes: { dom: number; paint: number; front: boolean }[] }).__changes);
}

test("next card shows instantly while the API is 300 ms away", async ({ page }) => {
  await page.route("**/api/**", async (route) => {
    await sleep(300);
    await route.continue();
  });
  const log = answers(page);
  const review = await openReview(page);
  await page.waitForTimeout(400); // initial queue applied, media preload started
  const changes = await timeCardChanges(page);

  const seen = new Set([await cardId(page)]);
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press("Space");
    await expect(review).toHaveAttribute("data-side", "back");
    const before = await cardId(page);
    await page.keyboard.press("Space");
    await expect(review).not.toHaveAttribute("data-card-id", before!);
    await expect(review).toHaveAttribute("data-side", "front");
    seen.add((await cardId(page))!);
  }
  await expect.poll(async () => (await changes()).length).toBe(5); // the last sample lands on the next frame
  const c = await changes();
  console.log("answer → next card (ms):", c.map((x) => `${x.dom.toFixed(1)}/${x.paint.toFixed(1)}`).join(" "));
  for (const x of c) {
    expect(x.front).toBe(true);
    expect(x.dom).toBeLessThan(100);
  }
  expect(seen.size).toBe(6);
  // All five answers still land, each once.
  await expect.poll(() => log.ok().length, { timeout: 15_000 }).toBe(5);
  expect(new Set(log.sent.map((e) => e.reviewId)).size).toBe(5);
});

test("an answer survives a transient 500: retried with the same reviewId", async ({ page, request }) => {
  let failed = 0;
  await page.route("**/api/review/answer", async (route) => {
    if (failed++ === 0) return route.fulfill({ status: 500, json: { error: "Internal error" } });
    await route.continue();
  });
  const log = answers(page);
  const review = await openReview(page);
  const rows = await reviewRows(request);
  const first = await cardId(page);
  await page.keyboard.press("Space");
  await expect(review).toHaveAttribute("data-side", "back");
  await page.keyboard.press("Space");
  await expect(review).not.toHaveAttribute("data-card-id", first!);

  await expect.poll(() => log.ok().length, { timeout: 15_000 }).toBe(1);
  expect(log.sent.map((e) => e.status)).toEqual([500, 200]);
  expect(log.sent[0].reviewId).toBe(log.sent[1].reviewId);
  expect(log.sent[0].cardId).toBe(first);
  expect(await reviewRows(request)).toBe(rows + 1);
});

test("rapid answers and a retried answer the server already took leave one review row each", async ({ page, request }) => {
  // The first answer reaches the server, but the page sees a 500, so it re-sends the same reviewId.
  let first = true;
  await page.route("**/api/review/answer", async (route) => {
    if (!first) return route.continue();
    first = false;
    const res = await route.fetch();
    expect(res.status()).toBe(200);
    await route.fulfill({ status: 500, json: { error: "Internal error" } });
  });
  const log = answers(page);
  const review = await openReview(page);
  await page.waitForTimeout(300);
  const rows = await reviewRows(request);

  // Four cards as fast as the keys go: reveal + pass each, plus stray extra presses on the next card's front.
  const ids: string[] = [];
  for (let i = 0; i < 4; i++) {
    ids.push((await cardId(page))!);
    await page.keyboard.press("Space");
    await page.keyboard.press("Space");
    await page.keyboard.press("3");
    await page.keyboard.press("1");
  }
  await expect(review).toHaveAttribute("data-side", "front");
  expect(new Set(ids).size).toBe(4);

  await expect.poll(() => new Set(log.ok().map((e) => e.reviewId)).size, { timeout: 20_000 }).toBe(4);
  expect(log.sent[0].status).toBe(500);
  expect(log.sent.filter((e) => e.reviewId === log.sent[0].reviewId)).toHaveLength(2);
  expect([...new Set(log.sent.map((e) => e.cardId))].sort()).toEqual([...ids].sort());
  expect(await reviewRows(request)).toBe(rows + 4);
});

test("an answer made offline survives a reload and is sent once", async ({ page, request }) => {
  await page.route("**/api/review/answer", (route) => route.abort("internetdisconnected"));
  const log = answers(page);
  const review = await openReview(page);
  const rows = await reviewRows(request);
  const first = await cardId(page);
  await page.keyboard.press("Space");
  await expect(review).toHaveAttribute("data-side", "back");
  await page.keyboard.press("Space");
  await expect(review).not.toHaveAttribute("data-card-id", first!);
  const stored = () => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("ca.answer.")).length);
  expect(await stored()).toBe(1);

  // The tab is reloaded (iOS fires no beforeunload); the next reviewer sends the stored answer.
  await page.unroute("**/api/review/answer");
  await page.reload();
  await expect(review).toHaveAttribute("data-card-id", /.+/);
  await expect.poll(() => log.ok().length, { timeout: 15_000 }).toBe(1);
  expect(log.ok()[0]).toMatchObject({ reviewId: log.sent[0].reviewId, cardId: first });
  await expect.poll(stored).toBe(0);
  expect(await reviewRows(request)).toBe(rows + 1);
});

test("after the last card the URL drops ?card=, so a reload does not review it again", async ({ page }) => {
  // A deck with one card left: the queue and the answer's queue are trimmed.
  await page.route("**/api/review/queue**", async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    await route.fulfill({ response: res, json: { ...body, cards: body.cards.slice(0, 1) } });
  });
  await page.route("**/api/review/answer", async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    await route.fulfill({ response: res, json: { ...body, queue: { ...body.queue, cards: [], nextLearningAt: null, wakeAt: null } } });
  });
  const review = await openReview(page);
  const first = await cardId(page);
  await expect(page).toHaveURL(new RegExp(`\\?card=${first}$`));
  await page.keyboard.press("Space");
  await expect(review).toHaveAttribute("data-side", "back");
  await page.keyboard.press("Space");
  await expect(page.getByRole("heading", { name: "お疲れさま 🎉" })).toBeVisible();
  await expect(page).not.toHaveURL(/card=/);
});
