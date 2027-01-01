import { afterEach, describe, expect, it, vi } from "vitest";
import { parseDate, parseDuration, parseFeed, resolveLink } from "@/server/listen/feed";

const item = (o: { guid?: string; title?: string; url?: string; type?: string; extra?: string }) =>
  `<item><title>${o.title ?? "第1回"}</title>${o.guid ? `<guid isPermaLink="false">${o.guid}</guid>` : ""}<enclosure url="${o.url ?? "https://cdn.test/a.mp3?x=1&amp;y=2"}" length="1" type="${o.type ?? "audio/mpeg"}"/>${o.extra ?? ""}</item>`;
const rss = (items: string, head = "<title>ゆる言語学ラジオ</title>") => `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>${head}${items}</channel></rss>`;

describe("parseFeed", () => {
  it("reads a show and its episodes: CDATA, entities, dates, lengths, notes as plain text", () => {
    const f = parseFeed(
      rss(
        item({ guid: "g1", title: "<![CDATA[A & B <1>]]>", extra: "<pubDate>Wed, 23 Dec 2026 22:15:01 GMT</pubDate><itunes:duration>00:19:20</itunes:duration><description><![CDATA[<p>一<br>二 <title>x</title></p>]]></description>" }) +
          item({ title: "Q&amp;A", extra: "<pubDate>Thu, 24 Dec 2026 07:00:00 JST</pubDate><itunes:duration>61</itunes:duration>" }),
        '<image><url>https://cdn.test/old.png</url><title>picture title</title></image><title>Show &#x3042;</title><itunes:author>誰か</itunes:author><itunes:image href="https://cdn.test/art.jpg?a=1&amp;b=2"/>',
      ),
    )!;
    expect(f).toMatchObject({ title: "Show あ", author: "誰か", imageUrl: "https://cdn.test/art.jpg?a=1&b=2" });
    expect(f.episodes[0]).toEqual({ guid: "g1", title: "A & B", description: "一 二 x", audioUrl: "https://cdn.test/a.mp3?x=1&y=2", publishedAt: Date.UTC(2026, 11, 23, 22, 15, 1), durationMs: 1_160_000 });
    expect(f.episodes[1]).toMatchObject({ guid: "https://cdn.test/a.mp3?x=1&y=2", title: "Q&A", publishedAt: Date.UTC(2026, 11, 23, 22), durationMs: 61_000 });
  });
  it("leaves out items without sound, repeats and unsafe links; is null for anything that is not a podcast", () => {
    const f = parseFeed(rss(item({ guid: "a" }) + item({ guid: "a" }) + "<item><title>text only</title></item>" + item({ guid: "b", url: "javascript:alert(1)" }) + item({ guid: "c", url: "https://cdn.test/x.pdf", type: "application/pdf" })))!;
    expect(f.episodes.map((e) => e.guid)).toEqual(["a"]);
    expect(parseFeed("<html><title>hi</title></html>")).toBeNull();
    expect(parseFeed(rss(""))).toBeNull();
  });
  it("lengths and dates that can't be read are 0", () => {
    expect([parseDuration("1:02:03"), parseDuration("62:03"), parseDuration("3723"), parseDuration("about an hour"), parseDuration("")]).toEqual([3_723_000, 3_723_000, 3_723_000, 0, 0]);
    expect([parseDate("yesterday"), parseDate("")]).toEqual([0, 0]);
  });
});

describe("resolveLink", () => {
  const net = (routes: Record<string, string | { status: number }>) =>
    vi.stubGlobal("fetch", vi.fn(async (u: string) => {
      const hit = Object.entries(routes).find(([k]) => String(u).startsWith(k))?.[1];
      if (hit === undefined) throw new Error(`unexpected ${u}`);
      return typeof hit === "string" ? new Response(hit) : new Response("", hit);
    }));
  afterEach(() => vi.unstubAllGlobals());
  const FEED = rss(item({ guid: "1" }));
  const spotify = (name: string, by: string) => `<meta property="og:title" content="${name}"/><meta property="og:description" content="Podcast · ${by} · about"/>`;

  it("Apple: the show's public feed, by the id and country in the link", async () => {
    net({ "https://itunes.apple.com/lookup?id=1550243290&country=jp": JSON.stringify({ results: [{ collectionName: "S", feedUrl: "https://f.test/rss", artworkUrl600: "https://a.test/600.jpg" }] }), "https://f.test/rss": FEED });
    const r = await resolveLink(" https://podcasts.apple.com/jp/podcast/%E3%82%86/id1550243290?i=1000 ");
    expect(r).toMatchObject({ feedUrl: "https://f.test/rss", imageUrl: "https://a.test/600.jpg" });
  });
  it("Apple: a show without a public feed is refused in plain words", async () => {
    net({ "https://itunes.apple.com/lookup": JSON.stringify({ results: [{ collectionName: "Locked" }] }) });
    await expect(resolveLink("https://podcasts.apple.com/us/podcast/x/id1")).rejects.toThrow("Locked has no public feed");
  });
  it("Apple refusing Tango: the error names the question, and the browser's answer to that question is used", async () => {
    const url = "https://itunes.apple.com/lookup?id=1&country=us&entity=podcast";
    net({ "https://itunes.apple.com/": { status: 403 }, "https://f.test/rss": FEED });
    const link = "https://podcasts.apple.com/us/podcast/x/id1";
    await expect(resolveLink(link)).rejects.toMatchObject({ status: 502, extra: { askApple: url } });
    const body = JSON.stringify({ results: [{ collectionName: "S", feedUrl: "https://f.test/rss" }] });
    expect((await resolveLink(link, { url, body })).feedUrl).toBe("https://f.test/rss");
    await expect(resolveLink(link, { url: "https://itunes.apple.com/lookup?id=2", body })).rejects.toMatchObject({ extra: { askApple: url } });
    await expect(resolveLink(link, { url, body: "<html>" })).rejects.toThrow("can't be read");
  });
  it("Spotify: the same show by name and publisher; a Spotify exclusive says so", async () => {
    const results = [{ collectionName: "Rebuild", artistName: "Other", feedUrl: "https://no.test" }, { collectionName: "ＲＥＢＵＩＬＤ", artistName: "Tatsuhiko Miyagawa", feedUrl: "https://f.test/rss" }];
    net({ "https://open.spotify.com/show/abc": spotify("Rebuild", "Tatsuhiko Miyagawa"), "https://itunes.apple.com/search": JSON.stringify({ results }), "https://f.test/rss": FEED });
    expect((await resolveLink("https://open.spotify.com/intl-ja/show/abc?si=1")).feedUrl).toBe("https://f.test/rss");
    net({ "https://open.spotify.com/show/abc": spotify("Only Here", "Spotify"), "https://itunes.apple.com/search": JSON.stringify({ results }) });
    await expect(resolveLink("open.spotify.com/show/abc")).rejects.toThrow("Shows that are only on Spotify can't be followed");
  });
  it("Spotify: two shows of that name and no matching publisher is a question, not a guess", async () => {
    const two = [1, 2].map((n) => ({ collectionName: "News", artistName: `P${n}`, feedUrl: `https://f.test/${n}` }));
    net({ "https://open.spotify.com/show/abc": spotify("News", "P3"), "https://itunes.apple.com/search": JSON.stringify({ results: two }) });
    await expect(resolveLink("https://open.spotify.com/show/abc")).rejects.toThrow("There are 2 shows called News");
    await expect(resolveLink("https://open.spotify.com/episode/abc")).rejects.toThrow("one Spotify episode");
  });
  it("RSS: the address itself, or a page that names its feed; anything else is refused", async () => {
    net({ "https://f.test/rss": FEED, "https://show.test/": '<html><link rel="alternate" type="application/rss+xml" href="https://f.test/rss"></html>', "https://blog.test/": "<html></html>", "https://down.test/": { status: 503 } });
    expect((await resolveLink("feed://f.test/rss")).feed.episodes).toHaveLength(1);
    expect((await resolveLink("show.test")).feedUrl).toBe("https://f.test/rss");
    await expect(resolveLink("https://blog.test/")).rejects.toThrow("No podcast feed at that link");
    await expect(resolveLink("https://down.test/")).rejects.toThrow("503");
    await expect(resolveLink("hello")).rejects.toThrow("That is not a link");
  });
});
