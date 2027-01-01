// Watch: the player's and feed's pure logic (the hybrid timeline, the scrubber ticks, feed filters, which segment fires when, transcript sync), kept
// apart from the components so it can be unit-tested (tests/unit/web-watch.test.ts).
import { segmentSeconds, VIDEO_KINDS, visibleSegments, WATCH_HELP_LEVEL, type HelpLevel, type HelpSegment, type FeedFilter, type FeedResponse, type HelpTrack, type SegmentKind, type TranscriptCue, type VideoKind, type VideoSummary } from "@/lib/contract";
import { TZ_OFFSET_MS } from "@/lib/time";
import { when } from "./format";

const SPEED_KEY = "tango.watch.speed";
/** The one amount of help the player shows (no help-level choice). Segments of level 1 and 2 play;
 *  level 3 never does. */
export const HELP_LEVEL: HelpLevel = WATCH_HELP_LEVEL;
/** Where the old help-level control kept its choice; removed on load so a saved なし or たくさん can't linger. */
const OLD_HELP_KEY = "tango.watch.help";
const KIND_KEY = "tango.watch.kind";
/** The Watch page speed dropdown: 0.5× to 2× in 0.25 steps. */
export const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const;

/** localStorage, tolerating private mode and its absence (the choice then lasts this visit only). */
function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function write(key: string, v: string) {
  try {
    localStorage.setItem(key, v);
  } catch {
    /* private mode */
  }
}
export function forgetHelpLevel() {
  try {
    localStorage.removeItem(OLD_HELP_KEY);
  } catch {
    /* private mode */
  }
}
export function loadSpeed(): number {
  const v = Number(read(SPEED_KEY));
  return (SPEEDS as readonly number[]).includes(v) ? v : 1;
}
export const saveSpeed = (s: number) => write(SPEED_KEY, String(s));

/** The feed's kind chips, left to right: all, summaries, hybrid. */
export type FeedKind = VideoKind | "all";
export const FEED_KINDS: [FeedKind, string][] = [
  ["all", "All"],
  ["summary", "Summaries"],
  ["hybrid", "Hybrid"],
];
export function loadFeedKind(): FeedKind {
  const v = read(KIND_KEY);
  return v && (VIDEO_KINDS as readonly string[]).includes(v) ? (v as VideoKind) : "all";
}
export const saveFeedKind = (k: FeedKind) => write(KIND_KEY, k);
/** GET /api/videos for a chip: all kinds, or ?kind=. */
export function feedUrl(k: FeedKind, filter: FeedFilter | null = null): string {
  const q = new URLSearchParams();
  if (k !== "all") q.set("kind", k);
  if (filter) q.set("filter", filter);
  const s = q.toString();
  return s ? `/api/videos?${s}` : "/api/videos";
}

/** The line under a summary's title: "Summary · from <source title> (EN)", or "Summary · EN" without a source title; null for a hybrid. */
export function summarySource(v: Pick<VideoSummary, "kind" | "sourceTitle" | "sourceLang">): string | null {
  if (v.kind !== "summary") return null;
  const lang = v.sourceLang.toUpperCase();
  return v.sourceTitle ? `Summary · from ${v.sourceTitle} (${lang})` : `Summary · ${lang}`;
}
/** The source video on YouTube ("Watch original"). */
export const youtubeUrl = (youtubeId: string) => `https://www.youtube.com/watch?v=${encodeURIComponent(youtubeId)}`;

/** 75 → "1:15", 3725 → "1:02:05". */
export function clock(s: number): string {
  const t = Math.max(0, Math.round(s));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = String(t % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

export const KIND_LABEL: Record<SegmentKind, string> = {
  primer: "まずはここから",
  next: "次はこうなる",
  catch: "今のところ",
  replay: "もう一度",
  recap: "まとめ",
};

export type TrackPart = { kind: SegmentKind | "src"; len: number; id?: string };

/** The watch as the track bar draws it: source stretches between the visible segments, each part's length in
 *  seconds (a replay counts at its rate). */
export function timeline(durationS: number, track: HelpTrack, level: number): TrackPart[] {
  const parts: TrackPart[] = [];
  let t = 0;
  for (const s of visibleSegments(track, level)) {
    const at = Math.min(Math.max(s.at, 0), durationS);
    if (at > t) parts.push({ kind: "src", len: at - t });
    t = Math.max(t, at);
    parts.push({ kind: s.kind, len: segmentSeconds(s), id: s.id });
  }
  if (durationS > t) parts.push({ kind: "src", len: durationS - t });
  return parts;
}

/** Where the marker sits on the track (0–1): source time `t` plus the visible segments already passed, and the
 *  part of the one showing now (`showing`, `elapsedInSegment` seconds in). */
export function trackPosition(durationS: number, track: HelpTrack, level: number, t: number, showing: string | null = null, elapsedInSegment = 0): number {
  const segs = visibleSegments(track, level);
  const total = durationS + segs.reduce((a, s) => a + segmentSeconds(s), 0);
  if (!total) return 0;
  let done = Math.min(Math.max(t, 0), durationS);
  for (const s of segs) {
    if (s.id === showing) done += Math.min(elapsedInSegment, segmentSeconds(s));
    else if (s.at < t - 0.05) done += segmentSeconds(s);
  }
  return Math.min(1, done / total);
}

/** The help segments as ticks on the video's scrubber: each one's place in the source (0–1) and its kind. */
export function scrubTicks(durationS: number, track: HelpTrack, level: number): { id: string; kind: SegmentKind; at: number }[] {
  if (!durationS) return [];
  return visibleSegments(track, level).map((s) => ({ id: s.id, kind: s.kind, at: Math.min(1, Math.max(0, s.at / durationS)) }));
}

/** The next segment to show at source time `t`: visible at `level`, not shown yet, at or after `armedFrom` (where
 *  playback last started or was seeked to, so seeking past a segment skips it) and reached (at ≤ t). */
export function dueSegment(track: HelpTrack, level: number, t: number, armedFrom: number, shown: ReadonlySet<string>): HelpSegment | null {
  for (const s of visibleSegments(track, level)) {
    if (shown.has(s.id)) continue;
    if (s.at >= armedFrom - 0.01 && s.at <= t) return s;
  }
  return null;
}

/** Index of the cue playing at `t` (the last one started), or -1 before the first. Cues are sorted by start. */
export function cueAt(cues: TranscriptCue[], t: number): number {
  let lo = 0;
  let hi = cues.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].start <= t + 0.05) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/** How long a hand scroll of the transcript holds off auto-scroll. */
export const USER_SCROLL_HOLD_MS = 4000;

/** Where to scroll the transcript so the current line shows, or null when it already does. Uses client rects, so it
 *  doesn't depend on which element is the line's offsetParent: the line sits `lineRect.top - boxRect.top` below the
 *  pane's visible top, i.e. at `scrollTop + that` in the pane's content. The line lands 30% down the pane. */
export function lineScrollTarget(boxRect: { top: number }, lineRect: { top: number; height: number }, scrollTop: number, clientHeight: number, margin = 8): number | null {
  const top = lineRect.top - boxRect.top + scrollTop;
  if (top >= scrollTop + margin && top + lineRect.height <= scrollTop + clientHeight - margin) return null;
  return Math.max(0, Math.round(top - clientHeight * 0.3));
}

/** A transcript line split around the staged words in it, for bolding them: [text, isWord][]. */
export function markWords(text: string, words: string[]): [string, boolean][] {
  const ws = [...new Set(words.filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!ws.length) return [[text, false]];
  const esc = ws.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return text
    .split(new RegExp(`(${esc.join("|")})`))
    .filter((p) => p !== "")
    .map((p) => [p, ws.includes(p)]);
}

/** Watched seconds not yet reported. `flush` takes them out before sending (so a second flush meanwhile can't send
 *  them twice) and puts them back when the POST fails, so a 503 or a dropped connection loses nothing. */
export class WatchedBuffer {
  private s = 0;
  add(seconds: number) {
    this.s += seconds;
  }
  get pending() {
    return this.s;
  }
  /** Sends at most `maxS` (the server's per-POST cap); the rest waits for the next flush. */
  async flush(send: (deltaS: number) => Promise<boolean>, maxS = Infinity): Promise<boolean> {
    if (!this.s) return true;
    const d = Math.min(this.s, maxS);
    this.s -= d;
    let ok = false;
    try {
      ok = await send(d);
    } catch {
      ok = false;
    }
    if (!ok) this.s += d;
    return ok;
  }
}

/** The bits of an HTMLMediaElement that `startClip` needs (a fake in the unit tests). */
export type ClipMedia = {
  readyState: number;
  seeking: boolean;
  currentTime: number;
  error: { code: number } | null;
  play(): Promise<void>;
  addEventListener(type: string, fn: () => void): void;
  removeEventListener(type: string, fn: () => void): void;
};

/** Resolves on the first of `events`, or at once when `ready()` already holds; rejects on a media error or after
 *  `timeoutMs`. */
export function whenMedia(m: ClipMedia, events: string[], ready: () => boolean, timeoutMs = 15_000): Promise<void> {
  if (ready()) return Promise.resolve();
  if (m.error) return Promise.reject(new Error(`media error ${m.error.code}`));
  return new Promise((resolve, reject) => {
    const done = (ok: boolean) => () => {
      clearTimeout(timer);
      for (const e of events) m.removeEventListener(e, onOk);
      m.removeEventListener("error", onErr);
      if (ok) resolve();
      else reject(new Error(m.error ? `media error ${m.error.code}` : "timed out"));
    };
    const onOk = done(true);
    const onErr = done(false);
    const timer = setTimeout(onErr, timeoutMs);
    for (const e of events) m.addEventListener(e, onOk);
    m.addEventListener("error", onErr);
  });
}

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out")), ms);
    p.then(
      (v) => (clearTimeout(timer), resolve(v)),
      (e: unknown) => (clearTimeout(timer), reject(e instanceof Error ? e : new Error(String(e)))),
    );
  });

/** Plays a clip from `startS`, whatever the element's load state. MUST be called straight from the tap handler:
 *  WebKit (iOS Safari) only starts audible video from a user gesture, so play() runs synchronously here, before
 *  anything is awaited. With metadata already loaded (e.g. one element reused for several clips) it seeks to the
 *  start first, which is a plain assignment. Before metadata, play() also starts the load; the src's #t= fragment
 *  usually puts it at the start, and once it plays the position is checked and corrected. A play() aborted by a
 *  load is retried when the media can play: the tap's play() has already unlocked the element, so that retry
 *  needs no gesture. Rejects on NotAllowedError, a media error, or after `timeoutMs`. */
export function startClip(m: ClipMedia, startS: number, timeoutMs = 15_000): Promise<void> {
  const off = (slack: number) => m.currentTime < startS - 0.25 || m.currentTime > startS + slack;
  const hadMetadata = m.readyState >= 1;
  let started: Promise<void>;
  try {
    if (hadMetadata && off(0.25)) m.currentTime = startS;
    started = m.play();
  } catch (e) {
    return Promise.reject(e instanceof Error ? e : new Error(String(e)));
  }
  return (async () => {
    try {
      await withTimeout(started, timeoutMs);
    } catch (e) {
      if ((e as { name?: string })?.name === "NotAllowedError" || (e as Error).message === "timed out") throw e;
      await whenMedia(m, ["canplay"], () => m.readyState >= 3, timeoutMs);
      await withTimeout(m.play(), timeoutMs);
    }
    if (hadMetadata) return;
    if (m.seeking) await whenMedia(m, ["seeked"], () => !m.seeking, timeoutMs);
    if (off(2)) {
      m.currentTime = startS;
      await whenMedia(m, ["seeked"], () => !m.seeking, timeoutMs);
    }
  })();
}

// ---------- feed ----------

/** A colour for a channel's round avatar, stable per channel name (one of the app's accent tokens). */
const AVATAR_COLOURS = ["var(--orange)", "var(--mint)", "var(--amber)", "var(--blue)", "var(--purple)", "var(--red)"];
export function channelColour(channel: string): string {
  let h = 0;
  for (const c of channel) h = (h * 31 + (c.codePointAt(0) ?? 0)) >>> 0;
  return AVATAR_COLOURS[h % AVATAR_COLOURS.length];
}
/** The avatar's letter: the channel name's first character (a whole code point, so not half a surrogate pair). */
export const channelInitial = (channel: string) => [...channel.trim()][0] ?? "?";

/** The day only (today, yesterday, 3 days ago): a fact inside a Watch line, which has no room for the time. */
export function ageLabel(createdAt: number, now = Date.now()): string {
  return when(createdAt, now).replace(/^(Today|Yesterday).*/, (_, day: string) => day.toLowerCase());
}

/** Home's second chip group, after the kind chips (All · Summaries · Hybrid): Today · one per domain (Home shows only unwatched videos, so there is no Unwatched chip). At
 *  most one is on; tapping it again turns it off (null = no filter). */
export type { FeedFilter };
/** Home's filter chips from the feed's facets (counted by the server over every video of the kind). */
export function feedChips(f: FeedResponse["facets"]): { key: FeedFilter; label: string; n?: number }[] {
  return [{ key: "today", label: "Today", n: f.today }, ...f.domains.map((d) => ({ key: `domain:${d}` as FeedFilter, label: d }))];
}
/** The name shown for a video's channel: a summary's source line ("Summary · from … (EN)"), else the channel. */
export const channelLine = (v: Pick<VideoSummary, "kind" | "sourceTitle" | "sourceLang" | "channel">) => summarySource(v) ?? v.channel;

/** How much of a video was watched (0–1): 1 once completed, else the furthest point reached. */
export const watchedFraction = (v: Pick<VideoSummary, "completedAt" | "maxPositionS" | "durationS">) =>
  v.completedAt ? 1 : v.durationS ? Math.min(1, v.maxPositionS / v.durationS) : 0;

/** The player's Up next list: every other video not yet watched (completed), in feed order (newest first). */
export function upNext(videos: VideoSummary[], currentId: string): VideoSummary[] {
  return videos.filter((v) => v.id !== currentId && !v.completedAt);
}

/** An on/off setting saved one request at a time, the last choice winning (Mark watched / Mark unwatched): taps while a
 *  request is out only change what is wanted, and the next request goes once it lands, so answers can never land out of
 *  order. Each choice carries a `ctx` (passed to `send` and `settled`). `send` resolves true when saved. `settled` gets
 *  the saved state once it matches the latest choice, or (ok false) the last saved state when a request failed, which
 *  also drops the choices after it. */
export function lastChoiceWins<C>(saved: boolean, send: (on: boolean, ctx: C) => Promise<boolean>, settled: (state: boolean, ok: boolean, ctx: C) => void) {
  let want = saved;
  let wantCtx: C | undefined;
  let running = false;
  const drain = async () => {
    running = true;
    while (want !== saved) {
      const on = want;
      const ok = await send(on, wantCtx as C).catch(() => false);
      if (!ok) {
        want = saved;
        running = false;
        return settled(saved, false, wantCtx as C);
      }
      saved = on;
    }
    running = false;
    settled(saved, true, wantCtx as C);
  };
  return {
    set(on: boolean, ctx: C) {
      want = on;
      wantCtx = ctx;
      if (!running) void drain();
    },
  };
}

// ---------- domain mastery page (/watch/domains) ----------

/** Spoke `i` of `n` at radius `r`: the first spoke points straight up, then clockwise. */
export function radarPoint(i: number, n: number, r: number, cx: number, cy: number): [number, number] {
  const a = -Math.PI / 2 + (i * 2 * Math.PI) / Math.max(1, n);
  return [+(cx + r * Math.cos(a)).toFixed(2), +(cy + r * Math.sin(a)).toFixed(2)];
}

/** An SVG path through the non-null weekly scores (0–100), broken where a week has no data; "" when there is none. */
export function sparkPath(series: (number | null)[], w: number, h: number, pad: number): string {
  const x = (i: number) => (series.length < 2 ? w / 2 : pad + (i * (w - 2 * pad)) / (series.length - 1));
  const y = (v: number) => h - pad - (v / 100) * (h - 2 * pad);
  let d = "", pen = false;
  series.forEach((v, i) => {
    if (v === null) return void (pen = false);
    d += `${pen ? "L" : "M"}${+x(i).toFixed(1)} ${+y(v).toFixed(1)}`;
    pen = true;
  });
  return d;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "9 Nov" in Japan time. */
export function dmShortDate(ms: number) {
  const d = new Date(ms + TZ_OFFSET_MS);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

/** "19 Oct": the Monday that starts the week ending on `endIso` (a Sunday, YYYY-MM-DD). */
export function weekStartLabel(endIso: string) {
  const d = new Date(Date.parse(`${endIso}T00:00:00Z`) - 6 * 86_400_000);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

/** The change column: +n / −n / ±0 against 4 weeks ago, "new" when there was no data then, null when there is none now. */
export function changeLabel(d: { hasData: boolean; score: number; then: number | null }): { text: string; cls: string } | null {
  if (!d.hasData) return null;
  if (d.then === null) return { text: "new", cls: "flat" };
  const n = d.score - d.then;
  return n > 0 ? { text: `+${n}`, cls: "up" } : n < 0 ? { text: `−${-n}`, cls: "down" } : { text: "±0", cls: "flat" };
}

/** The card-coverage change column, in percentage points (1 dp): +0.4 / −0.2 / ±0, null with nothing to compare. */
export function cardChangeLabel(c: { coverage: number | null; then: number | null }): { text: string; cls: string } | null {
  if (c.coverage === null || c.then === null) return null;
  const n = Math.round((c.coverage - c.then) * 10) / 10;
  return n > 0 ? { text: `+${n.toFixed(1)}`, cls: "up" } : n < 0 ? { text: `−${(-n).toFixed(1)}`, cls: "down" } : { text: "±0", cls: "flat" };
}

/** "22 Nov" from a YYYY-MM-DD date. */
export function isoShortDate(date: string) {
  const d = new Date(`${date}T00:00:00Z`);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}
