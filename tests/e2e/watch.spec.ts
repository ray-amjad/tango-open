// Watch (was 見る) end to end on the fixture video (tests/fixtures/watch/fixture-001): feed → play → a help segment shows → pause holds it → skip →
// ★ request → Save (one card unticked) → quiz answer, each checked through the API. Needs LOCAL_UPLOADS in .dev.vars
// (scripts/seed-watch.mjs publishes the fixture under a fresh youtube_id). Afterwards the notes it added are deleted and
// the video archived, so a rerun stages the same words again. A second test seeds the summary fixture
// (tests/fixtures/watch/summary-001) and checks the kind chips, its source line, "Watch original", its help-free player,
// and Mark watched / Mark unwatched (Home hides it, History lists it, then the undo), and the 1–5 stars.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test } from "@playwright/test";
import type { VideoDetail } from "../../src/lib/contract";

const devVar = (k: string) => fs.readFileSync(".dev.vars", "utf8").match(new RegExp(`^${k}=(.+)$`, "m"))?.[1]?.trim();

test.use({ viewport: { width: 390, height: 844 } });

test.describe("Watch", () => {
  test.skip(!!process.env.E2E_BASE_URL, "publishes into the local instance only");
  test.skip(!fs.existsSync(".dev.vars") || !devVar("LOCAL_UPLOADS"), "needs LOCAL_UPLOADS=1 in .dev.vars");

  // WebKit on Linux won't send the Secure session cookie to http://localhost, so the WebKit (mobile) run hands it the
  // same session as a plain cookie.
  test.beforeEach(async ({ context, baseURL, browserName }) => {
    if (browserName !== "webkit" || !baseURL?.startsWith("http://")) return;
    const { cookies } = JSON.parse(fs.readFileSync("tests/e2e/.auth/session.json", "utf8")) as { cookies: Parameters<typeof context.addCookies>[0] };
    await context.addCookies(cookies.map((c) => ({ ...c, secure: false })));
  });

  let videoId = "";
  let summaryId = "";
  let addedNotes: string[] = [];
  // 走行距離 is already in the learner's deck as an unstudied new card: Save moves it instead of adding a note.
  let inDeckNote = "";
  const mcp = async (baseURL: string, name: string, args: Record<string, unknown>) => {
    const client = new Client({ name: "tango-e2e-watch", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${new URL(baseURL).origin}/api/mcp`), { requestInit: { headers: { Authorization: `Bearer ${devVar("MCP_TOKEN")}` } } }));
    const r = await client.callTool({ name, arguments: args });
    await client.close();
    return JSON.parse((r.content as { text: string }[])[0].text);
  };

  test.beforeAll(async ({ baseURL }) => {
    inDeckNote = (await mcp(baseURL!, "create_note", { word_form: "走行距離", reading: "そうこうきょり", sentence: "<b>走行距離</b>（e2e）", tags: ["e2e"] })).note_id;
    const out = execFileSync("node", ["scripts/seed-watch.mjs", `--url=${new URL(baseURL!).origin}`, `--youtube-id=e2e-${Date.now().toString(36)}`], { encoding: "utf8" });
    videoId = out.match(/published \S+ as (\S+?):/)![1];
  });

  test.afterAll(async ({ baseURL }) => {
    if (!videoId) return;
    const client = new Client({ name: "tango-e2e-watch", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${new URL(baseURL!).origin}/api/mcp`), { requestInit: { headers: { Authorization: `Bearer ${devVar("MCP_TOKEN")}` } } }));
    for (const id of [...addedNotes, inDeckNote].filter(Boolean)) await client.callTool({ name: "delete_note", arguments: { id } });
    await client.callTool({ name: "archive_video", arguments: { id: videoId, archived: true } });
    if (summaryId) await client.callTool({ name: "archive_video", arguments: { id: summaryId, archived: true } });
    await client.close();
  });

  test("feed → play → segment → save → quiz", async ({ page, request }) => {
    test.setTimeout(150_000);
    const detail = async () => (await (await request.get(`/api/videos/${videoId}`)).json()) as VideoDetail;
    const before = await detail();
    expect(before.cards.find((c) => c.wordForm === "走行距離")?.noteId).toBe(inDeckNote);
    expect(before.cards.map((c) => [c.wordForm, c.state])).toEqual([
      ["決算", "staged"],
      ["走行距離", "staged"],
      ["相場", "staged"],
      ["引っ越し", "staged"],
      ["机", "already_known"],
    ]);

    // Home: the mode switch shows Watch on, the Watch tabs, and the card's one meta line (length, known, cards).
    await page.goto("/watch");
    await expect(page.getByRole("navigation", { name: "Mode" }).getByRole("link", { name: "Watch" })).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("navigation", { name: "Watch" }).getByRole("link", { name: "Home" })).toHaveAttribute("aria-current", "page");
    const card = page.locator(`a.vcard[href="/watch/${videoId}"]`);
    await expect(card.locator(".vdur")).toHaveText("0:40");
    await expect(card).toContainText("94% known");
    await expect(card).toContainText("4 cards");
    // The filter chips: no Unwatched chip (Home is unwatched videos only); its domain chip keeps it.
    await expect(page.getByRole("button", { name: "Unwatched" })).toHaveCount(0);
    await page.getByRole("button", { name: "車・お金" }).click();
    await expect(card).toBeVisible();
    await card.click();

    // No help-level control any more (one fixed amount: levels 1 and 2). The scrubber's ticks are the level 1–2
    // segments only: primer, next-1, replay-1 and recap, not the level-3 catch-1.
    await expect(page.getByRole("radiogroup", { name: "Help level" })).toHaveCount(0);
    await expect(page.getByRole("radio", { name: /^(たくさん|少し|なし)$/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^(たくさん|少し|なし)$/ })).toHaveCount(0);
    await expect(page.locator(".wtick")).toHaveCount(4);
    await expect(page.locator('.wtick[data-kind="catch"]')).toHaveCount(0);

    // Play (the big button on the video): the primer (level 1, at 0) shows first.
    await page.locator(".wbig").click();
    const segment = page.getByTestId("segment");
    await expect(segment).toHaveAttribute("data-segment-id", "primer");
    await expect(segment).toContainText("まずはここから");
    await expect(segment.locator("b")).toHaveText("車");
    // Pause holds the segment (tap on it, or the footer button): the narration stops and nothing skips ahead.
    const narration = page.locator("audio");
    await expect.poll(() => narration.evaluate((a: HTMLAudioElement) => !a.paused && a.currentTime > 0)).toBe(true);
    await segment.click();
    await expect(segment).toHaveClass(/paused/);
    await expect(page.getByTestId("play-pause")).toHaveAttribute("aria-label", "Play");
    const heldAt = await narration.evaluate((a: HTMLAudioElement) => (a.paused ? a.currentTime : -1));
    expect(heldAt).toBeGreaterThanOrEqual(0);
    await page.waitForTimeout(1500);
    await expect(segment).toBeVisible();
    expect(await narration.evaluate((a: HTMLAudioElement) => a.currentTime)).toBeCloseTo(heldAt, 1);
    await page.getByTestId("play-pause").click();
    await expect(segment).not.toHaveClass(/paused/);
    await expect.poll(() => narration.evaluate((a: HTMLAudioElement, held) => !a.paused && a.currentTime > held, heldAt)).toBe(true);
    await segment.getByRole("button", { name: "Skip this help" }).click();
    await expect(segment).toBeHidden();
    await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 15_000 }).toBeGreaterThan(0.6);

    // A level-2 segment plays: playing on (no seek: WebKit can stall on a seek into unbuffered video), next-1 (level 2,
    // at 12 s) pauses the video and shows. Skip it; the level-3 catch-1 at 20 s never shows.
    await expect(segment).toHaveAttribute("data-segment-id", "next-1", { timeout: 25_000 });
    await segment.getByRole("button", { name: "Skip this help" }).click();
    await expect(segment).toBeHidden();
    await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 25_000 }).toBeGreaterThan(23.3);
    await expect(segment).toBeHidden();
    // Paused on 0:23 (a line with no card yet), so the level-2 replay at 28 s does not start under the next steps.
    await page.locator("video").evaluate((v: HTMLVideoElement) => v.pause());

    // ★ request on the current line.
    const now = page.locator(".wline.now");
    await expect(now).toBeVisible();
    await now.getByRole("button", { name: /card/ }).click();
    await expect.poll(async () => (await detail()).mine.length).toBe(1);

    // Save: untick 相場; the known 机 starts unticked.
    await page.getByRole("button", { name: "Save · 4" }).click();
    const rows = page.getByTestId("save-card");
    await expect(rows).toHaveCount(5);
    await expect(rows.nth(4)).toHaveAttribute("aria-checked", "false");
    await expect(rows.nth(4)).toContainText("Tick to update it");
    // Fully readable at 390 px: the hint is not cut off.
    expect(await rows.nth(4).locator(".cs.muted").evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
    // 走行距離 is in their deck already: ticked, labelled as moving forward.
    await expect(rows.nth(1)).toHaveAttribute("aria-checked", "true");
    await expect(rows.nth(1)).toContainText("In your deck");
    await expect(rows.nth(0)).not.toContainText("In your deck");
    await rows.nth(2).click();
    // Ticking the known word would update the learner's existing card: the button says so. Untick it again.
    await rows.nth(4).click();
    await expect(page.getByRole("button", { name: "Add 3 · Update 1" })).toBeVisible();
    await rows.nth(4).click();
    await page.getByRole("button", { name: "Add 3 to queue" }).click();
    await expect(page.getByRole("button", { name: /Save ·/ })).toHaveCount(0);
    // Transcript stars: mint for the added and moved cards, dim for the skipped and the known one, none left amber.
    await expect(page.locator(".wline .star.added")).toHaveCount(3);
    await expect(page.locator(".wline .star.known")).toHaveCount(2);
    const after = await detail();
    expect(after.cards.map((c) => [c.wordForm, c.state])).toEqual([
      ["決算", "added"],
      ["走行距離", "moved"],
      ["相場", "skipped"],
      ["引っ越し", "added"],
      ["机", "already_known"],
    ]);
    expect(after.cards[1].noteId).toBe(inDeckNote);
    expect(after.video.cardsAdded).toBe(3);
    addedNotes = after.cards.flatMap((c) => (c.state === "added" && c.noteId ? [c.noteId] : []));
    expect(addedNotes).toHaveLength(2);

    // The skipped and known cards stay reachable after the Save: the "Cards" pill opens the sheet with them.
    await page.getByRole("button", { name: "Cards from this video" }).click();
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText("相場");
    await expect(rows.nth(0)).toHaveAttribute("aria-checked", "false");
    await page.getByRole("button", { name: "Later" }).click();
    await expect(rows).toHaveCount(0);

    // Auto-scroll keeps the current line inside the transcript pane, also near the end (the last line is below the
    // fold at 390×844) and after a hand scroll back to the top.
    const inPane = () =>
      page.evaluate(() => {
        const box = document.querySelector(".wlines")!.getBoundingClientRect();
        const line = document.querySelector(".wline.now")?.getBoundingClientRect();
        return !!line && line.top >= box.top - 1 && line.bottom <= box.bottom + 1;
      });
    await page.locator("video").evaluate((v: HTMLVideoElement) => {
      v.currentTime = 35.5;
      void v.play();
    });
    await expect(page.locator('.wline.now[data-i="9"]')).toBeVisible();
    await expect.poll(inPane, { timeout: 5_000 }).toBe(true);
    await page.locator(".wlines").evaluate((b) => b.scrollTo({ top: 0 }));
    await page.locator(".wlines").dispatchEvent("wheel");
    await page.locator("video").evaluate((v: HTMLVideoElement) => {
      v.currentTime = 35.5;
      void v.play();
    });
    await expect.poll(inPane, { timeout: 10_000 }).toBe(true);

    // Quiz: answer the first question and rate it.
    // iOS Safari only starts audible video from a user gesture: play() outside a trusted tap (e.g. after an await)
    // rejects with NotAllowedError, unless that element was already started by one. Headless browsers don't enforce
    // it, so emulate the rule for the quiz.
    await page.addInitScript(() => {
      const play = HTMLMediaElement.prototype.play;
      const unlocked = new WeakSet<HTMLMediaElement>();
      HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
        const ev = window.event;
        const inTap = !!ev && ev.isTrusted && ["click", "pointerup", "touchend"].includes(ev.type);
        if (!inTap && !this.muted && !unlocked.has(this)) return Promise.reject(new DOMException("needs a user gesture", "NotAllowedError"));
        unlocked.add(this);
        return play.call(this);
      };
    });
    // Slow the video bytes down, as on a phone: a tap on Play then lands before the clip's metadata has loaded.
    await page.route("**/m/video/**", async (route) => {
      await new Promise((r) => setTimeout(r, 1500));
      await route.continue();
    });
    await page.goto(`/watch/${videoId}/quiz`);
    await expect(page.locator(".qq")).toHaveText("どうして今、車を売るといいのですか？");
    // English under the Japanese: the question at once, the answer and key points on reveal. Either language may be typed.
    await expect(page.getByTestId("question-en")).toHaveText("Why is now a good time to sell the car?");
    await expect(page.getByLabel("Your answer")).toHaveAttribute("placeholder", /日本語でも英語でもOK/);
    await page.getByLabel("Your answer").fill("決算の時期だから高く売れる");
    await page.getByRole("button", { name: "Show answer" }).click();
    await expect(page.locator(".ref")).toContainText("決算の時期なので");
    await expect(page.getByTestId("reference-en")).toHaveText("It's the end of the financial period, so the shop will pay a high price.");
    await expect(page.locator(".ref li").first()).toContainText("The end of the financial period");
    // Fits the phone: nothing in the quiz is wider than the viewport.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.getByRole("button", { name: "Got it" }).click();
    await expect.poll(async () => (await detail()).quiz[0].answer?.selfRating).toBe("got_it");
    expect((await detail()).quiz[0].answer?.answerText).toBe("決算の時期だから高く売れる");

    // Clips 2 and 3: Play tapped the moment the next clip shows (before its metadata loads) still plays inside the clip.
    const quiz = (await detail()).quiz;
    const completes: string[] = [];
    page.on("request", (r) => r.method() === "POST" && r.url().endsWith(`/api/videos/${videoId}/complete`) && completes.push(r.url()));
    const clipTime = () => page.locator(".qclip video").evaluate((v: HTMLVideoElement) => (v.paused ? -1 : v.currentTime));
    for (const i of [1, 2]) {
      const q = quiz[i];
      await expect(page.locator(".qq")).toHaveText(q.question);
      // Clip 3 has no English (as items published before it): no English line.
      await expect(page.getByTestId("question-en")).toHaveCount(q.questionEn ? 1 : 0);
      await page.locator(".qclip .wbig").click();
      await expect.poll(clipTime, { timeout: 15_000 }).toBeGreaterThan(q.startS + 0.3);
      expect(await clipTime()).toBeLessThan(q.endS);
      await page.getByRole("button", { name: "Show answer" }).click();
      await page.getByRole("button", { name: "Got it" }).click();
    }

    // The done screen posts "complete" once, not again on each rating choice.
    await page.waitForURL(`**/watch/${videoId}/done`);
    await expect.poll(async () => (await detail()).video.completedAt).not.toBeNull();
    for (const name of ["Too easy", "Just right", "Too hard"]) await page.getByRole("radio", { name }).click();
    await expect.poll(async () => (await detail()).video.rating).toBe("too_hard");
    // Stars (did I like it, 1–5), apart from the difficulty: tapping the lit star again clears it.
    const stars = page.getByTestId("stars");
    await stars.getByRole("radio", { name: "2 stars" }).click();
    await expect.poll(async () => (await detail()).video.stars).toBe(2);
    await expect(stars.locator("button.on")).toHaveCount(2);
    await stars.getByRole("radio", { name: "2 stars" }).click();
    await expect.poll(async () => (await detail()).video.stars).toBeNull();
    await stars.getByRole("radio", { name: "4 stars" }).click();
    await expect.poll(async () => (await detail()).video.stars).toBe(4);
    await expect(stars.getByRole("radio", { name: "4 stars" })).toHaveAttribute("aria-checked", "true");
    expect(completes).toHaveLength(1);

    // History lists it (watched, with its stars); Home no longer does. Saved cards lists the three added cards under it, each linking to its note.
    await page.goto("/watch/history");
    await expect(page.locator(`a.vcard[href="/watch/${videoId}"]`)).toContainText("watched");
    await expect(page.locator(`a.vcard[href="/watch/${videoId}"]`)).toContainText("★4");
    await page.getByRole("link", { name: "Saved cards" }).click();
    const group = page.getByTestId("saved-group").filter({ has: page.locator(`a[href="/watch/${videoId}"]`) });
    await expect(group.getByTestId("saved-card")).toHaveCount(3);
    await expect(group.getByTestId("saved-card").first()).toHaveAttribute("href", `/notes/${addedNotes[0]}`);
    // Domains is the fourth Watch tab: the mastery page opens under the same mode bar, its tab current.
    const watchTabs = page.getByRole("navigation", { name: "Watch" });
    await expect(watchTabs.getByRole("link")).toHaveText(["Home", "History", "Saved cards", "Domains"]);
    await watchTabs.getByRole("link", { name: "Domains" }).click();
    await page.waitForURL("**/watch/domains");
    await expect(page.getByTestId("watch-domains")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Domain mastery" })).toBeVisible();
    await expect(watchTabs.getByRole("link", { name: "Domains" })).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("navigation", { name: "Mode" }).getByRole("link", { name: "Watch" })).toHaveAttribute("aria-current", "page");
    // Flashcards goes back to Decks, with its own tabs.
    await page.getByRole("link", { name: "Cards", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Decks" })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Flashcards" }).getByRole("link", { name: "Decks" })).toHaveAttribute("aria-current", "page");
  });

  test("player: phone shows just the transcript (time over the video, no title); desktop has Up next beside it", async ({ page }) => {
    await page.goto(`/watch/${videoId}`);
    await expect(page.getByRole("link", { name: "Back to Watch" })).toBeVisible();
    if (page.viewportSize()!.width < 1000) {
      // Phone: no Transcript | Up next switch, no title or info line; the time is a pill over the video.
      await expect(page.getByRole("tab")).toHaveCount(0);
      await expect(page.getByTestId("transcript")).toBeVisible();
      await expect(page.getByTestId("up-next")).toBeHidden();
      await expect(page.locator(".wtitle")).toBeHidden();
      await expect(page.getByTestId("watch-time")).toBeVisible();
      await expect(page.getByTestId("watch-time")).toContainText(" / ");
      // The line bar is icons only: play exactly in the middle.
      const bar = (await page.getByTestId("line-bar").boundingBox())!;
      const play = (await page.getByTestId("line-bar").getByRole("button", { name: /Play video|Pause video/ }).boundingBox())!;
      expect(Math.abs(play.x + play.width / 2 - (bar.x + bar.width / 2))).toBeLessThan(2);
      await page.setViewportSize({ width: 1280, height: 820 });
      await page.goto(`/watch/${videoId}`);
    }
    await expect(page.getByTestId("watch-time")).toBeHidden();
    const items = page.getByTestId("up-next-item");
    if ((await items.count()) > 0) {
      const href = await items.first().getAttribute("href");
      await items.first().click();
      await page.waitForURL(`**${href}`);
      await expect(page.locator(".watch-player")).toHaveAttribute("data-video-id", href!.split("/").pop()!);
      await page.goBack();
    }
    // Desktop: the mode bar is on top, the transcript and Up next panels side by side with the video, no tab switch.
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.goto(`/watch/${videoId}`);
    await expect(page.getByRole("navigation", { name: "Mode" })).toBeVisible();
    await expect(page.getByTestId("transcript")).toBeVisible();
    await expect(page.getByTestId("up-next")).toBeVisible();
    await expect(page.getByRole("tab", { name: "Transcript" })).toBeHidden();
    await expect(page.getByRole("link", { name: "Back to Watch" })).toBeHidden();
  });

  test("player: the speed dropdown sets the rate and is remembered", async ({ page }) => {
    await page.goto(`/watch/${videoId}`);
    // The pill's own label (its text nodes), not the hidden <select>'s option texts.
    const pill = page.locator(".wspeed");
    const label = () => pill.evaluate((e) => [...e.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join("").trim());
    const speed = page.getByTestId("watch-speed");
    const rate = () => page.locator("video").evaluate((v: HTMLVideoElement) => v.playbackRate);
    await expect.poll(label).toBe("1×");
    await expect(speed).toHaveValue("1");
    await expect(speed.locator("option")).toHaveText(["0.5×", "0.75×", "1×", "1.25×", "1.5×", "1.75×", "2×"]);
    await speed.selectOption("1.5");
    await expect.poll(label).toBe("1.5×");
    await expect.poll(rate).toBe(1.5);
    // Remembered across a reload: the pill shows it at once, and Play starts the video at that rate.
    await page.reload();
    await expect.poll(label).toBe("1.5×");
    await expect(speed).toHaveValue("1.5");
    await page.locator(".wbig").click();
    await expect.poll(rate).toBe(1.5);
    await speed.selectOption("1");
    await expect.poll(label).toBe("1×");
    await expect.poll(rate).toBe(1);
  });

  // The reader (lines written by seed-watch.mjs through put_video_lines). Claude is stubbed with page.route: no model call.
  test("player lines: English toggle, peek, word card, Explain, search, settings persist, desktop", async ({ page, request }) => {
    test.setTimeout(90_000);
    await request.delete(`/api/videos/${videoId}/mine/6`, { headers: { origin: new URL(test.info().project.use.baseURL!).origin } }); // a heart left by an earlier run
    const asked: string[] = [];
    await page.route("**/api/videos/*/lines/*/word", async (r) => {
      const b = r.request().postDataJSON() as { word: string };
      asked.push(`word:${b.word}`);
      await r.fulfill({ json: { result: { word: b.word, reading: "さてい", base: b.word, meaning: "appraisal, valuation", note: "Getting a price put on the car." }, cached: false, model: "claude-haiku-5-5" } });
    });
    await page.route("**/api/videos/*/lines/*/explain", async (r) => {
      asked.push("explain");
      await r.fulfill({
        json: { result: { translation: "For now, maybe I'll just get it appraised.", vocab: [{ word: "査定", reading: "さてい", meaning: "appraisal" }], note: "かな: wondering aloud." }, cached: true, model: "claude-haiku-5-5" },
      });
    });
    await page.route("**/api/videos/*/lines/*/ask", (r) => r.fulfill({ json: { answer: "だけ means only: just the appraisal, no sale yet." } }));
    await page.goto(`/watch/${videoId}`);
    const line = (i: number) => page.locator(`.wline[data-i="${i}"]`);

    // English under every line by default; furigana over kanji; card words bold amber.
    await expect(line(2).locator(".en")).toHaveText("It is the end of the financial year now, so apparently they will pay a lot for it.");
    await expect(line(2).locator(".rb .rt").first()).toHaveText("いま");
    // Furigana overhang their kanji instead of widening them: 走行 is as wide as 走行 without furigana.
    const widths = await line(4)
      .locator(".rb", { hasText: "走行" })
      .evaluate((rb) => {
        const text = document.createRange();
        text.selectNodeContents(rb.firstChild!);
        return { box: rb.getBoundingClientRect().width, kanji: text.getBoundingClientRect().width, rt: rb.querySelector(".rt")!.getBoundingClientRect().width };
      });
    expect(widths.rt).toBeGreaterThan(widths.kanji);
    expect(Math.abs(widths.box - widths.kanji)).toBeLessThan(1);
    await expect(line(2).locator(".w.cw")).toHaveText("決算けっさん");

    // English off: no English; a tap on a line (not a word) peeks it, a second tap hides it.
    const enToggle = page.getByTestId("line-bar").getByRole("button", { name: "English under each line" });
    await enToggle.click();
    await expect(enToggle).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator(".wline .en")).toHaveCount(0);
    await line(3).locator(".t").click();
    await expect(line(3).locator(".en.peek")).toHaveText("Oh, really?");
    await expect(page.locator(".wline .en")).toHaveCount(1);
    await line(3).locator(".t").click();
    await expect(line(3).locator(".en")).toHaveCount(0);

    // Word card: 査定 on line 6; its pending heart marks the word and can be undone.
    await line(6).locator("[data-k]", { hasText: "査定" }).click();
    const card = page.getByTestId("word-card");
    await expect(card).toBeVisible();
    await expect(card.locator(".rd")).toHaveText("さてい");
    await expect(card.locator(".rm")).toHaveText("satei");
    await expect(card.getByTestId("word-meaning")).toHaveText("appraisal, valuation");
    expect(asked).toContain("word:査定");
    await card.getByTestId("word-save").click();
    await expect.poll(async () => ((await (await request.get(`/api/videos/${videoId}`)).json()) as VideoDetail).mine.find((m) => m.cue === 6)?.word).toBe("査定");
    await expect(line(6).locator(".w.mine-mark.pending")).toContainText("査定");
    await expect(line(6).locator(".req")).toHaveCount(0);
    await expect(card.getByTestId("word-save")).toBeEnabled();
    await card.getByTestId("word-save").click();
    await expect(card).toBeHidden();
    await expect(page.getByRole("status")).toContainText("Heart removed: 査定");
    await expect.poll(async () => ((await (await request.get(`/api/videos/${videoId}`)).json()) as VideoDetail).mine.find((m) => m.cue === 6)).toBeUndefined();
    await page.getByRole("button", { name: "Undo" }).click();
    await expect(line(6).locator(".w.mine-mark.pending")).toContainText("査定");
    await line(6).locator("[data-k]", { hasText: "査定" }).click();
    await expect(card).toBeVisible();
    await card.getByRole("button", { name: "Close" }).click();
    await expect(card).toBeHidden();
    // Escape closes it too.
    await line(6).locator("[data-k]", { hasText: "査定" }).click();
    await expect(card).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(card).toBeHidden();

    // Explain the current line (stubbed model): translation, key vocabulary, and an Ask answer.
    await line(6).locator(".t").click();
    await page.locator("video").evaluate((v: HTMLVideoElement) => v.pause());
    await page.getByRole("button", { name: "Explain this line" }).click();
    const sheet = page.getByTestId("explain-sheet");
    await expect(sheet.getByTestId("explain-translation")).toHaveText("For now, maybe I'll just get it appraised.");
    await expect(sheet.getByTestId("explain-vocab")).toContainText("appraisal");
    await sheet.getByRole("textbox", { name: "Ask a question about this line" }).fill("What does だけ do here?");
    await sheet.getByRole("button", { name: "Send" }).click();
    await expect(sheet.getByTestId("ask-answer")).toContainText("だけ means only");
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();

    // Search: English and a reading (そうば finds 相場).
    await page.getByRole("button", { name: "Find a line" }).click();
    const box = page.getByRole("textbox", { name: "Search Japanese or English" });
    await box.fill("kilometres");
    await expect(page.getByTestId("search-hit")).toHaveCount(1);
    await expect(page.getByTestId("search-hit")).toContainText("走行距離");
    await box.fill("そうば");
    await expect(page.getByTestId("search-hit")).toHaveCount(1);
    await expect(page.getByTestId("search-hit")).toContainText("相場");
    await page.getByTestId("search-hit").click();
    await expect(page.getByTestId("search-sheet")).toBeHidden();

    // Settings: furigana off, romaji on, pause after each line; all kept across a reload with English still off.
    await page.getByRole("button", { name: "Transcript settings" }).click();
    const settings = page.getByTestId("settings-sheet");
    await settings.getByRole("radiogroup", { name: "Furigana" }).getByRole("radio", { name: "Off" }).click();
    await settings.getByRole("switch", { name: "Romaji under words" }).click();
    await settings.getByRole("switch", { name: "Pause after each line" }).click();
    await settings.getByRole("button", { name: "Close" }).click();
    await page.reload();
    await expect(page.getByTestId("transcript")).toHaveClass(/furi-off/);
    await expect(page.getByTestId("transcript")).toHaveClass(/rm-on/);
    await expect(line(2).locator(".rt").first()).toBeHidden();
    await expect(line(6).locator(".w", { hasText: "査定" }).locator(".wr")).toHaveText("satei");
    await expect(page.locator(".wline .en")).toHaveCount(0);
    await page.getByRole("button", { name: "Transcript settings" }).click();
    await expect(settings.getByRole("switch", { name: "Pause after each line" })).toHaveAttribute("aria-checked", "true");
    await expect(settings.getByRole("switch", { name: "English under each line" })).toHaveAttribute("aria-checked", "false");
    // Hide Japanese: English only.
    await settings.getByRole("switch", { name: "Hide Japanese" }).click();
    await settings.getByRole("button", { name: "Close" }).click();
    await expect(line(2).locator(".ja")).toHaveCount(0);
    await expect(line(2).locator(".en")).toContainText("financial year");

    // Desktop: video on the left, the transcript (with its line bar) on the right, both in view.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.reload();
    const vid = await page.locator(".wvideo").boundingBox();
    const tx = await page.getByTestId("transcript").boundingBox();
    expect(vid && tx && tx.x > vid.x + vid.width - 1).toBe(true);
    await expect(page.getByTestId("line-bar")).toBeInViewport();
    await expect(page.getByTestId("up-next")).toBeVisible();
  });

  test("a tapped word pauses the video on a phone until its card is closed; a computer plays on", async ({ page, request }, info) => {
    await request.delete(`/api/videos/${videoId}/mine/6`, { headers: { origin: new URL(info.project.use.baseURL!).origin } }); // tapping a heart that is on would take it back
    await page.route("**/api/videos/*/lines/*/word", (r) => r.fulfill({ json: { result: { word: "x", reading: "", base: "x", meaning: "stub", note: "" }, cached: true, model: "claude-haiku-5-5" } }));
    await page.goto(`/watch/${videoId}`);
    const phone = info.project.name !== "desktop";
    const video = page.locator("video");
    const paused = () => video.evaluate((v: HTMLVideoElement) => v.paused);
    const at = () => video.evaluate((v: HTMLVideoElement) => v.currentTime);
    const card = page.getByTestId("word-card");
    const line = page.locator('.wline[data-i="6"]');
    const word = line.locator("[data-k]", { hasText: "査定" });
    const press = (l: typeof word) => (phone ? l.tap() : l.click());
    await press(line.locator(".t"));
    await expect.poll(paused).toBe(false);

    await press(word);
    await expect(card).toBeVisible();
    if (!phone) {
      expect(await paused()).toBe(false);
      await press(card.getByRole("button", { name: "Close" }));
      expect(await paused()).toBe(false);
      return;
    }
    expect(await paused()).toBe(true);
    const held = await at();
    // Saving, or hearing the word, does not start it.
    if (await card.getByTestId("word-save").isEnabled()) await card.getByTestId("word-save").tap();
    await page.waitForTimeout(600);
    expect(await paused()).toBe(true);
    expect(await at()).toBeCloseTo(held, 1);
    await card.getByRole("button", { name: "Close" }).tap();
    await expect.poll(paused).toBe(false);
    expect(await at()).toBeGreaterThanOrEqual(held - 0.05);

    // A tap outside the card closes it and plays on too.
    await word.tap();
    expect(await paused()).toBe(true);
    await page.touchscreen.tap(20, 20);
    await expect(card).toBeHidden();
    await expect.poll(paused).toBe(false);

    // Already paused by them: it stays paused afterwards.
    await video.evaluate((v: HTMLVideoElement) => v.pause());
    await word.tap();
    await card.getByRole("button", { name: "Close" }).tap();
    await page.waitForTimeout(400);
    expect(await paused()).toBe(true);

    // "Play this line" is their own play: closing the card then leaves it playing.
    await word.tap();
    await card.getByRole("button", { name: "Play this line" }).tap();
    await expect.poll(paused).toBe(false);
    await card.getByRole("button", { name: "Close" }).tap();
    expect(await paused()).toBe(false);
  });

  test("summaries: kind chips, source line, Watch original, no help track", async ({ page, request, baseURL }) => {
    const yt = `e2s-${Date.now().toString(36)}`;
    const out = execFileSync("node", ["scripts/seed-watch.mjs", "--kind=summary", `--url=${new URL(baseURL!).origin}`, `--youtube-id=${yt}`], { encoding: "utf8" });
    summaryId = out.match(/published \S+ \(summary\) as (\S+?):/)![1];
    const d = (await (await request.get(`/api/videos/${summaryId}`)).json()) as VideoDetail;
    expect(d.video).toMatchObject({ kind: "summary", youtubeId: yt, sourceLang: "en", sourceTitle: "When is the best time to sell your used car?" });
    expect(d.help.segments).toEqual([]);

    // The chips filter the feed: Summaries shows the summary and not the hybrid; Hybrid the other way round.
    await page.goto("/watch");
    const chips = page.getByRole("radiogroup", { name: "Kind of video" });
    const card = page.locator(`a.vcard[href="/watch/${summaryId}"]`);
    const hybrid = page.locator(`a.vcard[href="/watch/${videoId}"]`);
    await expect(chips.getByRole("radio", { name: "All" })).toHaveAttribute("aria-checked", "true");
    await expect(card).toBeVisible();
    await chips.getByRole("radio", { name: "Hybrid" }).click();
    await expect(card).toHaveCount(0);
    await chips.getByRole("radio", { name: "Summaries" }).click();
    await expect(card).toBeVisible();
    await expect(hybrid).toHaveCount(0);
    // A summary has no help, so the length shows alone.
    await expect(card).toContainText("Summary · from When is the best time to sell your used car? (EN)");
    await expect(card.locator(".vdur")).toHaveText("0:30");
    // The choice is remembered.
    await page.reload();
    await expect(chips.getByRole("radio", { name: "Summaries" })).toHaveAttribute("aria-checked", "true");
    await card.click();

    // Player: the source line with a link to the original, no help-level control, and playing shows no segment.
    const original = page.getByRole("link", { name: "Watch original" });
    await expect(original).toHaveAttribute("href", `https://www.youtube.com/watch?v=${yt}`);
    await expect(original).toHaveAttribute("target", "_blank");
    await expect(page.locator(".wsource")).toContainText("Summary · from When is the best time to sell your used car? (EN)");
    await expect(page.getByRole("radiogroup", { name: "Help level" })).toHaveCount(0);
    await expect(page.getByTestId("transcript").locator(".wline")).toHaveCount(6);
    await page.locator(".wbig").click();
    await expect.poll(() => page.locator("video").evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 15_000 }).toBeGreaterThan(1);
    await expect(page.getByTestId("segment")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Save · 3" })).toBeVisible();

    // Stars in the player: saved at once. Desktop has the stars row; a phone the Rate pill and its popover, which closes
    // on a pick and then shows the rating.
    const savedStars = async () => ((await (await request.get(`/api/videos/${summaryId}`)).json()) as VideoDetail).video.stars;
    const chip = page.getByTestId("rate-chip");
    if (await chip.isVisible()) {
      await expect(page.getByTestId("stars")).toBeHidden();
      await expect(chip).toHaveText("☆ Rate");
      await chip.click();
      await page.getByTestId("rate-stars").getByRole("radio", { name: "3 stars" }).click();
      await expect(page.getByTestId("rate-pop")).toHaveCount(0);
      await expect(chip).toHaveText("★3");
      await expect.poll(savedStars).toBe(3);
      // A tap outside closes it without a change.
      await chip.click();
      await expect(page.getByTestId("rate-pop")).toBeVisible();
      await page.getByTestId("transcript").click({ position: { x: 5, y: 5 } });
      await expect(page.getByTestId("rate-pop")).toHaveCount(0);
      await chip.click();
      await page.getByTestId("rate-stars").getByRole("radio", { name: "1 star", exact: true }).click();
      await expect(chip).toHaveText("★1");
    } else {
      await page.getByTestId("stars").getByRole("radio", { name: "1 star", exact: true }).click();
    }
    await expect.poll(savedStars).toBe(1);

    // Mark watched without playing to the end: the same completion, so Home hides it and History lists it.
    const mark = page.getByTestId("mark-watched");
    await expect(mark).toHaveText("Mark watched");
    await expect(mark).toHaveAttribute("aria-pressed", "false");
    await mark.click();
    await expect(mark).toHaveText("Watched");
    await expect(mark).toHaveAttribute("aria-pressed", "true");
    await expect.poll(async () => ((await (await request.get(`/api/videos/${summaryId}`)).json()) as VideoDetail).video.completedAt).not.toBeNull();
    await page.goto("/watch");
    await expect(page.locator(".vgrid a.vcard, .empty-state").first()).toBeVisible();
    await expect(card).toHaveCount(0);
    await page.getByRole("navigation", { name: "Watch" }).getByRole("link", { name: "History" }).click();
    await expect(page.locator(`a.vcard[href="/watch/${summaryId}"]`)).toBeVisible();

    // Undo from the player: Mark unwatched puts it back on Home and takes it out of History.
    await page.goto(`/watch/${summaryId}`);
    await expect(mark).toHaveAttribute("aria-pressed", "true");
    const undoReq = page.waitForRequest((r) => r.url().endsWith(`/api/videos/${summaryId}/uncomplete`));
    await mark.click();
    // The undo sends no position of its own: unposted play time goes through the normal progress post (MAX-merged),
    // so a seek target never reached can't count unless a progress post would count it too.
    expect((await undoReq).postDataJSON()).toEqual({});
    await expect(mark).toHaveText("Mark watched");
    await expect.poll(async () => ((await (await request.get(`/api/videos/${summaryId}`)).json()) as VideoDetail).video.completedAt).toBeNull();
    // #46: this player was opened after the completion, yet the undo goes back to the few seconds really played, so
    // the card has no full progress bar.
    const back = ((await (await request.get(`/api/videos/${summaryId}`)).json()) as VideoDetail).video;
    expect(back.maxPositionS).toBeLessThan(10);
    await page.goto("/watch");
    await expect(card).toBeVisible();
    await expect(card.locator(".vprog")).toHaveCount(back.maxPositionS > 0 ? 1 : 0);
    if (back.maxPositionS > 0) expect(await card.locator(".vprog").evaluate((e) => parseFloat((e as HTMLElement).style.width))).toBeLessThan(50);
    await page.goto("/watch/history");
    await expect(page.locator(".vgrid a.vcard, .empty-state").first()).toBeVisible();
    await expect(page.locator(`a.vcard[href="/watch/${summaryId}"]`)).toHaveCount(0);
  });
});
