import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "@/worker/index";
import { db } from "@/server/env";
import { listBooks, transcriptView } from "@/server/listen/books";
import { confirmChapters, deleteBook } from "@/server/listen/ingest";
import { listHeard, saveHeard } from "@/server/heard";
import { checkPodcasts, failEpisode, finishEpisode, followLink, listPodcasts, MAX_ATTEMPTS, monthOf, queueEpisode, setCap, setFollowed, showView, startEpisode, unqueueEpisode } from "@/server/listen/podcasts";
import { listMissingFurigana, putFurigana } from "@/server/listen/furigana";
import { translateSentences } from "@/server/listen/translations";
import { CRT, ROOT, startD1, type D1Proxy } from "./support/d1";

const FIX = path.join(ROOT, "tests/fixtures/listen");
const MP3 = new Uint8Array(readFileSync(path.join(FIX, "chapter-01.mp3")));
const H = 3_600_000;
const NOW = Date.UTC(2026, 11, 27, 3);
const KEY = "0123456789ABCDEFGHJKMNPQRS";
let proxy: D1Proxy;
let feeds: Record<string, { guid: string; at: number; secs?: number; title?: string }[] | null> = {};

const xml = (name: string, eps: { guid: string; at: number; secs?: number; title?: string }[]) =>
  `<rss><channel><title>${name}</title>${eps
    .map((e) => `<item><title>回 ${e.title ?? e.guid}</title><guid>${e.guid}</guid>${e.at ? `<pubDate>${new Date(e.at).toUTCString()}</pubDate>` : ""}<itunes:duration>${e.secs ?? 3600}</itunes:duration><enclosure url="https://cdn.test/${e.guid}.mp3" type="audio/mpeg"/></item>`)
    .join("")}</channel></rss>`;
const stub = () =>
  vi.stubGlobal("fetch", vi.fn(async (u: string) => {
    const name = String(u).replace("https://feed.test/", "");
    return feeds[name] ? new Response(xml(name, feeds[name]!)) : new Response("", { status: 500 });
  }));

beforeAll(async () => {
  proxy = await startD1();
  await proxy.env.DB.prepare("INSERT INTO settings VALUES ('crt_ms', ?)").bind(String(CRT)).run();
  stub();
}, 60_000);
afterEach(() => stub());
afterAll(async () => {
  vi.unstubAllGlobals();
  await proxy?.dispose();
});

const states = async (id: number) => Object.fromEntries((await showView(db(), id, {}, NOW)).episodes.map((e) => [e.title.slice(2), e.state]));
const idOf = async (show: number, guid: string) => (await showView(db(), show, {}, NOW)).episodes.find((e) => e.title === `回 ${guid}`)!.id;
const start = (id: number, ms = H, now = NOW) => startEpisode(db(), { episode_id: id, duration_ms: ms, size_bytes: MP3.byteLength }, "https://tango.test", now);
const TRANSCRIPT = {
  sentences: [
    { text: "今日は映画。", start_ms: 0, end_ms: 2000, speaker: "A", words: [{ text: "今日", start_ms: 0, end_ms: 500, reading: "きょう" }, { text: "は", start_ms: 500, end_ms: 700 }, { text: "映画", start_ms: 700, end_ms: 1500, reading: "えいが" }, { text: "。", start_ms: 1500, end_ms: 1500 }] },
    { text: "はい", start_ms: 2100, end_ms: 3000, speaker: "B", words: [{ text: "はい", start_ms: 2100, end_ms: 3000 }] },
  ],
};
async function process(id: number, now = NOW) {
  const s = await start(id, H, now);
  if (!s.started) throw new Error(s.reason);
  await proxy.env.AUDIOBOOKS_MEDIA.put(new URL(s.upload_url!).pathname.replace("/api/upload/", ""), MP3);
  const key = `packages/${s.package_id}/${KEY}.json`;
  await proxy.env.MEDIA.put(key, JSON.stringify(TRANSCRIPT));
  return { key, track: s.track_id, r: await finishEpisode(db(), { episode_id: id, transcript_key: key }) };
}

describe("following a show", () => {
  it("lists what is already there without processing any of it; only what comes out later is queued, once", async () => {
    feeds = { news: [{ guid: "n1", at: NOW - 40 * 24 * H }, { guid: "n2", at: NOW - H }] };
    const { show } = await followLink(db(), "https://feed.test/news", NOW);
    expect(await states(show.id)).toEqual({ n1: "none", n2: "none" });
    feeds.news!.push({ guid: "n3", at: NOW + H }, { guid: "back-catalogue", at: NOW - 300 * 24 * H });
    const run = await checkPodcasts(db(), NOW + 2 * H);
    expect(run.checked).toEqual([{ show_id: show.id, show: "news", new_episodes: 1, error: null }]);
    expect(run.queue).toMatchObject([{ show: "news", title: "回 n3", audio_url: "https://cdn.test/n3.mp3", duration_ms: H }]);
    expect((await checkPodcasts(db(), NOW + 3 * H)).checked[0].new_episodes).toBe(0);
    expect(await states(show.id)).toEqual({ n1: "none", n2: "none", n3: "queued", "back-catalogue": "none" });
    // Following it again by the same link is no second show, and they can add an old one and take it out.
    expect((await followLink(db(), "https://feed.test/news", NOW)).show.id).toBe(show.id);
    const old = await idOf(show.id, "n1");
    expect((await queueEpisode(db(), old, NOW)).state).toBe("queued");
    expect((await unqueueEpisode(db(), old)).state).toBe("none");
  });

  it("stopping takes the automatic ones out of the queue, keeps their own, and following again skips what came out between", async () => {
    const id = (await listPodcasts(db(), NOW)).shows[0].id;
    await queueEpisode(db(), await idOf(id, "n1"), NOW);
    await setFollowed(db(), id, false, NOW);
    expect(await states(id)).toMatchObject({ n1: "queued", n3: "none" });
    feeds.news!.push({ guid: "n4", at: NOW + 5 * H });
    expect((await checkPodcasts(db(), NOW + 6 * H)).checked).toEqual([]);
    await setFollowed(db(), id, true, NOW + 7 * H);
    expect(await states(id)).toMatchObject({ n4: "none" });
    await unqueueEpisode(db(), await idOf(id, "n1"));
  });

  it("a new episode without a date is queued once, dated when it was found; a show that moved host queues nothing again", async () => {
    feeds.undated = [{ guid: "u1", at: 0 }, { guid: "u2", at: NOW }];
    const { show } = await followLink(db(), "https://feed.test/undated", NOW);
    feeds.undated.unshift({ guid: "u3", at: 0 }, { guid: "u4", at: 0, title: "u1" });
    expect((await checkPodcasts(db(), NOW + H)).checked.find((c) => c.show === "undated")!.new_episodes).toBe(2);
    feeds.undated = feeds.undated.map((e) => ({ ...e, guid: e.guid === "u2" ? "u2" : `moved-${e.guid}`, title: e.title ?? e.guid }));
    expect((await checkPodcasts(db(), NOW + 2 * H)).checked.find((c) => c.show === "undated")!.new_episodes).toBe(0);
    expect((await showView(db(), show.id, {}, NOW)).episodes.filter((e) => e.state === "queued")).toMatchObject([{ title: "回 u1", publishedAt: NOW + H }, { title: "回 u3", publishedAt: NOW + H }]);
    await deleteBook(db(), show.id);
  });

  it("a feed that stops answering keeps the show, says why, and does not stop the others", async () => {
    feeds.other = [{ guid: "o1", at: NOW - 10 * 24 * H, secs: 1800 }, { guid: "o2", at: NOW - 20 * 24 * H, secs: 1800 }];
    await followLink(db(), "https://feed.test/other", NOW);
    feeds.news = null;
    const run = await checkPodcasts(db(), NOW + 8 * H);
    expect(run.checked.find((c) => c.show === "news")!.error).toContain("500");
    expect(run.checked.find((c) => c.show === "other")!.error).toBeNull();
    const { shows } = await listPodcasts(db(), NOW);
    expect(shows.find((s) => s.title === "news")).toMatchObject({ episodes: 5 });
    // 2 half-hour episodes in 90 days: 20 minutes a month.
    expect(shows.find((s) => s.title === "other")!.monthlyMs).toBe(H / 3);
  });
});

describe("the daily run", () => {
  it("an episode becomes a chapter of the show in the one player: words, furigana, continue listening, the heard record", async () => {
    const id = (await listPodcasts(db(), NOW)).shows.find((s) => s.title === "other")!.id;
    const ep = await idOf(id, "o1");
    await queueEpisode(db(), ep, NOW);
    expect((await listBooks(db())).some((b) => b.id === id)).toBe(false);
    const { track, key, r } = await process(ep);
    expect(r).toMatchObject({ state: "ready", sentences: 2 });
    expect(await proxy.env.MEDIA.head(key)).toBeNull();
    const t = (await transcriptView(db(), track))!;
    expect(t.sentences.map((s) => s.words.map((w) => w.text))).toEqual([["今日", "は", "映画", "。"], ["はい"]]);
    expect(t.furigana).toEqual({ 0: [[0, 2, "きょう"], [3, 2, "えいが"]] });
    await proxy.env.DB.prepare("INSERT INTO track_playback_progress (track_id, book_id, position_ms) VALUES (?, ?, ?)").bind(track, id, H / 4).run();
    expect((await listBooks(db())).find((b) => b.id === id)).toMatchObject({ kind: "podcast", trackCount: 1, listening: { trackTitle: "回 o1", fraction: 0.25 } });
    const at = Date.now();
    await saveHeard(db(), [{ id: "span-000001", kind: "podcast", item: String(id), part: String(track), fromMs: 0, toMs: 2000, rate: 1, startedAt: at, endedAt: at + 2000 }], at + 3000);
    const heard = await listHeard(db(), { kind: "podcast", sentences: true, minShare: 0.5, limit: 10, offset: 0 }, at + 4000);
    expect(heard.heard).toMatchObject([{ kind: "podcast", title: "other", part_title: "回 o1", sentences: [{ text: "今日は映画。" }] }]);
  });

  it("holds the monthly limit before anything is paid for, even for two runs at once", async () => {
    const id = (await listPodcasts(db(), NOW)).shows.find((s) => s.title === "news")!.id;
    const [a, b] = [await idOf(id, "n1"), await idOf(id, "n2")];
    await setCap(db(), 2.5, NOW); // 1 h is used
    await queueEpisode(db(), a, NOW);
    await queueEpisode(db(), b, NOW);
    const both = await Promise.all([start(a), start(b)]);
    expect(both.filter((x) => x.started)).toHaveLength(1);
    const kept = both[0].started ? b : a;
    expect(both.find((x) => !x.started)).toMatchObject({ reason: "monthly_limit" });
    expect(await start(both[0].started ? a : b)).toMatchObject({ started: false, reason: "not_queued" });
    expect((await listPodcasts(db(), NOW)).usage).toMatchObject({ month: "2026-12", usedMs: 2 * H, queued: 1 });
    // January, Japan time, is a new month.
    const january = Date.UTC(2026, 11, 31, 15);
    expect([monthOf(january - 1), monthOf(january)]).toEqual(["2026-12", "2027-01"]);
    expect(await start(kept, H, january)).toMatchObject({ started: true });
    // Nothing was paid for: its hour comes back; it is tried again, and after the last try it waits for the learner.
    expect(await failEpisode(db(), { episode_id: kept, error: "x", spent: false })).toMatchObject({ state: "queued", tries_left: MAX_ATTEMPTS - 1 });
    expect((await listPodcasts(db(), january)).usage.usedMs).toBe(0);
    await setCap(db(), 100, NOW);
    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      await start(kept, H, january);
      await failEpisode(db(), { episode_id: kept, error: "The transcription failed", spent: true });
    }
    expect((await listPodcasts(db(), january)).usage.usedMs).toBe(2 * H);
    expect((await showView(db(), id, { state: "failed" }, NOW)).episodes).toMatchObject([{ id: kept, error: "The transcription failed" }]);
    expect(await queueEpisode(db(), kept, NOW)).toMatchObject({ state: "queued", error: null });
  });

  it("an episode left by a run that died goes back to the queue; a transcript without its audio is refused", async () => {
    const id = (await listPodcasts(db(), NOW)).shows.find((s) => s.title === "news")!.id;
    const [stuck] = (await showView(db(), id, { state: "processing" }, NOW)).episodes;
    // A try uploads its own sound even when the last one was exactly as long.
    const again = (await showView(db(), id, { state: "queued" }, NOW)).episodes[0];
    const first = await start(again.id);
    if (!first.started) throw new Error(first.reason);
    await proxy.env.AUDIOBOOKS_MEDIA.put(new URL(first.upload_url!).pathname.replace("/api/upload/", ""), MP3);
    await confirmChapters(id, [first.track_id]); // it died after this step
    await failEpisode(db(), { episode_id: again.id, error: "x", spent: false });
    expect(await start(again.id)).toMatchObject({ started: true, upload_url: expect.stringContaining("/api/upload/") as string });
    const key = `packages/podcast-${stuck.id}/${KEY}.json`;
    await proxy.env.MEDIA.put(key, JSON.stringify(TRANSCRIPT));
    await expect(finishEpisode(db(), { episode_id: stuck.id, transcript_key: key })).rejects.toThrow("audio has not been uploaded");
    await expect(finishEpisode(db(), { episode_id: stuck.id, transcript_key: `packages/podcast-999999/${KEY}.json` })).rejects.toThrow("transcript_key must come from");
    expect((await checkPodcasts(db(), NOW + 2 * H)).queue.some((q) => q.episode_id === stuck.id)).toBe(false);
    expect((await checkPodcasts(db(), NOW + 4 * H)).queue.some((q) => q.episode_id === stuck.id)).toBe(true);
  });
});

describe("reading", () => {
  it("English is asked for once per sentence, and again only when the Japanese changed", async () => {
    const [b] = await listBooks(db());
    const track = b.listening!.trackId;
    const run = vi.fn(async (o: { query: { messages: { content: string }[] } }) => {
      const lines = [...o.query.messages[0].content.matchAll(/^(\d+): /gm)].map((m) => ({ i: Number(m[1]), en: `EN ${m[1]}` }));
      return Response.json({ content: [{ type: "text", text: JSON.stringify({ lines: [...lines, { i: 99, en: "stray" }] }) }], stop_reason: "end_turn" });
    });
    (proxy.env as unknown as { AI: unknown }).AI = { gateway: () => ({ run }) };
    expect(await translateSentences(db(), track, 0, 20)).toEqual({ translations: { 0: "EN 0", 1: "EN 1" } });
    await translateSentences(db(), track, 0, 20);
    expect(run).toHaveBeenCalledTimes(1);
    await proxy.env.DB.prepare("UPDATE sentences SET text = 'いいえ' WHERE track_id = ? AND sentence_index = 1").bind(track).run();
    await translateSentences(db(), track, 0, 20);
    expect(run.mock.calls[1][0].query.messages[0].content).toBe("0 (context): 今日は映画。\n1: いいえ");
  });

  it("furigana to make is found by track, checked against the stored sentence, and a changed sentence shows none", async () => {
    const [b] = await listBooks(db());
    const track = b.listening!.trackId;
    await proxy.env.DB.prepare("UPDATE sentences SET text = '明日は映画。' WHERE track_id = ? AND sentence_index = 0").bind(track).run();
    await proxy.env.DB.prepare("UPDATE tracks SET updated_at = '2999-01-01 00:00:00' WHERE id = ?").bind(track).run();
    expect((await transcriptView(db(), track))!.furigana).toEqual({});
    expect(await listMissingFurigana(db(), { limit: 10 })).toMatchObject({ tracks_left: 1, tracks: [{ track_id: track }] });
    expect(await listMissingFurigana(db(), { track_id: track, limit: 10 })).toMatchObject({ total_missing: 2, missing: [{ index: 0, text: "明日は映画。" }, { index: 1 }] });
    await expect(putFurigana(db(), track, [{ index: 0, words: [{ text: "今日", reading: "きょう" }] }])).rejects.toThrow("not the sentence as stored");
    await putFurigana(db(), track, [{ index: 0, words: [{ text: "明日", reading: "あした" }, { text: "は" }, { text: "映画", reading: "えいが" }, { text: "。" }] }]);
    expect((await transcriptView(db(), track))!.furigana[0]).toEqual([[0, 2, "あした"], [3, 2, "えいが"]]);
  });
});

describe("access and removal", () => {
  it("every podcast route needs the session", async () => {
    for (const [method, p] of [["GET", "/podcasts"], ["POST", "/podcasts"], ["PUT", "/podcasts/limit"], ["GET", "/podcasts/1"], ["PUT", "/podcasts/1/followed"], ["POST", "/episodes/1/queue"], ["DELETE", "/episodes/1/queue"], ["POST", "/tracks/1/translate"]]) {
      const res = await worker.fetch(new Request(`https://tango.test/api/listen${p}`, { method, headers: { origin: "https://tango.test" } }) as never, proxy.env, proxy.ctx as never);
      expect([method, p, res.status]).toEqual([method, p, 401]);
    }
  });
  it("deleting a show removes its list and sound, and keeps what it cost", async () => {
    const show = (await listPodcasts(db(), NOW)).shows.find((s) => s.title === "other")!;
    const before = (await listPodcasts(db(), NOW)).usage.usedMs;
    await deleteBook(db(), show.id);
    const after = await listPodcasts(db(), NOW);
    expect(after.shows.some((s) => s.id === show.id)).toBe(false);
    expect(after.usage.usedMs).toBe(before);
    expect((await followLink(db(), "https://feed.test/other", NOW)).episodes.map((e) => e.state)).toEqual(["none", "none"]);
  });
});
