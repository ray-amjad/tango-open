import fs from "node:fs";
import { expect, type APIRequestContext, type Page } from "@playwright/test";

export const PASSWORD = process.env.E2E_PASSWORD ?? "local-dev-password";
export const MAIN_DECK = "d_main";

function adminToken(): string {
  if (process.env.ADMIN_TOKEN) return process.env.ADMIN_TOKEN;
  const vars = fs.readFileSync(".dev.vars", "utf8");
  const token = vars.match(/^ADMIN_TOKEN=(.+)$/m)?.[1]?.trim();
  if (!token) throw new Error("ADMIN_TOKEN not set and not in .dev.vars");
  return token;
}

async function admin<T>(request: APIRequestContext, data: Record<string, unknown>): Promise<T> {
  const res = await request.post("/api/admin/import", { headers: { authorization: `Bearer ${adminToken()}` }, data });
  expect(res.status()).toBe(200);
  return res.json();
}

export const clearLockout = (request: APIRequestContext) => admin(request, { op: "clear_login_attempts" });

/** Rows in the review log (the admin `count` op). */
export const reviewRows = async (request: APIRequestContext) => (await admin<{ counts: Record<string, number> }>(request, { op: "count" })).counts.reviews;

type QItem = { card: { id: string; version: number; type: string }; note: Record<string, string> & { id: string } };

/** A card's queue item (note view, intervals) via the queue endpoint's forced first card. */
export async function queueItem(request: APIRequestContext, cardId: string, deck = MAIN_DECK): Promise<QItem> {
  const res = await request.get(`/api/review/queue?deck=${deck}&n=1&card=${cardId}`);
  expect(res.status()).toBe(200);
  const item = (await res.json()).cards[0] as QItem;
  expect(item.card.id).toBe(cardId);
  return item;
}

/** Same-origin header that the API's CSRF check wants on writes. */
export const origin = (baseURL: string | undefined) => ({ origin: new URL(baseURL!).origin });

export async function setButtonMode(request: APIRequestContext, baseURL: string | undefined, mode: "pass_fail" | "four") {
  const res = await request.patch("/api/settings", { headers: origin(baseURL), data: { buttonMode: mode } });
  expect(res.status()).toBe(200);
}

export async function setRevealAudio(request: APIRequestContext, baseURL: string | undefined, revealAudio: "explanation" | "both" | "none") {
  const res = await request.patch("/api/settings", { headers: origin(baseURL), data: { revealAudio } });
  expect(res.status()).toBe(200);
}

/** Records every audio play() so tests can see what the single <audio> element was asked to play. */
export async function spyOnAudio(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __plays: string[] };
    w.__plays = [];
    const orig = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
      w.__plays.push(new URL(this.src).pathname);
      return orig.call(this);
    };
  });
}

export const plays = (page: Page) => page.evaluate(() => (window as unknown as { __plays: string[] }).__plays);

export async function openReview(page: Page, deck = MAIN_DECK) {
  await page.goto(`/review/${deck}`);
  const review = page.locator(".review");
  await expect(review).toHaveAttribute("data-card-id", /.+/);
  return review;
}

export const cardId = (page: Page) => page.locator(".review").getAttribute("data-card-id");
