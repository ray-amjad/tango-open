import { Fragment, type ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type StateUpdater } from "preact/hooks";
import { ulid } from "ulid";
import { isSavedCard, mediaUrl, PROGRESS_MAX_DELTA_S, VIDEO_RETENTION_DAYS, type FeedResponse, type HelpSegment, type QuizItemView, type QuizSelfRating, type SavedCardsGroup, type SaveResponse, type VideoCardState, type LineCue, type VideoCardView, type VideoDetail, type VideoRating, type VideoSummary, VIDEO_STARS_MAX } from "@/lib/contract";
import { recordHeard } from "../heard";
import { api } from "../api";
import { Empty } from "../components/Empty";
import { BackIcon, CheckIcon, ForwardIcon, PauseIcon, PlayIcon } from "../components/Icons";
import { SideRow } from "../components/ChipRow";
import { Nav } from "../components/Nav";
import { countUp, glideLine, usePopupExit, useSegmentMotion, useStaggerRows } from "../motion";
import { Skeleton } from "../components/Skeleton";
import { SheetHead } from "../components/SheetHead";
import { crossedLineEnd, loadLineSettings, mineMarkIndex, saveLineSettings, type LineSettings } from "../lines";
import { navigate } from "../router";
import { ExplainSheet, LineBar, LineEnglish, LineJapanese, SearchSheet, SettingsSheet, WordCard, type WordSave } from "./WatchLines";
import type { Settings } from "../types";
import {
  ageLabel,
  channelColour,
  channelLine,
  channelInitial,
  clock,
  cueAt,
  dueSegment,
  FEED_KINDS,
  feedChips,
  feedUrl,
  forgetHelpLevel,
  HELP_LEVEL,
  KIND_LABEL,
  lineScrollTarget,
  loadFeedKind,
  lastChoiceWins,
  loadSpeed,
  SPEEDS,
  saveFeedKind,
  summarySource,
  saveSpeed,
  scrubTicks,
  startClip,
  upNext,
  USER_SCROLL_HOLD_MS,
  WatchedBuffer,
  watchedFraction,
  youtubeUrl,
  type FeedFilter,
  type FeedKind,
} from "../watch";

// Watch (was 見る): Home (the feed), History, Saved cards (Domains is WatchDomains.tsx), the player (video + scrubber with help ticks + transcript,
// Up next beside it on desktop only + Save sheet), the end quiz and the done screen. The help amount is fixed (HELP_LEVEL): no level control.
// No offline mode: the video streams from /m/ with Range requests.

const PROGRESS_EVERY_MS = 15_000;
const nowMs = () => performance.now();
const LONG_PRESS_MS = 550;

function useToast() {
  const [toast, setToast] = useState<string | null>(null);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3000);
    return () => clearTimeout(t);
  }, [toast]);
  return [toast, setToast] as const;
}

function useVideo(id: string) {
  const [detail, setDetail] = useState<VideoDetail | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void api<VideoDetail>(`/api/videos/${encodeURIComponent(id)}`)
      .catch(() => null)
      .then((r) => {
        if (!live) return;
        if (r?.ok) setDetail(r.body);
        else if (r?.status === 404) setMissing(true);
        else setError(r?.body.error ?? "Check your connection, then pull to refresh.");
      });
    return () => void (live = false);
  }, [id]);
  return { detail, setDetail, missing, error };
}

/** A GET of a list endpoint: null while loading (also after the URL changes) or when it failed. */
function useGet<T>(url: string): T | null {
  const [v, setV] = useState<{ url: string; body: T } | null>(null);
  useEffect(() => {
    let live = true;
    void api<T>(url)
      .catch(() => null)
      .then((r) => live && r?.ok && setV({ url, body: r.body }));
    return () => void (live = false);
  }, [url]);
  return v && v.url === url ? v.body : null;
}

/** A paged list (Home, History, Saved cards): the first page, then `more()` appends the next one while `next` is set.
 *  `first` is the first page's whole body (Home's chip facets). A new URL starts over; a late answer for an old URL is
 *  dropped. */
function usePaged<T, B extends { next: string | null } = { next: string | null } & Record<string, unknown>>(url: string, pick: (body: B) => T[]) {
  const [items, setItems] = useState<T[] | null>(null);
  const [first, setFirst] = useState<B | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const urlRef = useRef(url);
  const load = async (cursor: string | null) => {
    setBusy(true);
    setError(false);
    const r = await api<B>(cursor ? `${url}${url.includes("?") ? "&" : "?"}cursor=${encodeURIComponent(cursor)}` : url).catch(() => null);
    if (urlRef.current !== url) return;
    setBusy(false);
    if (!r?.ok) return setError(true);
    if (!cursor) setFirst(r.body);
    setItems((cur) => [...(cursor ? (cur ?? []) : []), ...pick(r.body)]);
    setNext(r.body.next);
  };
  useEffect(() => {
    urlRef.current = url;
    setItems(null);
    setNext(null);
    void load(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one first page per URL
  }, [url]);
  return { items, first, more: next ? () => void load(next) : null, busy, error };
}

/** "Load more" under a paged list, while there is a next page (or the last load failed). */
function MoreButton({ p }: { p: { items: unknown[] | null; more: (() => void) | null; busy: boolean; error: boolean } }) {
  if (!p.items || (!p.more && !p.error)) return null;
  return (
    <p className="actions wmore">
      {p.error && <span className="error">Couldn't load; try again</span>}
      {p.more && (
        <button className="btn block" onClick={p.more} disabled={p.busy}>
          {p.busy ? "Loading…" : "Load more"}
        </button>
      )}
    </p>
  );
}

const Missing = () => <main className="page"><Empty title="No such video" action={{ href: "/watch", label: "Back to Watch" }}>It may have been archived.</Empty></main>;

const LoadFailed = ({ text }: { text: string }) => <main className="page"><Empty title="Can't load this video" action={{ href: "/watch", label: "Back to Watch" }}>{text}</Empty></main>;

const Expired = () => <main className="page"><Empty title="This video has expired" action={{ href: "/watch", label: "Back to Watch" }}>Videos are kept for {VIDEO_RETENTION_DAYS} days. Your saved cards and answers are kept.</Empty></main>;

/** The channel's round avatar: its first character on a colour derived from the name. */
const Avatar = ({ channel }: { channel: string }) => (
  <span className="vav" style={{ background: channelColour(channel) }} aria-hidden lang="ja">
    {channelInitial(channel)}
  </span>
);

/** The one grey meta line: channel · age · N% known · N cards (known in mint, cards in amber). */
function MetaLine({ v, when, channel = true }: { v: VideoSummary; when?: string; channel?: boolean }) {
  const parts: ComponentChildren[] = [];
  const name = channelLine(v);
  if (channel && name) parts.push(<span lang={v.kind === "summary" ? undefined : "ja"}>{name}</span>);
  if (when) parts.push(<span>{when}</span>);
  if (v.coverage !== null) parts.push(<span className="kn">{Math.round(v.coverage)}% known</span>);
  if (v.cardsReady > 0) parts.push(<span className="cn">{v.cardsReady === 1 ? "1 card" : `${v.cardsReady} cards`}</span>);
  if (v.stars) parts.push(<span className="vstars" aria-label={`You rated it ${v.stars} of ${VIDEO_STARS_MAX}`}>★{v.stars}</span>);
  return (
    <span className="vline">
      {parts.map((p, i) => (
        <Fragment key={i}>
          {i > 0 && " · "}
          {p}
        </Fragment>
      ))}
    </span>
  );
}

/** The thumbnail: 16:9, duration badge, red progress bar, ✓ watched badge. */
function Thumb({ v }: { v: VideoSummary }) {
  const watched = watchedFraction(v);
  return (
    <span className="vthumb">
      {v.thumbUrl ? <img src={v.thumbUrl} alt="" loading="lazy" /> : <span className="vthumb-blank" />}
      {v.completedAt && (
        <span className="vbadge">
          <CheckIcon /> watched
        </span>
      )}
      <span className="vdur">{clock(v.durationS)}</span>
      {watched > 0 && !v.completedAt && <i className="vprog" style={{ width: `${watched * 100}%` }} />}
    </span>
  );
}

function VideoCard({ v, when }: { v: VideoSummary; when: string }) {
  return (
    <a className={`vcard${v.completedAt ? " watched" : ""}`} href={`/watch/${v.id}`} data-testid="video-card">
      <Thumb v={v} />
      <span className="vrow">
        <Avatar channel={v.channel} />
        <span className="vmeta">
          <span className="vt" lang="ja">
            {v.title}
          </span>
          <MetaLine v={v} when={when} />
        </span>
      </span>
    </a>
  );
}

/** The learner's 1–5 "did I like it" stars (separate from the difficulty rating). Tapping the lit star again clears it. Saves
 *  at once, one request after another per video, shared by every screen (player, done), so they land in tap order; a
 *  failure goes back to what was last saved. */
const starChains = new Map<string, Promise<void>>();
/** The latest choice per video while its save is still queued: a screen opened meanwhile (Done) starts from it, not
 *  from a fetch that may predate the save. */
const starPending = new Map<string, number | null>();
let starSeq = 0;
function useStars(videoId: string, saved: number | null, onError: () => void) {
  const [stars, setStars] = useState(starPending.has(videoId) ? starPending.get(videoId)! : saved);
  const seqRef = useRef(0);
  const savedRef = useRef(saved);
  const pick = (n: number) => {
    const next = stars === n ? null : n;
    setStars(next);
    const mine = (seqRef.current = ++starSeq);
    starPending.set(videoId, next);
    const run = (starChains.get(videoId) ?? Promise.resolve()).then(async () => {
      const ok = await api(`/api/videos/${videoId}/stars`, { json: { stars: next } })
        .then((r) => r.ok)
        .catch(() => false);
      if (ok) savedRef.current = next;
      if (!ok && mine === seqRef.current) {
        setStars(savedRef.current);
        onError();
      }
    });
    starChains.set(videoId, run);
    void run.then(() => {
      if (starChains.get(videoId) !== run) return;
      starChains.delete(videoId);
      starPending.delete(videoId);
    });
  };
  return [stars, pick] as const;
}

function Stars({ stars, pick, testId = "stars" }: { stars: number | null; pick: (n: number) => void; testId?: string }) {
  return (
    <div className="wstars" role="radiogroup" aria-label="Did you like it?" data-testid={testId}>
      {Array.from({ length: VIDEO_STARS_MAX }, (_, i) => i + 1).map((n) => (
        <button
          key={n}
          type="button"
          role="radio"
          aria-checked={stars === n}
          aria-label={`${n} star${n === 1 ? "" : "s"}`}
          className={stars !== null && n <= stars ? "on" : undefined}
          onClick={() => pick(n)}
        >
          ★
        </button>
      ))}
    </div>
  );
}

/** The phone player's "☆ Rate" pill (the stars row is desktop only): it shows the rating ("★4") and opens a small
 *  popover of the same Stars, which saves through useStars. A pick closes it; so does a tap outside or Escape. The
 *  popover sits outside the sideways-scrolling pill row (which would clip it), so the caller places it. */
function useRatePopover() {
  const [open, setOpen] = useState(false);
  const chipRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      const n = e.target as Node;
      if (!chipRef.current?.contains(n) && !popRef.current?.contains(n)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  return { open, setOpen, chipRef, popRef };
}

// ---------- 1 · Home (the feed) ----------

export function WatchFeed({ settings }: { settings: Settings }) {
  // Kind (All · Summaries · Hybrid) is asked of the server and remembered (#40); the second group filters the list here.
  // The filters are applied by the server (so they see every video, not only the newest page), a page at a time; the
  // chips' counts and domains come from the unfiltered list's facets, kept while a filtered list loads.
  const [kind, setKind] = useState<FeedKind>(loadFeedKind);
  const [filter, setFilter] = useState<FeedFilter | null>(null);
  const p = usePaged<VideoSummary, FeedResponse>(feedUrl(kind, filter), (b) => b.videos);
  const [facets, setFacets] = useState<{ kind: FeedKind; f: FeedResponse["facets"] } | null>(null);
  if (p.first && !filter && facets?.f !== p.first.facets) setFacets({ kind, f: p.first.facets });
  const chipFacets = facets?.kind === kind ? facets.f : null;
  const videos = p.items;
  const rows = useStaggerRows<HTMLDivElement>(!!videos, ".vcard");
  useEffect(forgetHelpLevel, []);
  const pickKind = (k: FeedKind) => {
    setKind(k);
    saveFeedKind(k);
    setFilter(null);
  };
  const shown = videos ?? [];
  const anyVideos = !!chipFacets && (filter !== null || (videos?.length ?? 0) > 0);
  return (
    <>
      <Nav on="watch" testDb={settings.testDb} />
      <main className="page watch-feed">
        <h1 className="vh">Watch</h1>
        <SideRow className="wchips" chosen={kind}>
          <span className="wchip-group" role="radiogroup" aria-label="Kind of video">
            {FEED_KINDS.map(([k, label]) => (
              <button key={k} role="radio" aria-checked={kind === k} className={`wchip${kind === k ? " on" : ""}`} onClick={() => pickKind(k)}>
                {label}
              </button>
            ))}
          </span>
          {anyVideos && chipFacets && (
            <span className="wchip-group" role="group" aria-label="Filter videos">
              {feedChips(chipFacets).map((c) => (
                <button
                  key={c.key}
                  className={`wchip${filter === c.key ? " on" : ""}`}
                  aria-pressed={filter === c.key}
                  onClick={() => setFilter(filter === c.key ? null : c.key)}
                  lang={c.key.startsWith("domain:") ? "ja" : undefined}
                >
                  {c.label}
                  {c.n !== undefined && ` · ${c.n}`}
                </button>
              ))}
            </span>
          )}
        </SideRow>
        {videos && !videos.length && !filter && (
          <Empty icon="video" title={kind === "summary" ? "No unwatched summaries" : kind === "hybrid" ? "No unwatched hybrid videos" : "Nothing new to watch"}>
            {kind === "summary" || kind === "hybrid" ? "New videos show up here when they are ready." : "Videos you finish are in History."}
          </Empty>
        )}
        {videos && !videos.length && filter && <Empty icon="video" title="No videos here">Try another filter.</Empty>}
        {!videos && (p.error ? <p className="error">Couldn't load videos. Pull to refresh.</p> : <Skeleton variant="video-feed" />)}
        <div ref={rows} className="vgrid">
          {shown.map((v) => (
            <VideoCard key={v.id} v={v} when={ageLabel(v.createdAt)} />
          ))}
        </div>
        <MoreButton p={p} />
      </main>
    </>
  );
}

// ---------- 1b · History ----------

export function WatchHistory({ settings }: { settings: Settings }) {
  const p = usePaged<VideoSummary>("/api/videos/history", (b) => b.videos as VideoSummary[]);
  const videos = p.items;
  const rows = useStaggerRows<HTMLDivElement>(!!videos, ".vcard");
  return (
    <>
      <Nav on="history" testDb={settings.testDb} />
      <main className="page watch-feed">
        <h1 className="vh">History</h1>
        {videos && !videos.length && <Empty icon="video" title="No history yet">Videos you finish show up here, latest first.</Empty>}
        {!videos && (p.error ? <p className="error">Couldn't load history. Pull to refresh.</p> : <Skeleton variant="video-feed" />)}
        <div ref={rows} className="vgrid">
          {(videos ?? []).map((v) => (
            <VideoCard key={v.id} v={v} when={`watched ${ageLabel(v.completedAt!)}`} />
          ))}
        </div>
        <MoreButton p={p} />
      </main>
    </>
  );
}

// ---------- 1c · Saved cards ----------

export function SavedCards({ settings }: { settings: Settings }) {
  const p = usePaged<SavedCardsGroup>("/api/videos/saved", (b) => b.groups as SavedCardsGroup[]);
  const groups = p.items;
  const rows = useStaggerRows<HTMLElement>(!!groups, ".wcard");
  return (
    <>
      <Nav on="saved" testDb={settings.testDb} />
      <main ref={rows} className="page watch-saved">
        <h1 className="vh">Saved cards</h1>
        {groups && !groups.length && <Empty icon="video" title="No saved cards yet">Save a card from a video to find it here.</Empty>}
        {!groups && (p.error ? <p className="error">Couldn't load saved cards. Pull to refresh.</p> : <Skeleton variant="rows" />)}
        {(groups ?? []).map((g) => (
          <section key={g.video.id} className="wsaved" data-testid="saved-group">
            <a className="wsaved-h" href={`/watch/${g.video.id}`}>
              <span className="vthumb sm">{g.video.thumbUrl ? <img src={g.video.thumbUrl} alt="" loading="lazy" /> : <span className="vthumb-blank" />}</span>
              <span className="vmeta">
                <span className="vt" lang="ja">
                  {g.video.title}
                </span>
                <span className="vline">
                  <span lang={g.video.kind === "summary" ? undefined : "ja"}>{channelLine(g.video)}</span> · saved {ageLabel(g.savedAt)} · <span className="cn">{g.cards.length === 1 ? "1 card" : `${g.cards.length} cards`}</span>
                </span>
              </span>
            </a>
            {g.cards.map((c) => (
              <a key={c.id} className="wcard" href={c.noteId ? `/notes/${c.noteId}` : `/watch/${g.video.id}`} data-testid="saved-card">
                {c.pictureUrl ? <img className="fr" src={c.pictureUrl} alt="" loading="lazy" /> : <span className="fr" />}
                <span className="wcard-main">
                  <span className="cw" lang="ja">
                    {c.wordForm}
                    {c.reading && c.reading !== c.wordForm && <span className="cr"> {c.reading}</span>}
                  </span>
                  <span className="cs" lang="ja" dangerouslySetInnerHTML={{ __html: c.sentenceHtml }} />
                </span>
                <ForwardIcon />
              </a>
            ))}
          </section>
        ))}
        <MoreButton p={p} />
      </main>
    </>
  );
}

// ---------- 2 · player ----------

export function WatchPlayer({ id, settings }: { id: string; settings: Settings }) {
  const { detail, setDetail, missing, error } = useVideo(id);
  const list = useGet<{ videos: VideoSummary[] }>("/api/videos");
  useEffect(forgetHelpLevel, []);
  if (missing) return <Missing />;
  if (error) return <LoadFailed text={error} />;
  if (!detail) return <div className="watch-player loading"><Nav on="watch" testDb={settings.testDb} className="wdesk-nav" /><Skeleton variant="video-feed" count={1} /></div>;
  if (detail.video.expired) return <Expired />;
  return <Player key={detail.video.id} d={detail} setD={setDetail} others={list ? upNext(list.videos, detail.video.id) : null} testDb={settings.testDb} />;
}

/** A short silent WAV as a blob: playing it inside the first tap unlocks the narration element on iOS. */
function silentWav(): string {
  const n = 800;
  const b = new DataView(new ArrayBuffer(44 + n));
  const s = (o: number, x: string) => [...x].forEach((c, i) => b.setUint8(o + i, c.charCodeAt(0)));
  s(0, "RIFF");
  b.setUint32(4, 36 + n, true);
  s(8, "WAVEfmt ");
  b.setUint32(16, 16, true);
  b.setUint16(20, 1, true);
  b.setUint16(22, 1, true);
  b.setUint32(24, 8000, true);
  b.setUint32(28, 8000, true);
  b.setUint16(32, 1, true);
  b.setUint16(34, 8, true);
  s(36, "data");
  b.setUint32(40, n, true);
  for (let i = 0; i < n; i++) b.setUint8(44 + i, 128);
  return URL.createObjectURL(new Blob([b.buffer], { type: "audio/wav" }));
}

/** The first pointer is a finger: a phone or a tablet. */
const TOUCH = "(pointer: coarse)";

function Player({ d, setD, others, testDb }: { d: VideoDetail; setD: Dispatch<StateUpdater<VideoDetail | null>>; others: VideoSummary[] | null; testDb: boolean }) {
  const v0 = d.video;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const linesRef = useRef<HTMLDivElement | null>(null);
  const lineMarkerRef = useRef<HTMLElement | null>(null);
  const previousLineRef = useRef<HTMLElement | null>(null);
  const level = HELP_LEVEL;
  const [speed, setSpeed] = useState(loadSpeed);
  const [t, setT] = useState(0);
  const [active, setActive] = useState<HelpSegment | null>(null);
  const [replaying, setReplaying] = useState<HelpSegment | null>(null);
  const [replayFrom, setReplayFrom] = useState(0);
  const [segPaused, setSegPaused] = useState(false);
  const [started, setStarted] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [ended, setEnded] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [toast, setToast] = useToast();
  const [undoMine, setUndoMine] = useState<{ cue: number; word: string } | null>(null);
  const mineInFlight = useRef(new Set<number>());
  useEffect(() => {
    if (!undoMine) return;
    const timer = setTimeout(() => setUndoMine(null), 4500);
    return () => clearTimeout(timer);
  }, [undoMine]);
  // The transcript reader (WatchLines.tsx): settings (localStorage), peeked lines, the open word card and sheets.
  const [ls, setLs] = useState<LineSettings>(() => loadLineSettings());
  const [peek, setPeek] = useState<ReadonlySet<number>>(() => new Set());
  const [word, setWord] = useState<{ cue: number; k: number } | null>(null);
  const [lsheet, setLsheet] = useState<"explain" | "search" | "settings" | null>(null);
  const [explainCue, setExplainCue] = useState(0);
  const engRef = useRef({
    speed,
    armedFrom: 0,
    shown: new Set<string>(),
    active: null as HelpSegment | null,
    replaying: null as HelpSegment | null,
    resumeAt: 0,
    timer: 0 as ReturnType<typeof setTimeout> | 0,
    segStart: 0,
    /** A help segment held by Pause: its narration (or its timer) stops, and Play carries on from the same point. */
    segPaused: false,
    pausedAt: 0,
    timerPaused: false,
    /** Counts narration play() calls: only the latest one's rejection may fall back to the timer. */
    playSeq: 0,
    /** Paused by a tapped word on a phone: closing the word's card plays on. Any other play lets go of it. */
    wordHold: false,
    ended: false,
    watched: new WatchedBuffer(),
    lastTick: 0,
    lastUserScroll: 0,
    completed: !!v0.completedAt,
    pauseAfterLine: ls.pauseAfterLine,
  });
  const setLine = (p: Partial<LineSettings>) => {
    const n = { ...ls, ...p };
    setLs(n);
    saveLineSettings(n);
    engRef.current.pauseAfterLine = n.pauseAfterLine;
  };

  const media = () => videoRef.current!;

  const postProgress = () => {
    const v = videoRef.current;
    if (!v || !engRef.current.watched.pending) return;
    const position = engRef.current.replaying ? engRef.current.resumeAt : v.currentTime;
    void engRef.current.watched.flush((watched) =>
      fetch(`/api/videos/${v0.id}/progress`, {
        method: "POST",
        keepalive: true,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ position_s: position, watched_delta_s: Math.round(watched * 10) / 10 }),
      }).then((r) => r.ok),
      PROGRESS_MAX_DELTA_S,
    );
  };

  const finishFlow = () => {
    postProgress();
    if (!engRef.current.completed) {
      engRef.current.completed = true;
      setWatched(true);
      watchedSync.set(true, { quiet: true });
    }
    if (d.cards.some((c) => c.state === "staged")) setSheet(true);
  };

  /** "Mark watched" without playing to the end (the learner: mark a video off without watching all of it), and its undo. Uses
   *  the same completion as the end of the video; the server keeps the furthest point really played, so the undo goes
   *  back to it whichever session undoes it (#46). One request at a
   *  time, the last tap winning (lastChoiceWins), so a quick tap-tap can't leave the pill and History disagreeing. */
  const [stars, pickStars] = useStars(v0.id, v0.stars, () => setToast("Couldn't save your stars; try again"));
  const { open: rateOpen, setOpen: setRateOpen, chipRef: rateChipRef, popRef: ratePopRef } = useRatePopover();
  const [watched, setWatched] = useState(!!v0.completedAt);
  const [watchedSync] = useState(() =>
    lastChoiceWins<{ quiet: boolean }>(
      !!v0.completedAt,
      async (on) => {
        const r = on
          ? await api(`/api/videos/${v0.id}/complete`, { method: "POST", json: {} })
          : await api(`/api/videos/${v0.id}/uncomplete`, { json: {} });
        return r.ok;
      },
      (state, ok, c) => {
        setWatched(state);
        engRef.current.completed = state;
        if (!ok) setToast("Couldn't save that; try again");
        else if (!c.quiet) setToast(state ? "Marked watched: it's in History now" : "Marked unwatched");
      },
    ),
  );
  const toggleWatched = () => {
    const on = !watched;
    setWatched(on);
    engRef.current.completed = on;
    // Time played since the last progress post still counts: post it now, by the same rule as every progress post
    // (nothing when nothing was played since). Both writes only raise the furthest point, so their order doesn't matter.
    if (!on) postProgress();
    watchedSync.set(on, { quiet: false });
  };

  /** Shows the next due segment at source time `at`; false when there is none. */
  const check = (at: number): boolean => {
    if (engRef.current.active || engRef.current.replaying) return true;
    const s = dueSegment(d.help, HELP_LEVEL, at, engRef.current.armedFrom, engRef.current.shown);
    if (!s) return false;
    show(s);
    return true;
  };

  const show = (s: HelpSegment) => {
    const v = media();
    engRef.current.shown.add(s.id);
    v.pause();
    if (s.replay) {
      engRef.current.replaying = s;
      engRef.current.resumeAt = Math.min(v.currentTime, v0.durationS);
      setReplayFrom(engRef.current.resumeAt);
      setReplaying(s);
      v.currentTime = s.replay.start;
      v.playbackRate = s.replay.rate;
      void v.play().catch(() => {});
      return;
    }
    engRef.current.active = s;
    engRef.current.segStart = nowMs();
    setActive(s);
    const a = audioRef.current;
    if (s.narration_key && a) {
      a.src = mediaUrl(s.narration_key)!;
      a.onended = () => engRef.current.active === s && !engRef.current.segPaused && finish();
      playNarration(a, s);
    } else segFallback(s);
  };

  /** No narration (or it would not play): the segment ends on a timer for the rest of its length. A pause that
   * rejected the narration's play() leaves the timer to Play. */
  const segFallback = (s: HelpSegment) => {
    const eng = engRef.current;
    if (eng.active !== s || eng.timer) return;
    if (eng.segPaused) {
      eng.timerPaused = true;
      return;
    }
    const left = s.duration_s * 1000 - (nowMs() - eng.segStart);
    eng.timer = setTimeout(finish, Math.max(0, left));
  };

  const pauseSegment = () => {
    const eng = engRef.current;
    if (!eng.active || eng.segPaused) return;
    eng.segPaused = true;
    eng.pausedAt = nowMs();
    setSegPaused(true);
    if (eng.timer) {
      clearTimeout(eng.timer);
      eng.timer = 0;
      eng.timerPaused = true;
    }
    eng.playSeq++; // the AbortError this pause gives a pending play() is not a failure
    audioRef.current?.pause();
  };

  const resumeSegment = () => {
    const eng = engRef.current;
    const s = eng.active;
    if (!s || !eng.segPaused) return;
    eng.segPaused = false;
    eng.segStart += nowMs() - eng.pausedAt;
    setSegPaused(false);
    const a = audioRef.current;
    if (a?.ended && !eng.timerPaused && s.narration_key) finish();
    else if (eng.timerPaused || !s.narration_key || !a) {
      eng.timerPaused = false;
      segFallback(s);
    } else playNarration(a, s);
  };

  const playNarration = (a: HTMLAudioElement, s: HelpSegment) => {
    const seq = ++engRef.current.playSeq;
    void a.play().catch(() => seq === engRef.current.playSeq && segFallback(s));
  };

  /** Clears a help segment's state without resuming anything. */
  const dropSegment = () => {
    const eng = engRef.current;
    if (eng.timer) clearTimeout(eng.timer);
    eng.timer = 0;
    eng.segPaused = false;
    eng.timerPaused = false;
    eng.playSeq++;
    setSegPaused(false);
    const a = audioRef.current;
    if (a) {
      a.onended = null;
      a.pause();
    }
    eng.active = null;
    setActive(null);
  };

  const finish = () => {
    dropSegment();
    const v = media();
    if (engRef.current.ended) {
      if (!check(Infinity)) finishFlow();
    } else if (!check(v.currentTime)) void v.play().catch(() => {});
  };

  const endReplay = () => {
    const v = media();
    const back = engRef.current.resumeAt;
    engRef.current.replaying = null;
    setReplaying(null);
    v.playbackRate = engRef.current.speed;
    v.currentTime = back;
    engRef.current.armedFrom = back;
    if (!check(back)) void v.play().catch(() => {});
  };

  const start = () => {
    const v = media();
    setStarted(true);
    const a = audioRef.current;
    const firstHasNarration = !!dueSegment(d.help, HELP_LEVEL, 0.01, 0, engRef.current.shown)?.narration_key;
    if (a && !firstHasNarration) {
      // Unlock the narration element inside this tap (iOS); a later segment's play() then works.
      const url = silentWav();
      a.src = url;
      void a.play().then(() => a.pause(), () => {}).finally(() => URL.revokeObjectURL(url));
    }
    const resume = !v0.completedAt && v0.positionS > 5 && v0.positionS < v0.durationS - 5 ? v0.positionS : 0;
    if (resume) {
      v.currentTime = resume;
      setToast(`Resumed at ${clock(resume)}`);
    }
    engRef.current.armedFrom = resume;
    v.playbackRate = engRef.current.speed;
    if (!check(resume)) void v.play().catch(() => setToast("Tap play again to start"));
  };

  // The loop and timers call the latest render's functions (they see the latest detail and state).
  const liveRef = useRef({ check, endReplay, postProgress, cues: d.transcript.cues });
  useEffect(() => {
    liveRef.current = { check, endReplay, postProgress, cues: d.transcript.cues };
  });

  // The frame loop: segment triggers, replay ends, transcript time and watched seconds.
  useEffect(() => {
    const eng = engRef.current;
    const audio = audioRef.current;
    let raf = 0;
    let lastT = -1;
    let prevT = -1;
    const tick = (now: number) => {
      const v = videoRef.current;
      const dt = engRef.current.lastTick ? Math.min(1, (now - engRef.current.lastTick) / 1000) : 0;
      engRef.current.lastTick = now;
      if (v) {
        if (!v.paused || (engRef.current.active && !engRef.current.segPaused)) engRef.current.watched.add(dt);
        const ct = v.currentTime;
        if (!v.paused) {
          if (engRef.current.replaying?.replay) {
            if (ct >= engRef.current.replaying.replay.end) liveRef.current.endReplay();
          } else if (!liveRef.current.check(ct) && engRef.current.pauseAfterLine && prevT >= 0) {
            // Pause after each line: stop where playback (not a seek) crossed the end of the line it was on.
            if (crossedLineEnd(liveRef.current.cues, prevT, ct)) v.pause();
          }
        }
        prevT = v.paused ? -1 : ct;
        if (Math.abs(ct - lastT) >= 0.2) {
          lastT = ct;
          setT(ct);
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    const every = setInterval(() => liveRef.current.postProgress(), PROGRESS_EVERY_MS);
    const heard = videoRef.current ? recordHeard(videoRef.current, () => ({ kind: "video", item: v0.id, part: "" })) : null;
    const hide = () => document.visibilityState === "hidden" && liveRef.current.postProgress();
    document.addEventListener("visibilitychange", hide);
    return () => {
      cancelAnimationFrame(raf);
      clearInterval(every);
      heard?.off();
      document.removeEventListener("visibilitychange", hide);
      if (eng.timer) clearTimeout(eng.timer);
      audio?.pause();
      liveRef.current.postProgress();
    };
  }, [v0.id]);

  // The current line stays in view unless the learner scrolled the transcript in the last few seconds; once they stop, the
  // next playback tick brings it back (not only the next line change).
  const cur = cueAt(d.transcript.cues, t);
  useLayoutEffect(() => {
    const box = linesRef.current;
    const line = box?.querySelector<HTMLElement>(`.wline[data-i="${cur}"]`) ?? null;
    if (line !== previousLineRef.current) glideLine(box ?? null, previousLineRef.current, line, lineMarkerRef.current);
    previousLineRef.current = line;
  }, [cur, d.transcript.cues]);
  useEffect(() => {
    const box = linesRef.current;
    const line = box?.querySelector<HTMLElement>(`[data-i="${cur}"]`);
    if (!box || !line || Date.now() - engRef.current.lastUserScroll < USER_SCROLL_HOLD_MS) return;
    const target = lineScrollTarget(box.getBoundingClientRect(), line.getBoundingClientRect(), box.scrollTop, box.clientHeight);
    if (target !== null) box.scrollTo({ top: target, behavior: "smooth" });
  }, [cur, t]);

  const changeSpeed = (s: number) => {
    setSpeed(s);
    saveSpeed(s);
    engRef.current.speed = s;
    if (!engRef.current.replaying) media().playbackRate = s;
  };
  /** Pause and Play everywhere, a help segment included: pausing a segment holds it, it never skips it. */
  const togglePlay = () => {
    const v = media();
    if (!started) return start();
    if (engRef.current.active) return engRef.current.segPaused ? resumeSegment() : pauseSegment();
    if (v.paused) void v.play().catch(() => {});
    else v.pause();
  };
  /** On a phone a tapped word pauses what plays (the video or a help segment) until its card is closed; what was
   *  already paused stays paused. A computer keeps playing. */
  const openWord = (cue: number, k: number) => {
    setUndoMine(null);
    const eng = engRef.current;
    if (matchMedia(TOUCH).matches && !eng.wordHold) {
      if (eng.active && !eng.segPaused) {
        eng.wordHold = true;
        pauseSegment();
      } else if (!eng.active && !media().paused) {
        eng.wordHold = true;
        media().pause();
      }
    }
    setWord({ cue, k });
  };
  const closeWord = () => {
    const eng = engRef.current;
    setWord(null);
    if (!eng.wordHold) return;
    eng.wordHold = false;
    if (eng.active) resumeSegment();
    else if (!media().ended) void media().play().catch(() => {});
  };
  const skipHelp = () => {
    if (engRef.current.active) finish();
    else if (engRef.current.replaying) endReplay();
  };
  const seekTo = (s: number) => {
    const v = media();
    // Seeking ends the segment showing, without resuming at its own point.
    if (engRef.current.active) dropSegment();
    if (engRef.current.replaying) {
      engRef.current.replaying = null;
      setReplaying(null);
      v.playbackRate = engRef.current.speed;
    }
    v.currentTime = s;
    engRef.current.armedFrom = s;
    if (!started) setStarted(true);
    void v.play().catch(() => {});
  };

  const cardsByCue = new Map(d.cards.filter((c) => c.cue !== null).map((c) => [c.cue!, c]));
  const mineByCue = new Map(d.mine.map((m) => [m.cue, m]));
  const words = d.cards.map((c) => c.wordForm);
  /** One request per line; a word replaces its pending word. */
  const mine = async (cue: number, wordForm?: string) => {
    if (wordForm) setUndoMine(null);
    if (mineInFlight.current.has(cue)) return;
    const had = mineByCue.get(cue);
    if (cardsByCue.has(cue) || (had && (had.status !== "pending" || !wordForm || had.word === wordForm))) return;
    mineInFlight.current.add(cue);
    try {
      const r = await api<{ request: VideoDetail["mine"][number] & { moved?: boolean } }>(`/api/videos/${v0.id}/mine`, { json: wordForm ? { cue, word: wordForm } : { cue } }).catch(() => null);
      if (r?.ok) {
        setD((current) => current && { ...current, mine: [...current.mine.filter((m) => m.cue !== cue), r.body.request] });
        const m = r.body.request;
        // The open word card says it itself; a message would cover the meaning.
        if (m.status !== "pending" || !word) {
          const message = m.status === "have" ? (m.moved === true ? `You have a card for ${m.word}. It is now at the front of your new cards` : m.moved === false ? `You already learned ${m.word}` : null) : m.status === "fulfilled" ? "This line already has a card" : m.word ? `Hearted ${m.word}: its card comes with the next run` : "Asked for a card from this line: it comes with the next run";
          if (message) setToast(message);
        }
      } else setToast(r?.body.error ?? "Couldn't ask for a card; try again");
    } finally {
      mineInFlight.current.delete(cue);
    }
  };
  const removeMine = async (cue: number, wordForm: string) => {
    if (mineInFlight.current.has(cue)) return;
    mineInFlight.current.add(cue);
    try {
      const r = await api<{ removed: boolean }>(`/api/videos/${v0.id}/mine/${cue}`, { method: "DELETE" }).catch(() => null);
      if (!r?.ok) return setToast(r?.body.error ?? "Couldn't remove the heart; try again");
      if (!r.body.removed) {
        const fresh = await api<VideoDetail>(`/api/videos/${v0.id}`).catch(() => null);
        if (fresh?.ok) setD((current) => current && { ...fresh.body, mine: [...current.mine.filter((m) => m.cue !== cue), ...fresh.body.mine.filter((m) => m.cue === cue)] });
        else setToast(fresh?.body.error ?? "Couldn't refresh this line; try again");
        return;
      }
      setD((current) => current && { ...current, mine: current.mine.filter((m) => m.cue !== cue) });
      closeWord();
      setToast(null);
      setUndoMine({ cue, word: wordForm });
    } finally {
      mineInFlight.current.delete(cue);
    }
  };
  /** Whether `word` can still be saved from line `cue` (one card per line), for the word card and Explain's hearts. */
  const wordSave = (cue: number, word: string, surface = word): WordSave => {
    const card = cardsByCue.get(cue);
    if (card) return { state: card.wordForm === word || card.wordForm === surface ? "card" : "taken", label: `This line has a card: ${card.wordForm}` };
    const m = mineByCue.get(cue);
    if (!m || (m.status === "pending" && !m.word)) return { state: "can", label: `Heart ${word}` };
    if (m.status === "pending" && (m.word === word || m.word === surface)) return { state: "saved", label: "Hearted. Tap the heart again to take it back." };
    if (m.status === "pending") return { state: "replace", label: `This line's card is for ${m.word}. Tap the heart to use this word instead.` };
    if (m.status === "have" && (m.word === word || m.word === surface)) return { state: "have", label: "You have this card." };
    return { state: "taken", label: m.word ? `This line already has a card: ${m.word}` : "This line already has a card" };
  };

  const cues = d.transcript.cues;
  /** A tap on a line (not on a word): with English shown, or Japanese hidden, it jumps there; with English off it peeks
   *  the line's English, and jumps too unless the setting says peek only. */
  const tapLine = (c: LineCue) => {
    closeWord();
    if (ls.english || ls.hideJapanese) return seekTo(c.start);
    setPeek((p) => {
      const n = new Set(p);
      if (n.has(c.i)) n.delete(c.i);
      else n.add(c.i);
      return n;
    });
    if (ls.tap === "both") seekTo(c.start);
  };
  const lineAt = Math.max(0, cur);
  const prevLine = () => {
    const c = cues[lineAt];
    if (!c) return;
    seekTo(t - c.start > 1 || lineAt === 0 ? c.start : cues[lineAt - 1].start);
  };
  const nextLine = () => {
    const c = cues[Math.min(cues.length - 1, cur + 1)];
    if (c) seekTo(c.start);
  };
  const hasNew = cues.some((c) => c.tokens?.some((k) => k.new));

  // Save · N counts the cards still waiting for a decision. Known and skipped ones stay reachable through the "Cards"
  // pill, which is there whenever no card is staged but some card is not added yet.
  const unsaved = d.cards.filter((c) => c.state === "staged");
  const ticks = scrubTicks(v0.durationS, d.help, level);
  const srcT = replaying ? replayFrom : t;
  const pos = v0.durationS ? Math.min(1, Math.max(0, srcT / v0.durationS)) : 0;
  const caption = replaying ? d.transcript.cues[cur]?.text : null;
  const hasQuiz = d.quiz.length > 0;
  const source = summarySource(v0);
  const isPlaying = active ? !segPaused : playing;
  const nextHref = hasQuiz ? `/watch/${v0.id}/quiz` : `/watch/${v0.id}/done`;
  const scrubSeek = (e: MouseEvent) => {
    e.stopPropagation();
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    if (r.width) seekTo(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * v0.durationS);
  };
  const scrubKey = (e: KeyboardEvent) => {
    const step = e.key === "ArrowLeft" ? -5 : e.key === "ArrowRight" ? 5 : 0;
    if (!step) return;
    e.preventDefault();
    seekTo(Math.min(v0.durationS, Math.max(0, srcT + step)));
  };

  return (
    <div className="watch-player" data-video-id={v0.id}>
      <Nav on="watch" testDb={testDb} className="wdesk-nav" phoneTabs={false} />
      <div className="wgrid">
        <div className="wmain">
          <div className="wvideo">
            <video
              ref={videoRef}
              src={v0.videoUrl}
              poster={v0.thumbUrl ?? undefined}
              playsInline
              preload="metadata"
              onPlay={() => {
                // A play event that was still on its way when a word paused the video does not count.
                if (!media().paused) engRef.current.wordHold = false;
                setPlaying(true);
                if (engRef.current.ended) {
                  engRef.current.ended = false;
                  setEnded(false);
                }
              }}
              onPause={() => {
                setPlaying(false);
                postProgress();
              }}
              onSeeking={() => {
                if (!engRef.current.replaying) engRef.current.armedFrom = media().currentTime;
              }}
              onEnded={() => {
                engRef.current.ended = true;
                setEnded(true);
                if (engRef.current.replaying) endReplay();
                else if (!check(Infinity)) finishFlow();
                // The end arrived just as a word paused it: what comes next waits for the card to close.
                if (engRef.current.wordHold) {
                  if (engRef.current.active) pauseSegment();
                  else media().pause();
                }
              }}
              onClick={togglePlay}
            />
            {/* Phone only (the info line carries it on desktop): the time, small, over the video's bottom-left corner. */}
            <span className="wtime" aria-hidden data-testid="watch-time">
              {clock(srcT)} / {clock(v0.durationS)}
            </span>
            <a href="/watch" className="wback" aria-label="Back to Watch">
              <BackIcon />
            </a>
            {(!started || (!playing && !active && !replaying && !ended)) && (
              <button className="wbig" onClick={started ? togglePlay : start} aria-label="Play">
                <PlayIcon />
              </button>
            )}
            {active && (
              <div className={`wseg k-${active.kind}${segPaused ? " paused" : ""}`} onClick={togglePlay} data-testid="segment" data-segment-id={active.id}>
                {active.image_key && <img className="wseg-img" src={mediaUrl(active.image_key)!} alt="" />}
                <div className="wk">
                  {KIND_LABEL[active.kind]} · {clock(active.at)}
                </div>
                {active.title && <div className="wseg-title">{active.title}</div>}
                <div className="big" dangerouslySetInnerHTML={{ __html: active.body_html }} />
                <div className="row2">
                  {active.keywords.map((k) => (
                    <span key={k} className="kw">
                      {k}
                    </span>
                  ))}
                  <span className="grow" />
                  <button
                    className="skip"
                    onClick={(e) => {
                      e.stopPropagation();
                      finish();
                    }}
                    aria-label="Skip this help"
                  >
                    Skip ›
                  </button>
                </div>
                {segPaused && (
                  <div className="wseg-paused" aria-hidden>
                    <PauseIcon />
                  </div>
                )}
              </div>
            )}
            {replaying && (
              <>
                <div className="wreplay-tag">
                  {KIND_LABEL.replay} · {replaying.replay!.rate}×
                </div>
                <button className="wreplay-skip" onClick={skipHelp} aria-label="Skip this replay">
                  Skip ›
                </button>
                {caption && <div className="cc">{caption}</div>}
              </>
            )}
            {ended && !active && !replaying && (
              <div className="wend">
                <div className="wend-h">おわり</div>
                <div className="wend-actions">
                  {unsaved.length > 0 && (
                    <button className="btn" onClick={() => setSheet(true)}>
                      Save · {unsaved.length}
                    </button>
                  )}
                  <a className="btn primary" href={nextHref}>
                    {hasQuiz ? "Quiz" : "Done"} <ForwardIcon />
                  </a>
                </div>
              </div>
            )}
            {/* The YouTube-style scrubber: red progress over the source, the help segments as coloured ticks. */}
            <div
              className="wscrub"
              role="slider"
              tabIndex={0}
              aria-label="Seek"
              aria-valuemin={0}
              aria-valuemax={Math.round(v0.durationS)}
              aria-valuenow={Math.round(srcT)}
              aria-valuetext={`${clock(srcT)} of ${clock(v0.durationS)}`}
              onClick={scrubSeek}
              onKeyDown={scrubKey}
              data-testid="scrubber"
            >
              <div className="wscrub-bar">
                <i className="wscrub-fill" style={{ width: `${pos * 100}%` }} />
                {ticks.map((k) => (
                  <b key={k.id} className={`wtick p-${k.kind}${k.id === (active?.id ?? replaying?.id) ? " now" : ""}`} style={{ left: `${k.at * 100}%` }} data-kind={k.kind} />
                ))}
              </div>
              <span className="wscrub-knob" style={{ left: `${pos * 100}%` }} />
            </div>
          </div>
          <div className="winfo">
            <h1 className="wtitle" lang="ja">
              {v0.title}
            </h1>
            {source && <p className="wsource">{source}</p>}
            <div className="wchan">
              <Avatar channel={v0.channel} />
              <div className="wchan-main">
                <div className="wch" lang="ja">
                  {v0.channel}
                </div>
                <div className="vline">
                  <span className="wch-inline" lang="ja">
                    {v0.channel} ·{" "}
                  </span>
                  {clock(srcT)} / {clock(v0.durationS)}
                  {v0.coverage !== null && (
                    <>
                      {" · "}
                      <span className="kn">{Math.round(v0.coverage)}% known</span>
                    </>
                  )}
                  {v0.domain && (
                    <span className="wdom" lang="ja">
                      {" · "}
                      {v0.domain}
                    </span>
                  )}
                </div>
              </div>
              <SideRow className="wpills">
                <button className="wpill icon" onClick={togglePlay} aria-label={isPlaying ? "Pause" : "Play"} data-testid="play-pause">
                  {isPlaying ? <PauseIcon /> : <PlayIcon />}
                </button>
                {unsaved.length > 0 ? (
                  <button className="wpill primary" onClick={() => setSheet(true)}>
                    ★ Save · {unsaved.length}
                  </button>
                ) : (
                  d.cards.some((c) => !isSavedCard(c.state)) && (
                    <button className="wpill" onClick={() => setSheet(true)} aria-label="Cards from this video">
                      Cards
                    </button>
                  )
                )}
                <a className="wpill" href={nextHref}>
                  {hasQuiz ? "Quiz" : "Done"} <ForwardIcon />
                </a>
                <button className={`wpill${watched ? " on" : ""}`} onClick={toggleWatched} aria-pressed={watched} data-testid="mark-watched">
                  {watched ? (
                    <>
                      <CheckIcon /> Watched
                    </>
                  ) : (
                    "Mark watched"
                  )}
                </button>
                <button
                  ref={rateChipRef}
                  className={`wpill wratechip${stars ? " rated" : ""}`}
                  onClick={() => setRateOpen(!rateOpen)}
                  aria-expanded={rateOpen}
                  aria-haspopup="true"
                  aria-label={stars ? `Your rating: ${stars} of ${VIDEO_STARS_MAX}. Change it` : "Rate this video"}
                  data-testid="rate-chip"
                >
                  {stars ? `★${stars}` : "☆ Rate"}
                </button>
                {source && (
                  <a className="wpill" href={youtubeUrl(v0.youtubeId)} target="_blank" rel="noopener noreferrer">
                    Watch original <span aria-hidden>↗</span>
                  </a>
                )}
                <label className="wpill wspeed">
                  {speed}× <span aria-hidden>▾</span>
                  <select value={speed} onChange={(e) => changeSpeed(Number(e.currentTarget.value))} aria-label="Playback speed" data-testid="watch-speed">
                    {SPEEDS.map((v) => (
                      <option key={v} value={v}>
                        {v}×
                      </option>
                    ))}
                  </select>
                </label>
              </SideRow>
            </div>
            {rateOpen && (
              <div className="wratepop" ref={ratePopRef} data-testid="rate-pop">
                <Stars
                  stars={stars}
                  testId="rate-stars"
                  pick={(n) => {
                    pickStars(n);
                    setRateOpen(false);
                  }}
                />
              </div>
            )}
            <div className="wrate">
              <span className="wrate-k">Did you like it?</span>
              <Stars stars={stars} pick={pickStars} />
            </div>
          </div>
        </div>
        <div className="wside">
          <section className="wpanel wpanel-t" aria-label="Transcript">
            <div className="wph">
              <span>Transcript</span>
              <span className="wph-hint">click a line to jump</span>
            </div>
            <div
              className={`wlines furi-${ls.furigana}${ls.romaji ? " rm-on" : ""}${ls.hideJapanese ? " ja-off" : ""}`}
              ref={linesRef}
              onTouchStart={() => (engRef.current.lastUserScroll = Date.now())}
              onPointerDown={() => (engRef.current.lastUserScroll = Date.now())}
              onWheel={() => (engRef.current.lastUserScroll = Date.now())}
              data-testid="transcript"
            >
              <i ref={lineMarkerRef} className="wline-motion" aria-hidden="true" />
              {cues.map((c) => (
                <Line
                  key={c.i}
                  cue={c}
                  words={words}
                  now={c.i === cur}
                  past={c.i < cur}
                  card={cardsByCue.get(c.i) ?? null}
                  request={mineByCue.get(c.i) ?? null}
                  english={ls.english}
                  peek={peek.has(c.i)}
                  hideJapanese={ls.hideJapanese}
                  romaji={ls.romaji}
                  openWord={word?.cue === c.i ? word.k : null}
                  onTap={() => tapLine(c)}
                  onWord={(k) => openWord(c.i, k)}
                  onMine={() => void mine(c.i)}
                />
              ))}
            </div>
            <LineBar
              english={ls.english}
              toggleEnglish={() => {
                setLine({ english: !ls.english });
                setPeek(new Set());
              }}
              playing={isPlaying}
              togglePlay={togglePlay}
              prev={prevLine}
              next={nextLine}
              explain={() => {
                if (!cues.length) return;
                setExplainCue(lineAt);
                setLsheet("explain");
              }}
              search={() => setLsheet("search")}
              settings={() => setLsheet("settings")}
            />
          </section>
          <section className="wpanel wpanel-u" aria-label="Up next">
            <div className="wph">
              <span>Up next</span>
            </div>
            <div className="wup" data-testid="up-next">
              {others?.map((v) => (
                <a key={v.id} className="wup-row" href={`/watch/${v.id}`} data-testid="up-next-item">
                  <Thumb v={v} />
                  <span className="vmeta">
                    <span className="vt" lang="ja">
                      {v.title}
                    </span>
                    <span className="vline" lang={v.kind === "summary" ? undefined : "ja"}>
                      {channelLine(v)}
                    </span>
                    <MetaLine v={v} channel={false} />
                  </span>
                </a>
              ))}
              {others && !others.length && <p className="empty">No unwatched videos right now.</p>}
            </div>
          </section>
        </div>
      </div>
      <audio ref={audioRef} preload="none" />
      {sheet && (
        <SaveSheet
          videoId={v0.id}
          cards={d.cards}
          onClose={() => setSheet(false)}
          onSaved={(r) => {
            setD({ ...d, cards: r.cards, video: { ...d.video, cardsAdded: r.cards.filter((c) => isSavedCard(c.state)).length, cardsReady: r.cards.filter((c) => c.state === "staged").length } });
            setSheet(false);
            setToast(savedToast(r));
            if (engRef.current.ended) navigate(nextHref);
          }}
        />
      )}
      {word && cues[word.cue]?.tokens?.[word.k] && (
        <WordCard
          videoId={v0.id}
          cue={cues[word.cue]}
          k={word.k}
          save={wordSave(word.cue, cues[word.cue].tokens![word.k].base ?? cues[word.cue].tokens![word.k].surface, cues[word.cue].tokens![word.k].surface)}
          onSave={(w) => void mine(word.cue, w)}
          onRemove={() => void removeMine(word.cue, mineByCue.get(word.cue)?.word ?? cues[word.cue].tokens![word.k].base ?? cues[word.cue].tokens![word.k].surface)}
          onPlayLine={() => seekTo(cues[word.cue].start)}
          onClose={closeWord}
        />
      )}
      {lsheet === "explain" && cues[explainCue] && <ExplainSheet videoId={v0.id} cue={cues[explainCue]} onClose={() => setLsheet(null)} saveFor={(w) => wordSave(explainCue, w)} onWord={(w) => void mine(explainCue, w)} />}
      {lsheet === "search" && (
        <SearchSheet
          cues={cues}
          onClose={() => setLsheet(null)}
          onPick={(c) => {
            setLsheet(null);
            engRef.current.lastUserScroll = 0;
            seekTo(c.start);
          }}
        />
      )}
      {lsheet === "settings" && <SettingsSheet s={ls} set={setLine} speed={speed} setSpeed={changeSpeed} hasNew={hasNew} onClose={() => setLsheet(null)} />}
      {toast && <div className="toast">{toast}</div>}
      {undoMine && <div className="undo-bar" role="status"><span>Heart removed: {undoMine.word}</span><button className="btn sm" onClick={() => { const m = undoMine; setUndoMine(null); void mine(m.cue, m.word); }}>Undo</button></div>}
    </div>
  );
}

/** A transcript line's ★: amber while its card waits for Save, mint once saved (added, or moved to the front), dim grey
 *  when the learner already has the word or left it unticked. */
const STAR: Record<VideoCardState, { cls: string; title: string }> = {
  staged: { cls: "", title: "A card is ready" },
  added: { cls: " added", title: "Card added" },
  moved: { cls: " added", title: "Your card moved to the front" },
  already_known: { cls: " known", title: "Already in your deck" },
  skipped: { cls: " known", title: "Skipped" },
};

function Line(p: {
  cue: LineCue;
  words: string[];
  now: boolean;
  past: boolean;
  card: VideoCardView | null;
  request: VideoDetail["mine"][number] | null;
  english: boolean;
  peek: boolean;
  hideJapanese: boolean;
  romaji: boolean;
  openWord: number | null;
  onTap: () => void;
  onWord: (k: number) => void;
  onMine: () => void;
}) {
  const pressRef = useRef<{ timer: ReturnType<typeof setTimeout> | 0; fired: boolean; x: number; y: number }>({ timer: 0, fired: false, x: 0, y: 0 });
  const canMine = !p.card && !p.request;
  const clear = () => {
    if (pressRef.current.timer) clearTimeout(pressRef.current.timer);
    pressRef.current.timer = 0;
  };
  const c = p.cue;
  const markIndex = mineMarkIndex(c.tokens, p.request?.word ?? p.card?.wordForm ?? null);
  const marked = !!p.request && !p.hideJapanese && markIndex >= 0;
  return (
    <div
      className={`wline${p.now ? " now" : ""}${p.past ? " past" : ""}`}
      data-i={c.i}
      data-testid="line"
      onPointerDown={(e) => {
        pressRef.current = { fired: false, x: e.clientX, y: e.clientY, timer: 0 };
        if (canMine)
          pressRef.current.timer = setTimeout(() => {
            pressRef.current.fired = true;
            p.onMine();
          }, LONG_PRESS_MS);
      }}
      onPointerMove={(e) => Math.hypot(e.clientX - pressRef.current.x, e.clientY - pressRef.current.y) > 10 && clear()}
      onPointerUp={clear}
      onPointerCancel={clear}
      onContextMenu={(e) => e.preventDefault()}
      onClick={(e) => {
        if (pressRef.current.fired) return;
        // A tap on a word opens its card (the routine writes a line's words); anywhere else is the line's own tap.
        const w = (e.target as HTMLElement).closest<HTMLElement>("[data-k]");
        if (w && !p.hideJapanese) return p.onWord(Number(w.dataset.k));
        p.onTap();
      }}
    >
      <span className="t">{clock(c.start)}</span>
      <span className="x">
        {!p.hideJapanese && <LineJapanese cue={c} words={p.card ? [p.card.wordForm] : p.words} open={p.openWord} romaji={p.romaji} mark={marked ? { k: markIndex, status: p.request!.status } : null} />}
        <LineEnglish cue={c} show={p.english || p.hideJapanese} peek={p.peek} />
      </span>
      {p.card ? (
        <span className={`star${STAR[p.card.state].cls}`} title={STAR[p.card.state].title}>
          ★
        </span>
      ) : p.request ? (
        marked ? null : <span className={`req ${p.request.status}`} title={p.request.status === "pending" ? "Card requested" : p.request.status === "have" ? "You have this card" : "Card made"}>
          {p.request.status === "pending" ? "…" : p.request.status === "have" ? "have it" : "★"}
        </span>
      ) : (
        p.now && (
          <button
            className="mine-btn"
            onClick={(e) => {
              e.stopPropagation();
              p.onMine();
            }}
            aria-label="Make a card from this line"
          >
            ＋ card
          </button>
        )
      )}
    </div>
  );
}

// ---------- 3 · save sheet ----------

/** A word the learner knew at publish (no note_id): ticking it updates their existing note in place (and restores its card if
 *  suspended). An already_known card that keeps a note_id was an in-deck card studied since publish: Save leaves it
 *  alone (`known`). */
const updatesNote = (c: VideoCardView) => c.state === "already_known" && !c.noteId;

/** The Save button: "Add 3 to queue" (new notes and in-deck cards moved forward, and updated), or with ticked known
 *  words (they update the learner's existing card in place) "Add 3 · Update 1". */
function saveLabel(ticked: VideoCardView[]) {
  const update = ticked.filter(updatesNote).length;
  const add = ticked.filter((c) => c.state !== "already_known").length;
  if (!update) return `Add ${add} to queue`;
  return add ? `Add ${add} · Update ${update}` : `Update ${update}`;
}

/** The toast after a Save. Moved cards are existing cards updated too, so they count in both parts. */
function savedToast(r: SaveResponse) {
  const parts = [];
  const front = r.added.length + r.moved.length;
  if (front) parts.push(`${front} card${front === 1 ? "" : "s"} now at the front of your new queue`);
  const updated = r.updated.length + r.moved.length;
  if (updated) parts.push(`${updated} existing card${updated === 1 ? "" : "s"} updated`);
  if (r.restored.length) parts.push(`${r.restored.length} restored`);
  return parts.join(" · ") || "Nothing new to add";
}

function SaveSheet({ videoId, cards, onClose, onSaved }: { videoId: string; cards: VideoCardView[]; onClose: () => void; onSaved: (r: SaveResponse) => void }) {
  const popup = usePopupExit<HTMLDivElement>();
  const open = cards.filter((c) => !isSavedCard(c.state));
  const added = cards.filter((c) => isSavedCard(c.state));
  const [ticked, setTicked] = useState(() => new Set(open.filter((c) => c.state === "staged").map((c) => c.id)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toggle = (id: string) => {
    const n = new Set(ticked);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    setTicked(n);
  };
  const add = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    // In video order, as the server queues them.
    const ids = open.filter((c) => ticked.has(c.id)).map((c) => c.id);
    const r = await api<SaveResponse>(`/api/videos/${videoId}/save`, { json: { card_ids: ids } }).catch(() => null);
    setBusy(false);
    if (r?.ok) onSaved(r.body);
    else setError(r?.body.error ?? "Couldn't save; check the connection and try again");
  };
  return (
    <div className="sheet-layer" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={popup} className="sheet wsave" role="dialog" aria-label="Save cards">
        <div className="grab" />
        <SheetHead title="Save to Tango" onClose={onClose} />
        <p className="hint">They go to the front of your new queue, in the order they come in the video. Untick any you don't want.</p>
        {open.map((c) => (
          <button key={c.id} className="wcard" role="checkbox" aria-checked={ticked.has(c.id)} onClick={() => toggle(c.id)} data-testid="save-card">
            <span className={`ck${ticked.has(c.id) ? "" : " off"}`}>
              <CheckIcon />
            </span>
            {c.pictureUrl ? <img className="fr" src={c.pictureUrl} alt="" loading="lazy" /> : <span className="fr" />}
            <span className="wcard-main">
              <span className="cw">
                {c.wordForm}
                {/* the learner's unstudied new card for this word: Save moves it forward and gives it this video's sentence. */}
                {((c.noteId && (c.state === "staged" || c.state === "skipped")) || updatesNote(c)) && (
                  <span className="indeck" title="Already in your deck: saving updates this card">
                    In your deck
                  </span>
                )}
              </span>
              {updatesNote(c) ? (
                <span className="cs muted">{c.suspended ? "Tick to restore + update" : "Tick to update it"}</span>
              ) : c.state === "already_known" ? (
                <span className="cs muted">In your deck · studied</span>
              ) : (
                <span className="cs" dangerouslySetInnerHTML={{ __html: c.sentenceHtml }} />
              )}
            </span>
          </button>
        ))}
        {added.length > 0 && (
          <p className="hint">
            <CheckIcon /> {added.length} already added from this video
          </p>
        )}
        {error && <p className="error">{error}</p>}
        <div className="sheet-foot">
          <button className="btn" onClick={onClose}>
            Later
          </button>
          <button className="btn primary" onClick={() => void add()} disabled={busy || !ticked.size}>
            {busy ? "Saving…" : saveLabel(open.filter((c) => ticked.has(c.id)))}
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------- 4 · quiz ----------

const SELF: [QuizSelfRating, string][] = [
  ["missed", "Missed"],
  ["partly", "Partly"],
  ["got_it", "Got it"],
];

export function WatchQuiz({ id }: { id: string }) {
  const { detail, setDetail, missing, error } = useVideo(id);
  const [n, setN] = useState(0);
  if (missing) return <Missing />;
  if (error) return <LoadFailed text={error} />;
  if (!detail) return <main className="page" />;
  const items = detail.quiz;
  if (!items.length) {
    navigate(`/watch/${id}/done`, true);
    return null;
  }
  const item = items[Math.min(n, items.length - 1)];
  const next = () => (n + 1 < items.length ? setN(n + 1) : navigate(`/watch/${detail.video.id}/done`));
  return (
    <div className="watch-quiz">
      <div className="topbar">
        <a href={`/watch/${detail.video.id}`} className="back">
          <BackIcon />
          <span className="t">Back to video</span>
        </a>
        <span className="grow" />
        <span className="counter">
          Quiz {n + 1} / {items.length}
        </span>
      </div>
      <div className="focus-steps">
        {items.map((q, i) => (
          <i key={q.id} className={i < n ? "d" : i === n ? "a" : ""} />
        ))}
      </div>
      <QuizCard
        key={item.id}
        videoId={detail.video.id}
        videoUrl={detail.video.videoUrl}
        poster={detail.video.thumbUrl}
        item={item}
        last={n + 1 === items.length}
        onAnswered={(a) => setDetail({ ...detail, quiz: detail.quiz.map((q) => (q.id === item.id ? { ...q, answer: a } : q)) })}
        onNext={next}
      />
    </div>
  );
}

function QuizCard(p: { videoId: string; videoUrl: string; poster: string | null; item: QuizItemView; last: boolean; onAnswered: (a: NonNullable<QuizItemView["answer"]>) => void; onNext: () => void }) {
  const { item } = p;
  const ref = useRef<HTMLVideoElement | null>(null);
  const [clipPlaying, setClipPlaying] = useState(false);
  const [clipLoading, setClipLoading] = useState(false);
  const [clipError, setClipError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [again, setAgain] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const answered = item.answer && !again ? item.answer : null;

  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const v = ref.current;
      // Not while seeking: a clip started before its metadata may sit elsewhere until startClip moves it.
      if (v && !v.paused && !v.seeking && v.currentTime >= item.endS) {
        v.pause();
        setClipPlaying(false);
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [item.endS]);

  const play = async () => {
    const v = ref.current;
    if (!v || clipLoading) return;
    if (clipPlaying) {
      v.pause();
      return setClipPlaying(false);
    }
    // startClip calls play() synchronously, inside this tap (iOS needs the gesture), and fixes the start once the
    // metadata is in; nothing may be awaited before it. See web/src/watch.ts.
    const started = startClip(v, item.startS);
    setClipLoading(true);
    setClipError(null);
    try {
      await started;
      setClipPlaying(true);
    } catch {
      v.pause();
      setClipError("Couldn't play the clip; tap ▶ to try again");
    } finally {
      setClipLoading(false);
    }
  };
  const rate = async (r: QuizSelfRating) => {
    setBusy(true);
    setError(null);
    const res = await api<{ answer: NonNullable<QuizItemView["answer"]> }>(`/api/videos/${p.videoId}/quiz/${item.id}/answer`, {
      json: { id: ulid(), text: text.trim(), self_rating: r },
    }).catch(() => null);
    setBusy(false);
    if (!res?.ok) return setError(res?.body.error ?? "Couldn't save the answer; try again");
    p.onAnswered(res.body.answer);
    p.onNext();
  };

  return (
    <main className="wq">
      <div className="qclip">
        <video ref={ref} src={`${p.videoUrl}#t=${item.startS}`} poster={p.poster ?? undefined} playsInline preload="metadata" onPause={() => setClipPlaying(false)} onClick={() => void play()} />
        {!clipPlaying && (
          <button className={`wbig${clipLoading ? " loading" : ""}`} onClick={() => void play()} disabled={clipLoading} aria-busy={clipLoading} aria-label={clipLoading ? "Loading the clip" : "Play the clip"}>
            <PlayIcon />
          </button>
        )}
        <span className="vdur">
          {clock(item.endS - item.startS)} · {clock(item.startS)}
        </span>
      </div>
      {clipError && <p className="error">{clipError}</p>}
      <div className="qq">{item.question}</div>
      {item.questionEn && (
        <p className="qq-en" lang="en" data-testid="question-en">
          {item.questionEn}
        </p>
      )}
      {answered ? (
        <>
          <div className="you">
            <div className="wk">YOU · {SELF.find(([k]) => k === answered.selfRating)?.[1]}</div>
            {answered.answerText || <span className="muted">(no answer typed)</span>}
          </div>
          <Reference item={item} />
          {answered.feedbackText ? (
            <div className="ai-fb">
              <div className="wk">AI</div>
              <p>{answered.feedbackText}</p>
            </div>
          ) : (
            <p className="hint">AI feedback on this answer comes with the next routine run.</p>
          )}
          <div className="wq-foot">
            <button className="btn" onClick={() => (setAgain(true), setRevealed(false), setText(""))}>
              Answer again
            </button>
            <button className="btn primary" onClick={p.onNext}>
              {p.last ? "Done" : "Next"} <ForwardIcon />
            </button>
          </div>
        </>
      ) : (
        <>
          <textarea
            className="input wq-text"
            placeholder="日本語でも英語でもOK (or leave it blank)"
            value={text}
            disabled={revealed}
            onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
            aria-label="Your answer"
          />
          {!revealed ? (
            <div className="wq-foot">
              <button className="btn primary" onClick={() => setRevealed(true)}>
                Show answer
              </button>
            </div>
          ) : (
            <>
              <Reference item={item} />
              <h3 className="section-label">How did you do?</h3>
              <div className="wq-rate">
                {SELF.map(([k, label]) => (
                  <button key={k} className={`btn r-${k}`} disabled={busy} onClick={() => void rate(k)}>
                    {label}
                  </button>
                ))}
              </div>
            </>
          )}
          {error && <p className="error">{error}</p>}
        </>
      )}
    </main>
  );
}

/** The reference answer and key points, each with its English under it when the item has English. Key points pair up
 *  line by line when both lists are the same length; otherwise the English ones follow as their own list. */
const Reference = ({ item }: { item: QuizItemView }) => {
  const paired = item.keyPointsEn.length === item.keyPoints.length;
  return (
    <div className="ref" data-testid="reference">
      <div className="wk">Answer</div>
      <p>{item.reference}</p>
      {item.referenceEn && (
        <p className="en" lang="en" data-testid="reference-en">
          {item.referenceEn}
        </p>
      )}
      {item.keyPoints.length > 0 && (
        <ul>
          {item.keyPoints.map((k, i) => (
            <li key={k}>
              {k}
              {paired && (
                <span className="en" lang="en">
                  {item.keyPointsEn[i]}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {!paired && item.keyPointsEn.length > 0 && (
        <ul className="en" lang="en">
          {item.keyPointsEn.map((k) => (
            <li key={k}>{k}</li>
          ))}
        </ul>
      )}
    </div>
  );
};

// ---------- 5 · done ----------

const RATINGS: [VideoRating, string][] = [
  ["too_easy", "Too easy"],
  ["just_right", "Just right"],
  ["too_hard", "Too hard"],
];

export function WatchDone({ id }: { id: string }) {
  const { detail, setDetail, missing, error } = useVideo(id);
  if (missing) return <Missing />;
  if (error) return <LoadFailed text={error} />;
  if (!detail) return <main className="page" />;
  return <Done key={detail.video.id} detail={detail} setDetail={setDetail} />;
}

function Done({ detail, setDetail }: { detail: VideoDetail; setDetail: (d: VideoDetail) => void }) {
  const addedRef = useRef<HTMLDivElement>(null);
  const quizRef = useRef<HTMLSpanElement>(null);
  const segmentClick = useSegmentMotion();
  const [toast, setToast] = useToast();
  const [stars, pickStars] = useStars(detail.video.id, detail.video.stars, () => setToast("Couldn't save your stars; try again"));
  // "complete" once per visit: keyed on the video id, not on `detail`, which every rating choice replaces.
  const videoId = detail.video.id;
  const doneAt = detail.video.completedAt;
  useEffect(() => {
    if (videoId && !doneAt) void api(`/api/videos/${videoId}/complete`, { method: "POST", json: {} }).catch(() => null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- doneAt is read once, when the video first loads
  }, [videoId]);
  const v = detail.video;
  // New notes plus existing new cards moved forward: all of them are at the front of the queue now.
  const added = detail.cards.filter((c) => isSavedCard(c.state)).length;
  const answered = detail.quiz.filter((q) => q.answer);
  const got = answered.filter((q) => q.answer!.selfRating === "got_it").length;
  const weak = answered.filter((q) => q.answer!.selfRating !== "got_it");
  useLayoutEffect(() => {
    const stopAdded = countUp(addedRef.current, 0, added, 600);
    const stopQuiz = countUp(quizRef.current, 0, got, 700);
    return () => { stopAdded(); stopQuiz(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one entrance per completed video
  }, []);
  const rate = async (r: VideoRating) => {
    setDetail({ ...detail, video: { ...v, rating: r } });
    await api(`/api/videos/${v.id}/rate`, { json: { rating: r } }).catch(() => null);
  };
  return (
    <div className="watch-done">
      <main className="page" onClickCapture={segmentClick}>
        <h1 className="jp">お疲れさま 🎉</h1>
        <p className="sub jp">{v.title}</p>
        <div className="today-big wstats">
          <div>
            <div ref={addedRef} className="v ok">{added}</div>
            <div className="k2">cards queued</div>
          </div>
          <div>
            <div className="v">{detail.quiz.length ? <><span ref={quizRef}>{got}</span>/{detail.quiz.length}</> : "–"}</div>
            <div className="k2">quiz</div>
          </div>
          <div>
            <div className="v">{Math.max(1, Math.round(v.watchedS / 60))}m</div>
            <div className="k2">watched</div>
          </div>
        </div>
        <ul className="wlist">
          <li>{added ? `${added} card${added === 1 ? " is" : "s are"} now at the front of your new queue` : "No cards saved from this video"}</li>
          {weak.map((q) => (
            <li key={q.id} className="jp">
              {q.answer!.selfRating === "missed" ? "Missed" : "Partly"}: {q.question}
            </li>
          ))}
          {detail.mine.some((m) => m.status === "pending") && <li>The lines you asked cards for come with the next routine run</li>}
        </ul>
        <h3 className="section-label">Did you like it?</h3>
        <Stars stars={stars} pick={pickStars} />
        <h3 className="section-label">How hard was it?</h3>
        <div className="seg even" role="radiogroup" aria-label="How hard was it?">
          {RATINGS.map(([r, label]) => (
            <button key={r} role="radio" aria-checked={v.rating === r} className={v.rating === r ? "on" : undefined} onClick={() => void rate(r)}>
              {label}
            </button>
          ))}
        </div>
        <p className="hint">Your stars, difficulty, quiz answers and what you watched are what the routine reads to pick the next videos.</p>
      </main>
      <div className="wfoot">
        <a className="btn" href={`/watch/${v.id}`}>
          Rewatch
        </a>
        {added > 0 && detail.deckId ? (
          <a className="btn primary" href={`/review/${detail.deckId}?video=${encodeURIComponent(v.id)}`}>
            Review {added} now
          </a>
        ) : (
          <a className="btn primary" href="/watch">
            Back to Watch
          </a>
        )}
      </div>
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
