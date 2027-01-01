// Reading podcast feeds: an RSS file → the show and its episodes, and a pasted link → the show's public RSS address.
// Pure text handling plus fetches to public hosts; what is stored lives in ./podcasts.ts. Workers have no XML parser, and
// RSS needs little of one: items are cut out by their tags, and each field is read from its own tag.
import { HttpError } from "../errors";

export interface FeedEpisode {
  guid: string;
  title: string;
  description: string;
  audioUrl: string;
  /** ms, 0 when the feed gives no (readable) date. */
  publishedAt: number;
  /** ms, 0 when the feed gives none. */
  durationMs: number;
}
export interface Feed {
  title: string;
  author: string | null;
  imageUrl: string | null;
  episodes: FeedEpisode[];
}

const MAX_FEED_BYTES = 30 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

const char = (n: number) => (n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : "");
export const decodeEntities = (s: string) =>
  s.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,5}));/gi, (all, dec, hex, name) => (dec ? char(Number(dec)) : hex ? char(parseInt(hex, 16)) : (NAMED[name.toLowerCase()] ?? all)));

/** The text of the first `<tag>` in `xml`, CDATA unwrapped, entities decoded; "" when absent. */
function text(xml: string, tag: string): string {
  const open = new RegExp(`<${tag}(?:\\s[^>]*)?>`, "i").exec(xml);
  if (!open || open[0].endsWith("/>")) return "";
  const from = open.index + open[0].length;
  const to = xml.indexOf(`</${tag}`, from);
  if (to < 0) return "";
  const raw = xml.slice(from, to).trim();
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(raw);
  return (cdata ? cdata[1] : decodeEntities(raw)).trim();
}

/** The attributes of the first `<tag …>`, or null. */
function attrs(xml: string, tag: string): Record<string, string> | null {
  const m = new RegExp(`<${tag}\\s([^>]*)>`, "i").exec(xml);
  if (!m) return null;
  return Object.fromEntries([...m[1].matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map((a) => [a[1].toLowerCase(), decodeEntities(a[2] ?? a[3])]));
}

const isHttp = (u: string | undefined): u is string => {
  try {
    return /^https?:$/.test(new URL(u ?? "").protocol);
  } catch {
    return false;
  }
};

/** "1:02:03", "62:03" or "3723" → ms; 0 when unreadable. */
export function parseDuration(s: string): number {
  if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(s.trim())) return 0;
  const seconds = s.trim().split(":").reduce((n, p) => n * 60 + Number(p), 0);
  return seconds < 24 * 3600 ? Math.round(seconds * 1000) : 0;
}

/** An RSS date → ms; 0 when unreadable. JST is common in Japanese feeds and Date.parse does not know it. */
export function parseDate(s: string): number {
  const t = Date.parse(s.trim().replace(/\bJST$/, "+0900"));
  return Number.isFinite(t) && t > 0 ? t : 0;
}

const plain = (html: string, max: number) => {
  const s = decodeEntities(html.replace(/<(?:br|\/p|\/li|\/div)[^>]*>/gi, " ").replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
};

/** An RSS file, or null when it is not a podcast's (no channel, or no episode with sound). */
export function parseFeed(xml: string): Feed | null {
  if (!/<rss[\s>]/i.test(xml.slice(0, 5000)) && !/<channel[\s>]/i.test(xml.slice(0, 20_000))) return null;
  const items: string[] = [];
  let head = "";
  let pos = 0;
  const open = /<item(?:\s[^>]*)?>/gi;
  for (;;) {
    open.lastIndex = pos;
    const m = open.exec(xml);
    const end = m ? xml.indexOf("</item>", m.index) : -1;
    if (!m || end < 0) break;
    head += xml.slice(pos, m.index);
    items.push(xml.slice(m.index + m[0].length, end));
    pos = end + 7;
  }
  head += xml.slice(pos);
  const image = /<image(?:\s[^>]*)?>[\s\S]*?<\/image>/i.exec(head)?.[0] ?? "";
  const channel = head.replace(image, "");
  const title = plain(text(channel, "title"), 300);
  const seen = new Set<string>();
  const episodes = items.flatMap((item): FeedEpisode[] => {
    const sound = attrs(item, "enclosure");
    if (!isHttp(sound?.url) || !(/^(audio|video)\//i.test(sound.type ?? "") || /\.(mp3|m4a|aac|ogg|opus|wav|mp4)(\?|$)/i.test(sound.url))) return [];
    const guid = (text(item, "guid") || sound.url).slice(0, 1000);
    if (seen.has(guid)) return [];
    seen.add(guid);
    // Show notes may quote tags of their own: read the short fields without them.
    const short = item.replace(/<(content:encoded|description|itunes:summary)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi, "");
    return [{
      guid,
      title: plain(text(short, "title") || text(short, "itunes:title"), 300) || "Untitled episode",
      description: plain(text(item, "itunes:summary") || text(item, "description"), 300),
      audioUrl: sound.url,
      publishedAt: parseDate(text(short, "pubDate")),
      durationMs: parseDuration(text(short, "itunes:duration")),
    }];
  });
  if (!title || !episodes.length) return null;
  const imageUrl = [attrs(channel, "itunes:image")?.href, text(image, "url")].find(isHttp) ?? null;
  return { title, author: plain(text(channel, "itunes:author"), 200) || null, imageUrl, episodes };
}

// ---------- fetching ----------

/** GET as text (UTF-8, or the charset the XML names), with where it ended up; an HttpError in words the learner can use. */
async function get(url: string, what: string): Promise<{ text: string; url: string }> {
  let res: Response;
  try {
    // global_fetch_strictly_public (wrangler.jsonc): the Worker can only reach public hosts.
    res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { "user-agent": "Mozilla/5.0 (compatible; podcast reader)", accept: "application/rss+xml, application/xml, text/xml, text/html, application/json;q=0.9, */*;q=0.8" } });
  } catch {
    throw new HttpError(502, `Could not reach ${what}. Try again in a moment`);
  }
  if (!res.ok) throw new HttpError(502, `${what[0].toUpperCase()}${what.slice(1)} answered with an error (${res.status})`);
  if (Number(res.headers.get("content-length")) > MAX_FEED_BYTES) throw new HttpError(502, `${what} is too big to read`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength > MAX_FEED_BYTES) throw new HttpError(502, `${what} is too big to read`);
  const named = /^\s*<\?xml[^>]*encoding=["']([\w-]+)["']/i.exec(new TextDecoder("latin1").decode(bytes.subarray(0, 200)))?.[1];
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(named ?? "utf-8");
  } catch {
    decoder = new TextDecoder();
  }
  return { text: decoder.decode(bytes), url: res.url || url };
}

export async function fetchFeed(feedUrl: string): Promise<Feed> {
  const feed = parseFeed((await get(feedUrl, "the podcast's feed")).text);
  if (!feed) throw new HttpError(502, "The podcast's feed has no episodes that can be read");
  return feed;
}

// ---------- links ----------

export interface Resolved { feedUrl: string; feed: Feed; imageUrl: string | null }
type AppleShow = { collectionName?: string; artistName?: string; feedUrl?: string; artworkUrl600?: string };

/** One question to Apple's directory and its raw answer, when the browser asked it (see `apple`). */
export interface AppleAnswer { url: string; body: string }

/** Asks Apple's directory. It refuses most calls from Cloudflare's addresses (403, 429), but answers any browser: then
 *  the error carries the question as `askApple`, and the app asks it and follows again with the answer. */
async function apple(url: string, answer?: AppleAnswer): Promise<AppleShow[]> {
  let body: string;
  if (answer?.url === url) body = answer.body;
  else {
    try {
      body = (await get(url, "Apple Podcasts")).text;
    } catch {
      throw new HttpError(502, "Apple Podcasts is not answering Tango. Paste the show's RSS address instead", { askApple: url });
    }
  }
  try {
    return (JSON.parse(body) as { results?: AppleShow[] }).results ?? [];
  } catch {
    throw new HttpError(502, "Apple Podcasts gave an answer that can't be read. Try again in a moment");
  }
}
/** Names compared without spaces, punctuation, case or full-width differences. */
const same = (s: string | undefined) => (s ?? "").normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");

async function open(show: AppleShow): Promise<Resolved> {
  const feed = await fetchFeed(show.feedUrl!);
  return { feedUrl: show.feedUrl!, feed, imageUrl: show.artworkUrl600 ?? feed.imageUrl };
}

async function fromApple(u: URL, answer?: AppleAnswer): Promise<Resolved> {
  const id = /\/id(\d+)/.exec(u.pathname)?.[1];
  if (!id) throw new HttpError(400, "That Apple Podcasts link has no show in it. Open the show, tap Share, and copy the link");
  const country = /^\/([a-z]{2})\//.exec(u.pathname)?.[1] ?? "jp";
  const [show] = await apple(`https://itunes.apple.com/lookup?id=${id}&country=${country}&entity=podcast`, answer);
  if (!show) throw new HttpError(404, "Apple Podcasts doesn't know that show");
  if (!show.feedUrl) throw new HttpError(422, `${show.collectionName ?? "This show"} has no public feed (it is only on Apple Podcasts), so Tango can't follow it`);
  return open(show);
}

/** Spotify gives no feed address. The same show is looked up by its exact name in Apple's directory, which does. */
async function fromSpotify(u: URL, answer?: AppleAnswer): Promise<Resolved> {
  if (/\/episode\//.test(u.pathname)) throw new HttpError(400, "That is a link to one Spotify episode. Paste the link to the show instead");
  const id = /\/show\/([A-Za-z0-9]+)/.exec(u.pathname)?.[1];
  if (!id) throw new HttpError(400, "That Spotify link is not a podcast show");
  const page = (await get(`https://open.spotify.com/show/${id}`, "Spotify")).text;
  const meta = (p: string) => decodeEntities(new RegExp(`<meta property="${p}" content="([^"]*)"`).exec(page)?.[1] ?? "");
  const name = meta("og:title");
  if (!name || !/^Podcast\b/.test(meta("og:description"))) throw new HttpError(502, "Spotify didn't say which show that is. Paste the show's Apple Podcasts link instead");
  const publisher = same(meta("og:description").split(" · ")[1]);
  const q = new URLSearchParams({ term: name, country: "jp", media: "podcast", entity: "podcast", limit: "25" });
  const named = (await apple(`https://itunes.apple.com/search?${q}`, answer)).filter((s) => s.feedUrl && same(s.collectionName) === same(name));
  const byPublisher = named.filter((s) => publisher && same(s.artistName) === publisher);
  const show = byPublisher[0] ?? (named.length === 1 ? named[0] : null);
  if (show) return open(show);
  if (named.length) throw new HttpError(422, `There are ${named.length} shows called ${name}. Paste the Apple Podcasts link of the one you mean`);
  throw new HttpError(422, `${name} has no public feed that can be found. Shows that are only on Spotify can't be followed`);
}

/** A pasted link (Apple Podcasts, Spotify, an RSS address, or a page that names its feed) → the show's feed. */
export async function resolveLink(link: string, answer?: AppleAnswer, again = true): Promise<Resolved> {
  let u: URL;
  try {
    u = new URL(/^[a-z]+:\/\//i.test(link.trim()) ? link.trim().replace(/^(feed|itpc|podcast):\/\//i, "https://") : `https://${link.trim()}`);
  } catch {
    throw new HttpError(400, "That is not a link");
  }
  if (!/^https?:$/.test(u.protocol) || !u.hostname.includes(".")) throw new HttpError(400, "That is not a link");
  const host = u.hostname.replace(/^www\./, "");
  if (host === "podcasts.apple.com" || host === "itunes.apple.com") return fromApple(u, answer);
  if (host === "open.spotify.com") return fromSpotify(u, answer);
  const page = await get(u.toString(), host);
  const feed = parseFeed(page.text);
  if (feed) return { feedUrl: u.toString(), feed, imageUrl: feed.imageUrl };
  // A short link (spotify.link, apple.co) that led to one of the above, or a show's own page that names its feed.
  if (again) {
    const end = new URL(page.url);
    if (/(^|\.)(podcasts\.apple\.com|open\.spotify\.com)$/.test(end.hostname)) return resolveLink(end.toString(), answer, false);
    const tag = page.text.match(/<link\s[^>]*>/gi)?.find((t) => /application\/rss\+xml/i.test(t));
    const href = tag && attrs(tag, "link")?.href;
    if (href) return resolveLink(new URL(href, page.url).toString(), answer, false);
  }
  throw new HttpError(422, "No podcast feed at that link. Paste the show's link from Apple Podcasts or Spotify, or its RSS address");
}
