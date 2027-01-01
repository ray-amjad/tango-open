import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { hasKanji, playerUrl, showUrl, type Book, type BookSummary, type ExplainResponse, type Explanation, type Highlight, type HighlightMark, type HighlightsResponse, type MakeCardResult, type Sentence, type ShadowingRecording } from "@/lib/listen";
import { toHiragana, withRuby, type RubySpan } from "@/lib/ruby";
import { api } from "../api";
import { AiError, NextIco, PrevIco } from "./WatchLines";
import { BackIcon, DownloadIcon, MicIcon, PauseIcon, PlayIcon, StopIcon } from "../components/Icons";
import { Empty } from "../components/Empty";
import { PlayMotion } from "../components/PlayMotion";
import { SearchField } from "../components/SearchField";
import { SheetHead } from "../components/SheetHead";
import { Skeleton } from "../components/Skeleton";
import { WordHead } from "../components/WordHead";
import { ask } from "../components/Ask";
import { KeptMark } from "../components/Kept";
import { Nav } from "../components/Nav";
import { apiKept, download, isDownloaded, remove, retry, useDownloads, type Download } from "../listen/downloads";
import * as P from "../listen/player";
import { withMyPlaces } from "../listen/positions";
import { megabytes, when } from "../format";
import { glideLine } from "../motion";
import { useEnglish, useReader } from "../listen/reader";
import { navigate, usePath } from "../router";
import type { Settings } from "../types";
import { PodcastShelf } from "./ListenPodcasts";

const LoopIco = () => <svg className="lico" viewBox="0 0 24 24" aria-hidden><path d="M17 3l3 3-3 3M4 11V9a3 3 0 0 1 3-3h13M7 21l-3-3 3-3M20 13v2a3 3 0 0 1-3 3H4" /></svg>;
const ReplayIco = () => <svg className="lico" viewBox="0 0 24 24" aria-hidden><path d="M4 5v5h5M4.6 10a8 8 0 1 1 1 7" /></svg>;
const TakesIco = () => <svg className="lico" viewBox="0 0 24 24" aria-hidden><path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" /></svg>;

// 聴く (Listen): the Library, the player (the prototype's "Reloop" layout, dark), Highlights, and the
// mini-player that stays at the bottom of every other page while a book is loaded. The audio itself is the app-wide
// store in listen/player.ts, so leaving the player never stops it.

export const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60));
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${mm.padStart(2, "0")}:${ss}` : `${mm}:${ss}`;
};
export const hours = (ms: number) => (ms >= 3_600_000 ? `${(ms / 3_600_000).toFixed(1)} h` : `${Math.max(1, Math.round(ms / 60_000))} min`);

// ---------- covers ----------
export function Cover({ book, small }: { book: { id: number; title: string; coverUrl: string | null; kind?: "book" | "podcast" }; small?: boolean }) {
  const cls = `${small ? " sm" : ""}${book.kind === "podcast" ? " sq" : ""}`;
  if (book.coverUrl) return <img className={`ls-cover${cls}`} src={book.coverUrl} alt="" loading="lazy" />;
  return (
    <div className={`ls-cover gen c${(book.id % 6) + 1}${cls}`} aria-hidden="true">
      <span>{book.title}</span>
    </div>
  );
}

// ---------- Library ----------
const SHELF_KEY = "tango.listen.shelf";
/** Books or Podcasts: the shelf they looked at last. */
function useShelf(): ["books" | "podcasts", (s: "books" | "podcasts") => void] {
  const [shelf, setShelf] = useState<"books" | "podcasts">(() => {
    try {
      return localStorage.getItem(SHELF_KEY) === "podcasts" ? "podcasts" : "books";
    } catch {
      return "books";
    }
  });
  return [
    shelf,
    (s) => {
      setShelf(s);
      try {
        localStorage.setItem(SHELF_KEY, s);
      } catch {
        /* private mode */
      }
    },
  ];
}

const SHELF_LABEL: Record<string, string> = { listening: "Listening", unlistened: "Not started", listened: "Finished", library: "Library" };

export function ListenLibrary({ settings }: { settings: Settings }) {
  const [books, setBooks] = useState<BookSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const st = P.useListen();
  const downloads = useDownloads();
  // What is on the phone, by book. `kept`: with at least one whole chapter, so it plays without signal.
  const here = new Map<number, Download[]>();
  for (const d of downloads.values()) here.set(d.bookId, [...(here.get(d.bookId) ?? []), d]);
  const kept = new Set([...here].filter(([, l]) => l.some((d) => d.done)).map(([id]) => id));
  // Downloaded, but no longer in the library: still shown, so it can be removed.
  const left = books ? [...here].filter(([id]) => !books.some((b) => b.id === id)) : [];
  const online = useOnline();
  const [shelf, setShelf] = useShelf();
  useEffect(() => {
    void apiKept<{ books: BookSummary[] }>("/api/listen/books")
      .then((r) => (r.ok ? setBooks(withMyPlaces(r.body.books)) : setError(r.body.error ?? "Could not load the books")))
      .catch(() => setError("Could not reach Tango"));
  }, []);
  // The two latest, books and podcasts together; what is loaded in the player comes first.
  const recent = useMemo(
    () =>
      (books ?? [])
        .filter((b) => b.listening || b.id === st.book?.id)
        .sort((a, b) => Number(b.id === st.book?.id) - Number(a.id === st.book?.id) || (b.listening?.updatedAt ?? "").localeCompare(a.listening?.updatedAt ?? ""))
        .slice(0, 2),
    [books, st.book],
  );
  const shelves = useMemo(() => {
    const m = new Map<string, BookSummary[]>();
    for (const b of books ?? []) if (b.kind !== "podcast") m.set(b.shelf, [...(m.get(b.shelf) ?? []), b]);
    return ["listening", "unlistened", "listened", "library"].filter((k) => m.has(k)).map((k) => [k, m.get(k)!] as const);
  }, [books]);

  const resume = (b: BookSummary) => {
    void P.openBook(b.id, { autoplay: true });
    navigate(playerUrl(b.id));
  };

  return (
    <>
      <Nav on="listen" testDb={settings.testDb} />
      <main className="page ls-lib">
        <h1 className="vh">Library</h1>
        {error && <p className="error">{error}</p>}
        {!online && books && <p className="hint">{kept.size ? "No signal. The ones with a green mark play without it." : "No signal, and no book is downloaded."}</p>}
        {recent.length > 0 && <div className="ls-label">Continue listening</div>}
        {recent.map((b) => (
          <Continue key={b.id} b={b} loaded={st.book?.id === b.id} playing={st.playing} onResume={() => (st.book?.id === b.id ? P.toggle() : resume(b))} />
        ))}
        <div className="seg even ls-shelves" role="tablist" aria-label="Shelf">
          <button role="tab" aria-selected={shelf === "books"} className={shelf === "books" ? "on" : ""} onClick={() => setShelf("books")}>
            Books
          </button>
          <button role="tab" aria-selected={shelf === "podcasts"} className={shelf === "podcasts" ? "on" : ""} onClick={() => setShelf("podcasts")}>
            Podcasts
          </button>
        </div>
        {shelf === "podcasts" && <PodcastShelf here={here} kept={kept} online={online} />}
        {!books && !error && shelf === "books" && <Skeleton variant="cover-grid" />}
        {shelf === "books" && books && !shelves.length && <Empty icon="headphones" title="No audiobooks yet">Ask your agent to add one (docs/MCP.md, "Adding books").</Empty>}
        {shelf === "books" && shelves.map(([k, list]) => (
          <section key={k}>
            <div className="ls-label">{SHELF_LABEL[k]}</div>
            <div className="ls-shelf">
              {list.map((b) => (
                <div key={b.id} className="ls-tile">
                  <a className={`ls-book${!online && !kept.has(b.id) ? " away" : ""}`} href={playerUrl(b.id)}>
                    <Cover book={b} />
                    <b>{b.title}</b>
                    <span className="muted sm">
                      {b.author ? `${b.author} · ` : ""}
                      {b.trackCount} ch · {hours(b.totalDurationMs)}
                    </span>
                    {b.listening && (
                      <div className="ls-bar thin">
                        <i style={{ width: `${Math.round(b.listening.fraction * 100)}%` }} />
                      </div>
                    )}
                  </a>
                  <KeptMark title={b.title} unit="chapter" total={b.trackCount} list={here.get(b.id) ?? []} />
                </div>
              ))}
            </div>
          </section>
        ))}
        {left.length > 0 && (
          <section>
            <div className="ls-label">On this phone, no longer in the library</div>
            <div className="ls-shelf">
              {left.map(([id, list]) => (
                <div key={id} className="ls-tile">
                  <a className="ls-book" href={playerUrl(id)}>
                    <Cover book={{ id, title: list[0].bookTitle, coverUrl: list[0].coverUrl }} />
                    <b>{list[0].bookTitle}</b>
                  </a>
                  <KeptMark title={list[0].bookTitle} unit="chapter" list={list} />
                </div>
              ))}
            </div>
          </section>
        )}
      </main>
    </>
  );
}

function Continue({ b, loaded, playing, onResume }: { b: BookSummary; loaded: boolean; playing: boolean; onResume: () => void }) {
  const l = b.listening;
  const percent = Math.round((l?.fraction ?? 0) * 100);
  const podcast = b.kind === "podcast";
  return (
    <div className="ls-cont" onClick={() => navigate(playerUrl(b.id))}>
      <Cover book={b} />
      <div className="meta">
        <h3>{podcast && l ? l.trackTitle : b.title}</h3>
        <div className="muted">{l ? `${podcast ? b.title : l.trackTitle} · ${clock(l.positionMs)}` : b.author}</div>
        <div className="ls-bar">
          <i style={{ width: `${percent}%` }} />
        </div>
        <div className="muted sm">
          {percent}% · {hours(podcast && l ? l.trackDurationMs : b.totalDurationMs)}
        </div>
      </div>
      <button
        className="btn primary ls-resume"
        onClick={(e) => {
          e.stopPropagation();
          onResume();
        }}
      >
        {loaded && playing ? <PauseIcon /> : <PlayIcon />}
        {loaded && playing ? "Pause" : "Resume"}
      </button>
    </div>
  );
}

// ---------- the player ----------
/** Text with its furigana above it (`from`: where the text starts in the sentence). */
function Ruby({ text, from, spans }: { text: string; from: number; spans: RubySpan[] | undefined }) {
  if (!spans?.length) return <>{text}</>;
  return (
    <>
      {withRuby(text, from, spans).map((p, i) =>
        p.rt ? (
          <span key={i} className="rb">
            {p.text}
            <span className="rt" aria-hidden="true">
              {p.rt}
            </span>
          </span>
        ) : (
          p.text
        ),
      )}
    </>
  );
}

/** A sentence as text runs, each word run tagged with its index in sentence.words (text between words stays plain), and
 *  where it starts. */
function runs(s: Sentence): { text: string; w: number | null; at: number }[] {
  const out: { text: string; w: number | null; at: number }[] = [];
  let pos = 0;
  s.words.forEach((w, i) => {
    const at = w.text ? s.text.indexOf(w.text, pos) : -1;
    if (at < 0) return;
    if (at > pos) out.push({ text: s.text.slice(pos, at), w: null, at: pos });
    out.push({ text: w.text, w: i, at });
    pos = at + w.text.length;
  });
  if (pos < s.text.length) out.push({ text: s.text.slice(pos), w: null, at: pos });
  return out;
}

const markOf = (marks: HighlightMark[], s: Sentence, wi: number) => {
  const w = s.words[wi];
  return marks.find((m) => (m.wordId !== null ? m.wordId === w.id : m.startMs === w.startMs && m.word === w.text)) ?? null;
};

type SheetWord = { si: number; wi: number };

// The player page's DOM state (one player page at a time): playback painting and taps run on the DOM, outside renders.
const view = { root: null as HTMLElement | null, marker: null as HTMLElement | null, follow: true, painted: { s: -1, w: -1 }, lastTap: { s: -1, at: 0 }, wordTimer: 0 };

/** Playback painting: the current sentence row gets .now (a tinted box), the current word .cur (a small box). Run from
 *  the time loop, so no re-render per frame; type size and colour never change with playback. */
function paint(force = false) {
  const root = view.root;
  if (!root) return;
  const { sentence, word } = P.positionAt(P.currentMs());
  const p = view.painted;
  if (!force && p.s === sentence && p.w === word) return;
  // The row marked on the page, not p.s: a chapter that just loaded has forgotten p.s, and the first step would jump.
  const previous = root.querySelector<HTMLElement>(".ls-row.now");
  root.querySelectorAll(".ls-row.now, .ls-w.cur").forEach((e) => e.classList.remove("now", "cur"));
  const row = sentence >= 0 ? root.querySelector<HTMLElement>(`.ls-row[data-s="${sentence}"]`) : null;
  row?.classList.add("now");
  if (row !== previous) glideLine(root, previous, row, view.marker);
  if (word >= 0) row?.querySelector(`.ls-w[data-w="${word}"]`)?.classList.add("cur");
  if (row && sentence !== p.s && view.follow) row.scrollIntoView({ block: "center", behavior: p.s < 0 ? "auto" : "smooth" });
  view.painted = { s: sentence, w: word };
}

/** Taps: a tap seeks to the sentence (a tap on a word opens its meaning instead, a moment later); two taps on the same
 *  sentence within 350 ms show or hide its English. */
function onTap(e: MouseEvent, h: { toggleEn: (si: number) => void; openWord: (at: SheetWord) => void; follow: () => void }) {
  const el = e.target as HTMLElement;
  const row = el.closest<HTMLElement>(".ls-row");
  if (!row) return;
  const si = Number(row.dataset.s);
  const now = Date.now();
  if (view.lastTap.s === si && now - view.lastTap.at < 350) {
    clearTimeout(view.wordTimer);
    view.lastTap = { s: -1, at: 0 };
    return h.toggleEn(si);
  }
  view.lastTap = { s: si, at: now };
  const w = el.closest<HTMLElement>(".ls-w");
  clearTimeout(view.wordTimer);
  if (w) {
    const wi = Number(w.dataset.w);
    view.wordTimer = window.setTimeout(() => {
      P.pause();
      h.openWord({ si, wi });
    }, 300);
    return;
  }
  h.follow();
  P.seekSentence(si, true);
}

export function ListenPlayer({ id, settings }: { id: number; settings: Settings }) {
  const st = P.useListen();
  const t = st.transcript;
  const [hide, setHide] = useState(false);
  const [reader, setReader] = useReader();
  const enAll = reader.english;
  const english = useEnglish(t, enAll, () => view.root);
  const [en, setEn] = useState<Set<number>>(new Set());
  const [follow, setFollowState] = useState(true);
  const [sheet, setSheet] = useState<SheetWord | null>(null);
  const [chapters, setChapters] = useState(false);
  const [takes, setTakes] = useState(false);
  const setFollow = (v: boolean) => {
    view.follow = v;
    setFollowState(v);
  };

  useEffect(() => {
    const q = new URLSearchParams(location.search);
    const track = Number(q.get("track")) || undefined;
    const at = q.get("t");
    // Back to a book that stayed loaded: its marks may have changed meanwhile (a card made or deleted elsewhere).
    if (P.getState().book?.id === id && !track && !at) void P.refreshTranscript();
    void P.openBook(id, { trackId: track, atMs: at !== null && at !== "" && Number.isFinite(Number(at)) ? Number(at) : undefined });
    if (track || at) history.replaceState(null, "", playerUrl(id));
  }, [id]);

  useEffect(() => {
    view.follow = true;
    view.painted = { s: -1, w: -1 };
    return P.onTime(() => paint());
  }, []);
  useLayoutEffect(() => paint(true));
  useEffect(() => {
    view.painted = { s: -1, w: -1 };
  }, [t?.trackId]);

  // Following: a manual scroll stops it (and offers "Back to playback").
  useEffect(() => {
    const stop = () => {
      view.follow = false;
      setFollowState(false);
    };
    addEventListener("wheel", stop, { passive: true });
    addEventListener("touchmove", stop, { passive: true });
    return () => {
      removeEventListener("wheel", stop);
      removeEventListener("touchmove", stop);
    };
  }, []);
  const backToPlayback = () => {
    setFollow(true);
    view.root?.querySelector(".ls-row.now")?.scrollIntoView({ block: "center", behavior: "smooth" });
  };

  // Keys: Space plays/pauses, Escape closes a sheet.
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest?.("input, textarea, select")) return;
      if (e.code === "Space") {
        e.preventDefault();
        P.toggle();
      } else if (e.key === "Escape") {
        setSheet(null);
        setChapters(false);
        setTakes(false);
      }
    };
    addEventListener("keydown", k);
    return () => removeEventListener("keydown", k);
  }, []);

  // Every row changes height with these: keep the playing sentence where it was.
  useLayoutEffect(() => {
    if (view.follow) view.root?.querySelector(".ls-row.now")?.scrollIntoView({ block: "center" });
  }, [reader.english, reader.furigana]);

  const tapHandlers = {
    toggleEn: (si: number) => {
      if (!en.has(si) && t?.sentences[si]) english.peek(t.sentences[si].index);
      setEn((cur) => {
        const n = new Set(cur);
        if (n.has(si)) n.delete(si);
        else n.add(si);
        return n;
      });
    },
    openWord: setSheet,
    follow: () => setFollow(true),
  };

  const marks = t?.highlights ?? [];
  const known = new Set(t?.known ?? []);
  const book = st.book?.id === id ? st.book : null;
  const trackNo = book && st.track ? book.tracks.findIndex((x) => x.id === st.track!.id) + 1 : 0;

  return (
    <>
      <Nav on="listen" testDb={settings.testDb} className="wdesk-nav" phoneTabs={false} />
      <div className="topbar ls-player-topbar">
        <a className="back" href="/listen" aria-label={book ? `Back to Library. ${book.title}` : "Back to Library"}>
          <BackIcon />
          <span className="t">{book ? [book.title, st.track?.title].filter(Boolean).join(" · ") : "Listen"}</span>
        </a>
      </div>
      <main className="page ls-player">
        {st.error && <p className="error">{st.error}</p>}
        {(!book || !t) && !st.error && <Skeleton variant="rows" />}
        {book && t && !t.sentences.length && !st.error && <Empty icon="headphones" title="No transcript yet">This {book.kind === "podcast" ? "episode" : "chapter"} has no transcript yet. Try another {book.kind === "podcast" ? "episode" : "chapter"}.</Empty>}
        {book && t && (
          <div ref={(el) => void (view.root = el)} className={`ls-tx${hide ? " blurred" : ""}${reader.furigana ? " furi" : ""}`} onClick={(e) => onTap(e, tapHandlers)}>
            <i ref={(el) => void (view.marker = el)} className="ls-line-motion" aria-hidden="true" />
            {t.sentences.map((s, si) => {
              const showEn = enAll || en.has(si);
              const line = t.translations[s.index];
              // Kept on the phone by an older Tango: no furigana field.
              const spans = reader.furigana ? t.furigana?.[s.index] : undefined;
              return (
                <div key={s.id} className="ls-row" data-s={si}>
                  <p className="ls-jp">
                    {runs(s).map((r, k) => {
                      if (r.w === null) return <span key={k}><Ruby text={r.text} from={r.at} spans={spans} /></span>;
                      const m = markOf(marks, s, r.w);
                      const cls = m ? (m.noteId ? " carded" : " saved") : hasKanji(r.text) && !known.has(r.text) ? " unk" : "";
                      return (
                        <span key={k} className={`ls-w${cls}`} data-w={r.w}>
                          <Ruby text={r.text} from={r.at} spans={spans} />
                        </span>
                      );
                    })}
                  </p>
                  {showEn && (line ? <div className="ls-en">{line}</div> : <div className="ls-en none">{english.status(s.index) === "failed" ? "No English. Tap twice to try again" : "…"}</div>)}
                </div>
              );
            })}
          </div>
        )}
        <div className="ls-spacer" />
      </main>
      {hide && (
        <button className="ls-showall" onClick={() => setHide(false)}>
          Show all
        </button>
      )}
      {!follow && st.playing && (
        <button className="ls-follow" onClick={backToPlayback}>
          Back to playback
        </button>
      )}
      {book && (
        <div className="ls-pbar">
          <div>
            <div className="ls-pbar-top">
              <button className="ls-ctl sm" onClick={P.cycleRate} aria-label="Playback speed">
                {st.rate}×
              </button>
              <button className="ls-ctl sm" onClick={() => setChapters(true)} aria-label={`${book.kind === "podcast" ? "Episodes" : "Chapters"} and downloads`}>
                {book.kind === "podcast" ? "Ep" : "Ch"} {trackNo}/{book.tracks.length}
                {st.track && isDownloaded(st.track.id) && <span className="ls-kept">✓</span>}
              </button>
              <span className="grow" />
              <button className={`ls-ctl sm${hide ? " sel" : ""}`} aria-pressed={hide} onClick={() => setHide((h) => !h)}>
                {hide ? "Show" : "Hide"}
              </button>
              <button className={`ls-ctl sm${reader.furigana ? " sel" : ""}`} aria-pressed={reader.furigana} aria-label="Furigana" onClick={() => setReader({ furigana: !reader.furigana })}>
                ふ
              </button>
              <button
                className={`ls-ctl sm${enAll ? " sel" : ""}`}
                aria-pressed={enAll}
                aria-label="English under each line"
                onClick={() => {
                  setReader({ english: !enAll });
                  setEn(new Set());
                }}
              >
                EN
              </button>
              <button
                className={`ls-ctl sm${st.rec !== "idle" ? " rec" : ""}`}
                aria-label={st.rec === "idle" ? "Shadow this sentence" : "Stop"}
                onClick={() => (st.rec === "idle" ? void P.startShadow() : P.stopShadow())}
              >
                {st.rec === "idle" ? (
                  <MicIcon />
                ) : (
                  <>
                    <StopIcon />
                    {st.rec === "countdown" ? st.countdown : st.rec === "recording" ? "Stop" : "…"}
                  </>
                )}
              </button>
              <button className="ls-ctl sm" aria-label="Takes of this sentence" onClick={() => setTakes(true)}>
                <TakesIco />
              </button>
            </div>
            <Scrubber />
            <div className="ls-pbar-main">
              <button className="ls-ctl" aria-label="Previous sentence" onClick={() => P.stepSentence(-1)}>
                <PrevIco />
              </button>
              <button className={`ls-ctl${st.loop !== null ? " sel" : ""}`} aria-pressed={st.loop !== null} aria-label="Loop this sentence" onClick={P.toggleLoop}>
                <LoopIco />
              </button>
              <button className="ls-pp" aria-label={st.playing ? "Pause" : "Play"} onClick={P.toggle}>
                <PlayMotion playing={st.playing} />
              </button>
              <button className="ls-ctl" aria-label="Replay this sentence" onClick={P.replaySentence}>
                <ReplayIco />
              </button>
              <button className="ls-ctl" aria-label="Next sentence" onClick={() => P.stepSentence(1)}>
                <NextIco />
              </button>
            </div>
          </div>
        </div>
      )}
      {st.toast && <div className="ls-toast">{st.toast}</div>}
      {sheet && t?.sentences[sheet.si] && <WordSheet key={`${sheet.si}:${sheet.wi}`} at={sheet} onClose={() => setSheet(null)} />}
      {chapters && book && <ChaptersSheet book={book} onClose={() => setChapters(false)} />}
      {takes && <TakesSheet onClose={() => setTakes(false)} />}
    </>
  );
}

export function useOnline() {
  const [on, set] = useState(navigator.onLine);
  useEffect(() => {
    const f = () => set(navigator.onLine);
    addEventListener("online", f);
    addEventListener("offline", f);
    return () => {
      removeEventListener("online", f);
      removeEventListener("offline", f);
    };
  }, []);
  return on;
}

/** Download, progress (tap to stop), ✓ (tap to remove) or what went wrong (tap to try again), for one chapter. */
function DownloadButton({ d, title, onStart }: { d: Download | undefined; title: string; onStart: () => void }) {
  if (!d)
    return (
      <button className="ls-dl" aria-label={`Download ${title}`} onClick={onStart}>
        <DownloadIcon />
      </button>
    );
  if (d.problem)
    return (
      <button className="ls-dl bad" aria-label={`${d.problem}. Try ${title} again`} onClick={() => void retry(d.trackId)}>
        Retry
      </button>
    );
  if (d.done)
    return (
      <button className="ls-dl here" aria-label={`${title} is downloaded. Remove it`} onClick={async () => { if (await ask({ title: `Remove ${title} from this phone?`, yes: "Remove", danger: true })) void remove([d.trackId]); }}>
        ✓
      </button>
    );
  return (
    <button className="ls-dl" aria-label={`Stop downloading ${title}`} onClick={() => void remove([d.trackId])}>
      {Math.floor((d.got / Math.max(1, d.size)) * 100)}%
    </button>
  );
}

function ChaptersSheet({ book, onClose }: { book: Book; onClose: () => void }) {
  const podcast = book.kind === "podcast";
  // Episodes play on from older to newer, but are looked for from the newest.
  const tracks = podcast ? [...book.tracks].reverse() : book.tracks;
  const st = P.useListen();
  const downloads = useDownloads();
  const missing = book.tracks.filter((t) => !downloads.has(t.id));
  const busy = book.tracks.filter((t) => downloads.has(t.id) && !downloads.get(t.id)!.done && !downloads.get(t.id)!.problem);
  const problem = book.tracks.map((t) => downloads.get(t.id)?.problem).find(Boolean);
  const size = missing.reduce((n, t) => n + t.sizeBytes, 0);
  return (
    <div className="sheet-layer" onClick={onClose}>
      <div className="sheet" onClick={(e) => e.stopPropagation()}>
        <div className="grab" />
        <SheetHead title={podcast ? "Episodes" : "Chapters"} onClose={onClose} />
        <p className="muted sm ls-sheet-subtitle">{book.title}</p>
        {podcast && (
          <a className="btn sm" href={showUrl(book.id)} onClick={onClose}>
            All episodes
          </a>
        )}
        <div className="ls-dl-all">
          {missing.length > 0 ? (
            <button className="btn sm" onClick={() => void download(book, missing.map((t) => t.id))}>
              <DownloadIcon />
              {missing.length === book.tracks.length ? podcast ? "Download all" : "Download book" : `Download the other ${missing.length}`}
              {size > 0 && ` · ${megabytes(size)}`}
            </button>
          ) : (
            <span className="muted sm">{busy.length ? `Downloading ${busy.length} ${podcast ? "episode" : "chapter"}${busy.length === 1 ? "" : "s"}…` : problem ? "" : "✓ On this phone. Plays without signal."}</span>
          )}
          {problem && <span className="error">{problem}</span>}
        </div>
        <div className="ls-chapters">
          {tracks.map((tr) => (
            <div key={tr.id} className="ls-chapter-row">
              <button
                className={`ls-chapter${tr.id === st.track?.id ? " on" : ""}`}
                onClick={() => {
                  onClose();
                  void P.chooseTrack(tr.id);
                }}
              >
                <span>{tr.title}</span>
                <span className="muted">{clock(tr.durationMs)}</span>
              </button>
              <DownloadButton d={downloads.get(tr.id)} title={tr.title} onStart={() => void download(book, [tr.id])} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function Scrubber() {
  const st = P.useListen();
  const range = useRef<HTMLInputElement>(null);
  const now = useRef<HTMLSpanElement>(null);
  const dur = st.track?.durationMs ?? 0;
  useEffect(
    () =>
      P.onTime((ms) => {
        if (range.current && document.activeElement !== range.current) range.current.value = String(Math.round(ms));
        if (now.current) now.current.textContent = clock(ms);
      }),
    [],
  );
  return (
    <div className="ls-scrub">
      <span ref={now}>0:00</span>
      <input ref={range} type="range" min={0} max={Math.max(1, dur)} step={100} aria-label="Position" onInput={(e) => P.seek(Number((e.target as HTMLInputElement).value))} />
      <span>{clock(dur)}</span>
    </div>
  );
}

// ---------- the word sheet ----------
function WordSheet({ at, onClose }: { at: SheetWord; onClose: () => void }) {
  const st = P.useListen();
  const t = st.transcript!;
  const s = t.sentences[at.si];
  const w = s.words[at.wi];
  const mark = markOf(t.highlights, s, at.wi);
  const [ex, setEx] = useState<Explanation | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [tries, setTries] = useState(0);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setErr(null);
    void api<ExplainResponse>("/api/listen/explain", {
      json: { word: w.text, previous: t.sentences[at.si - 1]?.text ?? "", sentence: s.text, next: t.sentences[at.si + 1]?.text ?? "" },
    })
      .then((r) => (r.ok ? setEx(r.body.explanation) : setErr(r.body.error ?? "Could not explain this word")))
      .catch(() => setErr("Could not reach Tango"));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per try: the sheet is keyed on the word
  }, [tries]);

  const save = async (): Promise<HighlightMark | null> => {
    if (mark) return mark;
    if (!ex || !st.track) return null;
    const r = await api<{ highlight: Highlight }>("/api/listen/highlights", {
      json: {
        trackId: st.track.id,
        wordId: w.id,
        sentenceId: s.id,
        word: w.text,
        sentence: s.text,
        wordStartMs: w.startMs,
        wordEndMs: w.endMs,
        sentenceStartMs: s.startMs,
        sentenceEndMs: s.endMs,
        explanation: ex,
      },
    });
    if (!r.ok) {
      P.toast(r.body.error ?? "Could not save the highlight");
      return null;
    }
    const h = r.body.highlight;
    const m: HighlightMark = { id: h.id, wordId: h.wordId, startMs: h.wordStartMs, word: h.word, noteId: h.noteId };
    P.setMarks((ms) => [...ms.filter((x) => x.id !== m.id), m]);
    return m;
  };

  const toggleHighlight = async () => {
    setBusy(true);
    try {
      if (mark) {
        const r = await api(`/api/listen/highlights/${mark.id}`, { method: "DELETE" });
        if (r.ok) P.setMarks((ms) => ms.filter((x) => x.id !== mark.id));
        else P.toast(r.body.error ?? "Could not remove it");
      } else if (await save()) P.toast(`☆ ${w.text} highlighted`);
    } finally {
      setBusy(false);
    }
  };

  const makeCard = async () => {
    setBusy(true);
    try {
      const m = await save();
      if (!m) return;
      const r = await api<MakeCardResult>(`/api/listen/highlights/${m.id}/card`, { method: "POST" });
      if (!r.ok) return P.toast(r.body.error ?? "Could not make the card");
      P.setMarks((ms) => ms.map((x) => (x.id === m.id ? { ...x, noteId: r.body.noteId } : x)));
      P.addKnown(w.text);
      P.toast(r.body.status === "created" ? `＋ ${r.body.wordForm} → Books · 聴く` : r.body.status === "linked" ? `✓ ${r.body.wordForm} is already a card: linked` : "✓ Already a Tango card");
    } finally {
      setBusy(false);
    }
  };

  const carded = Boolean(mark?.noteId) || t.known.includes(w.text);
  const at0 = ex ? s.text.indexOf(w.text) : -1;
  const wordAt = runs(s).find((r) => r.w === at.wi)?.at ?? s.text.indexOf(w.text);
  // Until the meaning is here, the reading comes from the line's furigana; without it (an old download) it stays empty.
  const furigana = wordAt >= 0 ? toHiragana(withRuby(w.text, wordAt, t.furigana?.[s.index] ?? []).map((p) => p.rt ?? p.text).join("")) : "";
  const reading = ex?.reading ?? (hasKanji(furigana) ? "" : furigana);
  return (
    <div className="sheet-layer" onClick={onClose}>
      <div className="sheet ls-sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label={`Meaning of ${w.text}`}>
        <div className="grab" />
        <WordHead reading={reading} word={ex?.dictionaryForm || w.text} onClose={onClose} />
        {!ex && !err && <Skeleton variant="rows" count={1} />}
        {err && <AiError text={err} again={() => setTries((n) => n + 1)} />}
        {ex && (
          <>
            <p className="ls-def">{ex.definitionEn}</p>
            <p className="ls-exja">{ex.explanationJa}</p>
            {ex.contextEn && <p className="muted ls-ctx">{ex.contextEn}</p>}
          </>
        )}
        <p className="ls-quote">
          {at0 >= 0 ? (
            <>
              {s.text.slice(0, at0)}
              <b>{w.text}</b>
              {s.text.slice(at0 + w.text.length)}
            </>
          ) : (
            s.text
          )}
        </p>
        <div className={`ls-qline${carded ? " known" : ""}`}>{carded ? "✓ Already a Tango card" : "● Not in your Tango cards"}</div>
        <div className="sheet-foot">
          <button className={`btn${mark ? " sel" : ""}`} aria-pressed={Boolean(mark)} disabled={busy || (!mark && !ex)} onClick={toggleHighlight}>
            {mark ? "★ Highlighted" : "☆ Highlight"}
          </button>
          <button className="btn primary" disabled={busy || !ex || Boolean(mark?.noteId)} onClick={makeCard}>
            {mark?.noteId ? "✓ Card made" : "＋ Make card"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ---------- takes of the current sentence (the earlier audiobook app's history + 聴き比べ) ----------
function TakesSheet({ onClose }: { onClose: () => void }) {
  const st = P.useListen();
  const s = st.transcript?.sentences[Math.max(0, P.positionAt(P.currentMs()).sentence)];
  const [list, setList] = useState<ShadowingRecording[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => {
    if (!s || !st.track) return setList([]);
    setError(null);
    void api<{ recordings: ShadowingRecording[] }>(`/api/listen/shadowing?trackId=${st.track.id}&startMs=${s.startMs}&endMs=${s.endMs}`)
      .then((r) => r.ok ? setList(r.body.recordings) : setError(r.body.error ?? "Could not load takes"))
      .catch(() => setError("Could not load takes"));
  };
  const idle = st.rec === "idle";
  // eslint-disable-next-line react-hooks/exhaustive-deps -- on open, and again when a take finishes saving
  useEffect(load, [idle]);
  return (
    <div className="sheet-layer" onClick={onClose}>
      <div className="sheet" onClick={(e) => e.stopPropagation()}>
        <div className="grab" />
        <SheetHead title="Takes of this sentence" onClose={onClose} />
        {s && <p className="ls-quote">{s.text}</p>}
        {error && <p className="error">{error}</p>}
        {!list && !error && <Skeleton variant="rows" count={2} />}
        {list && !list.length && !error && <Empty icon="headphones" title="No takes yet">Tap the microphone to shadow this sentence.</Empty>}
        <TakeList list={list ?? []} onChange={load} />
        <p className="actions">
          <a className="btn ghost" href="/shadow" onClick={onClose}>
            All takes
          </a>
        </p>
      </div>
    </div>
  );
}

function TakeList({ list, onChange }: { list: ShadowingRecording[]; onChange: () => void }) {
  return (
    <div className="ls-takes">
      {list.map((r) => (
        <div key={r.id} className="ls-take">
          <div className="grow">
            <div className="muted sm">
              Take {r.takeNumber} · {(r.durationMs / 1000).toFixed(1)} s · {when(Date.parse(r.createdAt.replace(" ", "T") + "Z"))}
            </div>
            <audio controls preload="none" src={r.audioUrl} />
          </div>
          <div className="ls-take-act">
            <button className="btn sm" onClick={() => void P.compareTake(r)}>
              Compare
            </button>
            <button
              className="btn sm danger"
              onClick={async () => {
                if (!await ask({ title: `Delete take ${r.takeNumber}?`, yes: "Delete", danger: true })) return;
                const res = await api(`/api/listen/shadowing/${r.id}`, { method: "DELETE" });
                if (res.ok) onChange();
              }}
            >
              Delete
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

// ---------- Highlights ----------
export function ListenHighlights({ settings }: { settings: Settings }) {
  const [data, setData] = useState<HighlightsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [bookId, setBookId] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const load = () => {
    const p = new URLSearchParams({ limit: "500" });
    if (q.trim()) p.set("q", q.trim());
    if (bookId) p.set("bookId", bookId);
    void api<HighlightsResponse>(`/api/listen/highlights?${p}`)
      .then((r) => r.ok ? (setError(null), setData(r.body)) : setError(r.body.error ?? "Could not load highlights"))
      .catch(() => setError("Could not load highlights"));
  };
  useEffect(() => {
    const id = setTimeout(load, q ? 250 : 0);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load reads q and bookId
  }, [q, bookId]);

  const pending = data?.highlights.filter((h) => !h.noteId) ?? [];
  const card = async (ids: number[]) => {
    setBusy(true);
    setMsg(null);
    const r = await api<{ results: (MakeCardResult | { highlightId: number; error: string })[]; created: number }>("/api/listen/cards", { json: { ids } }).catch(() => null);
    setBusy(false);
    if (!r?.ok) return setMsg(r?.body.error ?? "Could not make the cards");
    const failed = r.body.results.filter((x) => "error" in x).length;
    setMsg(`${r.body.created} card${r.body.created === 1 ? "" : "s"} made in Books · 聴く${failed ? `, ${failed} failed` : ""}`);
    load();
    void P.refreshTranscript();
  };

  return (
    <>
      <Nav on="lhighlights" testDb={settings.testDb} />
      <main className="page ls-hl">
        <h1 className="vh">Highlights</h1>
        <div className="ls-filters">
          <SearchField value={q} placeholder="Search highlights" onInput={setQ} />
          {data && data.books.length > 1 && (
            <select className="input" value={bookId} onChange={(e) => setBookId((e.target as HTMLSelectElement).value)}>
              <option value="">All books</option>
              {data.books.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.title} ({b.count})
                </option>
              ))}
            </select>
          )}
        </div>
        {error && <p className="error">{error}</p>}
        {data && (
          <div className="ls-hl-head">
            <span className="muted">
              {data.total} highlight{data.total === 1 ? "" : "s"}
            </span>
            {pending.length > 0 && (
              <button className="btn sm primary" disabled={busy} onClick={() => void card(pending.slice(0, 50).map((h) => h.id))}>
                ＋ Make all {Math.min(50, pending.length)} cards
              </button>
            )}
          </div>
        )}
        {msg && <p className="ok">{msg}</p>}
        {!data && !error && <Skeleton variant="rows" />}
        {data && !data.highlights.length && (q || bookId ? <Empty icon="search" title="No matches">Try another word, sentence, or book.</Empty> : <Empty icon="headphones" title="No highlights yet">Tap a word in the player, then ☆ Highlight.</Empty>)}
        <div className="ls-hls">
          {data?.highlights.map((h) => {
            const at = h.sentence.indexOf(h.word);
            return (
              <div key={h.id} className="ls-hli">
                <div className="ls-hli-top">
                  <b className="jp">{h.explanation.dictionaryForm || h.word}</b>
                  <span className="muted">{h.explanation.reading}</span>
                  <span className="grow" />
                  {h.noteId ? (
                    <a className="btn sm ls-carded" href={`/notes/${h.noteId}`}>
                      ✓ Card
                    </a>
                  ) : (
                    <button className="btn sm" disabled={busy} onClick={() => void card([h.id])}>
                      ＋ Card
                    </button>
                  )}
                </div>
                <div className="ls-def">{h.explanation.definitionEn}</div>
                <a className="ls-quote" href={playerUrl(h.bookId, h.trackId, h.sentenceStartMs)}>
                  {at >= 0 ? (
                    <>
                      {h.sentence.slice(0, at)}
                      <b>{h.word}</b>
                      {h.sentence.slice(at + h.word.length)}
                    </>
                  ) : (
                    h.sentence
                  )}
                </a>
                <div className="ls-hli-foot muted sm">
                  <span>
                    {h.bookTitle} · {h.trackTitle}
                  </span>
                  <button
                    className="btn ghost sm"
                    onClick={async () => {
                      if (!await ask({ title: `Remove the highlight on ${h.word}?`, yes: "Remove", danger: true })) return;
                      if ((await api(`/api/listen/highlights/${h.id}`, { method: "DELETE" })).ok) {
                        load();
                        void P.refreshTranscript();
                      }
                    }}
                  >
                    Remove
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </main>
    </>
  );
}

// ---------- the mini-player ----------
// Full-screen pages with their own player or bottom bar: the review, a shadow session, a Watch video, the book itself.
// All but the book's own page also stop the book: it would play on under their sound, with no button to stop it.
const OWN_SOUND = [/^\/review\//, /^\/shadow\/go/, /^\/watch\/(?!history$|saved$|domains$)[^/]+/, /^\/login/];
const NO_MINI = [/^\/listen\/book\//, ...OWN_SOUND];

export function MiniPlayer() {
  const st = P.useListen();
  const path = usePath();
  const line = useRef<HTMLSpanElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const show = Boolean(st.guest || (st.book && st.track)) && !NO_MINI.some((r) => r.test(path)) && !(st.guest && path === "/listen/passive");
  // The Daily session counts active minutes: a walk stops there too.
  const quiet = OWN_SOUND.some((r) => r.test(path)) || Boolean(st.guest && path === "/session");
  useLayoutEffect(() => P.hold(quiet), [quiet]);
  useEffect(() => {
    document.body.classList.toggle("has-minip", show);
  }, [show]);
  useEffect(
    () =>
      P.onTime((ms) => {
        const s = P.getState();
        if (s.guest) {
          if (line.current) line.current.textContent = s.guest.line;
          if (bar.current) bar.current.style.width = "0";
          return;
        }
        const i = P.positionAt(ms).sentence;
        if (line.current) line.current.textContent = (i >= 0 ? s.transcript?.sentences[i]?.text : null) ?? s.track?.title ?? "";
        if (bar.current && s.track?.durationMs) bar.current.style.width = `${Math.min(100, (ms / s.track.durationMs) * 100)}%`;
      }),
    [],
  );
  if (!show) return null;
  return (
    <div className="ls-minip" onClick={() => navigate(st.guest ? "/listen/passive" : playerUrl(st.book!.id))} role="region" aria-label="Now playing">
      <div ref={bar} className="prog" />
      {st.book && <Cover book={st.book} small />}
      <div className="m">
        <b>{st.guest?.title ?? st.book!.title}</b>
        <span ref={line}>{st.guest?.line}</span>
      </div>
      <button
        className="ls-pp sm"
        aria-label={st.playing ? "Pause" : "Play"}
        onClick={(e) => {
          e.stopPropagation();
          P.toggle();
        }}
      >
        <PlayMotion playing={st.playing} />
      </button>
    </div>
  );
}
