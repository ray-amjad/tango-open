import { useEffect, useState } from "preact/hooks";
import { RECORDING_EXT } from "@/lib/contract";
import { highlightWord } from "@/lib/highlight";
import { playerUrl, type ShadowingRecording } from "@/lib/listen";
import { api } from "../api";
import { useClips, type Clip } from "../clips";
import { SideRow } from "../components/ChipRow";
import { BackIcon, CardsIcon, DownloadIcon, HeadphonesIcon, MicIcon, PauseIcon, PlayIcon, TrashIcon } from "../components/Icons";
import { Nav } from "../components/Nav";
import { Pitch, primaryPattern } from "../components/Pitch";
import { SwipeRow } from "../components/SwipeRow";
import { secs, speedLabel } from "../format";
import { navigate } from "../router";
import { nextTakeAfterDelete } from "../shadow";
import { isGone, removeTake, takeHref, undoRemove, useRemoved } from "../takes";
import type { RecordingDetail, RecordingStatus, Settings, ShadowTake, TakeFilter, TakesPage } from "../types";

type Detail = RecordingDetail;
type BookDetail = { recording: ShadowingRecording; takes: ShadowingRecording[] };

const FILTERS: [TakeFilter, string][] = [
  ["all", "All"],
  ["cards", "Cards"],
  ["books", "Books"],
  ["not_reviewed", "Not reviewed"],
  ["flagged", "Flagged"],
];
const NONE: Record<TakeFilter, string> = {
  all: "Record a card or book sentence to see it here.",
  cards: "Press Shadow on the back of a card to record one.",
  books: "Use the microphone in a book to record one.",
  not_reviewed: "Every take has feedback.",
  flagged: "No takes need a drill right now.",
};
const STATUS: Record<RecordingStatus, string> = { not_reviewed: "Not reviewed", feedback: "Feedback", flagged: "Flagged to drill" };
const MODE = { overlap: "headphones", repeat: "listen, then repeat" };
const cardHref = (id: string) => takeHref({ kind: "card", id });
const bookHref = (id: string) => takeHref({ kind: "book", id });
/** A book take's `createdAt` is SQLite's UTC text. */
const bookTime = (r: ShadowingRecording) => Date.parse(r.createdAt.replace(" ", "T") + "Z");

const dayKey = (ms: number) => new Date(ms).toLocaleDateString("en-CA"); // YYYY-MM-DD, local
function dayLabel(ms: number, now = Date.now()) {
  const k = dayKey(ms);
  if (k === dayKey(now)) return "Today";
  if (k === dayKey(now - 86_400_000)) return "Yesterday";
  return new Date(ms).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
}
const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** Takes grouped by local day, newest first (the list arrives newest first). */
function groupByDay<T extends { at: number }>(items: T[]): { key: string; label: string; items: T[] }[] {
  const out: { key: string; label: string; items: T[] }[] = [];
  for (const it of items) {
    const key = dayKey(it.at);
    if (out[out.length - 1]?.key !== key) out.push({ key, label: dayLabel(it.at), items: [] });
    out[out.length - 1].items.push(it);
  }
  return out;
}

let lastFilter: TakeFilter = "all";

/** Shadow: every take, of cards and of books, newest first. A card's take opens at
 *  /shadow/take/<id>, a book's at /shadow/book/<id>. */
export function Recordings({ settings, id, book = false }: { settings: Settings; id?: string; book?: boolean }) {
  const [filter, setFilter] = useState<TakeFilter>(lastFilter);
  // `show`: the filter this page answers; reading on goes only from its own last take.
  const [page, setPage] = useState<(TakesPage & { show: TakeFilter }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [bookDetail, setBookDetail] = useState<BookDetail | null>(null);
  const [desktop, setDesktop] = useState(() => typeof matchMedia !== "undefined" && matchMedia("(min-width: 820px)").matches);
  const [missing, setMissing] = useState(false);
  const [toast, setToast] = useToast();
  const removed = useRemoved();
  const clips = useClips(setToast);
  const home = settings.shadowDaily ? "/shadow/all" : "/shadow";

  useEffect(() => {
    const mq = matchMedia("(min-width: 820px)");
    const change = () => setDesktop(mq.matches);
    mq.addEventListener("change", change);
    return () => mq.removeEventListener("change", change);
  }, []);

  useEffect(() => {
    lastFilter = filter;
    let live = true;
    void api<TakesPage>(`/api/takes?show=${filter}`)
      .catch(() => null)
      .then((r) => {
        if (!live) return;
        if (r?.ok) setPage({ ...r.body, show: filter });
        setError(r?.ok ? null : (r?.body.error ?? "Could not load the takes. Check the signal and try again."));
      });
    return () => void (live = false);
  }, [filter]);
  const older = async () => {
    const last = page?.takes[page.takes.length - 1];
    if (!last || busy || page?.show !== filter) return;
    setBusy(true);
    const r = await api<TakesPage>(`/api/takes?show=${filter}&before=${last.at}:${last.id}`).catch(() => null);
    setBusy(false);
    if (!r?.ok) return setToast("Could not load older takes");
    setPage((cur) => cur?.show !== filter ? cur : { ...cur, more: r.body.more, takes: [...cur.takes, ...r.body.takes.filter((t) => !cur.takes.some((c) => c.id === t.id))] });
  };

  // On a computer the newest take is shown when none was chosen (the address stays).
  const preview = !id && desktop ? page?.takes.find((t) => !removed.isGone(t.id)) : undefined;
  const selectedId = id ?? preview?.id;
  const selectedBook = id ? book : preview?.kind === "book";
  useEffect(() => {
    setMissing(false);
    setDetail(null);
    setBookDetail(null);
    clips.stop();
    if (!selectedId) return;
    let live = true;
    const at = encodeURIComponent(selectedId);
    void (selectedBook ? api<BookDetail>(`/api/listen/shadowing/${at}`) : api<Detail>(`/api/recordings/${at}`))
      .catch(() => null)
      .then((r) => {
        if (!live) return;
        if (!r?.ok) setMissing(true);
        else if (selectedBook) setBookDetail(r.body as BookDetail);
        else setDetail(r.body as Detail);
      });
    return () => void (live = false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- clips.stop is the same player throughout
  }, [selectedId, selectedBook]);

  const { failed, clearFailed } = removed;
  useEffect(() => {
    if (!failed) return;
    const t = setTimeout(clearFailed, 5000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- clearFailed only clears
  }, [failed]);

  // A take was deleted on its own page (the server row and audio are gone). It leaves the list. The open take: on to
  // another take of the same card or sentence, the next older one (else the next newer one), else back to /shadow
  // (nextTakeAfterDelete, from its own takes, never the whole list). Another take of the open card: it leaves "Other
  // takes", the open take stays. Take numbers are the stored ones, never renumbered.
  const onDeleted = (gone: string) => {
    setPage((cur) => cur && { ...cur, takes: cur.takes.filter((x) => x.id !== gone) });
    if (gone !== id) {
      setDetail((d) => d && { ...d, takes: d.takes.filter((t) => t.id !== gone) });
      return setBookDetail((d) => d && { ...d, takes: d.takes.filter((t) => t.id !== gone) });
    }
    // They went elsewhere while it was being deleted: they stay there.
    if (location.pathname !== takeHref({ kind: book ? "book" : "card", id: gone })) return;
    const takes = detail?.takes ?? bookDetail?.takes ?? [];
    const next = nextTakeAfterDelete(takes.filter((t) => t.id === gone || !removed.isGone(t.id)), gone);
    navigate(next ? (book ? bookHref(next) : cardHref(next)) : home, true);
  };

  const shown = !selectedBook && detail?.recording.id === selectedId ? detail : null;
  const shownBook = selectedBook && bookDetail?.recording.id === selectedId ? bookDetail : null;
  const takes = page?.takes.filter((t) => !removed.isGone(t.id)) ?? null;
  const groups = groupByDay(takes ?? []);

  return (
    <>
      <Nav on="shadow" testDb={settings.testDb} />
      <main className={`page recs-page${id ? " has-sel" : ""}`}>
        {settings.shadowDaily && !id && <a className="back recs-today" href="/shadow"><BackIcon /> Today</a>}
        <h1>{settings.shadowDaily ? "All takes" : "Shadow"}</h1>
        <div className="recs">
          <aside className="recs-list">
            <SideRow className="wchips" role="tablist" aria-label="Which takes" chosen={filter}>
              {FILTERS.map(([f, label]) => (
                <button key={f} role="tab" aria-selected={filter === f} className={`wchip${filter === f ? " on" : ""}`} onClick={() => setFilter(f)}>
                  {label}
                </button>
              ))}
            </SideRow>
            {error && <p className="error">{error}</p>}
            {!page && !error && <div className="recs-skeleton" role="status" aria-label="Loading takes">{[1, 2, 3, 4].map((n) => <div key={n}><i /><span><b /><small /></span></div>)}</div>}
            {takes && !takes.length && !page?.more && <div className="recs-empty"><MicIcon /><h2>{filter === "all" ? "No takes yet" : filter === "flagged" ? "Nothing flagged" : filter === "not_reviewed" ? "All caught up" : `No ${filter} takes yet`}</h2><p>{NONE[filter]}</p></div>}
            {groups.map((g) => (
              <section key={g.key} className="rec-day">
                <h3>{g.label}</h3>
                {g.items.map((t) => (
                  <SwipeRow key={t.id} label={`Delete take ${t.take} of ${t.word || t.text}`} onDelete={() => { clips.stop(); removeTake(t); if (t.id === id) navigate(home, true); }}>
                    <TakeRow t={t} on={t.id === id} playing={clips.playing === t.id} onPlay={() => clips.play({ key: t.id, url: t.url, what: "this take" })} />
                  </SwipeRow>
                ))}
              </section>
            ))}
            {page?.more && page.show === filter && (
              <button className="btn block recs-older" disabled={busy} onClick={() => void older()}>
                {busy ? "Loading…" : "Show older takes"}
              </button>
            )}
          </aside>
          <section className="recs-detail">
            {id && (
              <a href={home} className="back recs-back">
                <BackIcon />
                All takes
              </a>
            )}
            {missing && <p className="empty">No such recording.</p>}
            {shown && <TakeDetail key={shown.recording.id} d={shown} onDeleted={onDeleted} />}
            {shownBook && <BookTake key={shownBook.recording.id} d={shownBook} onDeleted={onDeleted} />}
            {!id && preview && !shown && !shownBook && !missing && <div className="recs-skeleton detail" role="status" aria-label="Loading take"><div><span><b /><small /></span></div><div><span><b /><small /></span></div></div>}
          </section>
        </div>
        {toast && <div className="toast">{toast}</div>}
        {removed.failed ? (
          <div className="undo-bar" role="alert">
            <span>{removed.failed}</span>
          </div>
        ) : (
          removed.last && (
            <div className="undo-bar" role="status">
              <span>{removed.count > 1 ? `${removed.count} takes deleted` : `Take ${removed.last.take} deleted`}</span>
              <button className="btn sm" onClick={undoRemove}>Undo</button>
            </div>
          )
        )}
      </main>
    </>
  );
}

/** One take in the list: play it, what it says, and where it was made. The row opens it; swiping left deletes it. */
function TakeRow({ t, on, playing, onPlay }: { t: ShadowTake; on: boolean; playing: boolean; onPlay: () => void }) {
  const name = t.word || t.text;
  return (
    <div className={`take-row${on ? " on" : ""}`}>
      <button className={`take-play${playing ? " on" : ""}`} aria-label={`${playing ? "Stop" : "Play"} take ${t.take} of ${name}`} onClick={onPlay}>
        {playing ? <PauseIcon /> : <PlayIcon />}
      </button>
      <a href={takeHref(t)} className="rec-item" data-status={t.status ?? undefined} data-kind={t.kind} data-testid="rec-item">
        <span className="rec-main">
          {t.kind === "card" ? (
            <>
              <span className="w">
                {t.word || "Deleted card"}
                {t.reading && t.reading !== t.word && <span className="r">{t.reading}</span>}
              </span>
              <span className="s">{t.text}</span>
            </>
          ) : (
            <span className="s book">{t.text}</span>
          )}
          <span className="src">
            {t.from ? <HeadphonesIcon /> : <CardsIcon />}
            <span className="n">{t.from ? t.from.title : "Card"}</span>
            <span>
              · take {t.take}
              {t.speed !== null && ` · ${speedLabel(t.speed)}`}
            </span>
          </span>
        </span>
        <span className="meta">
          {time(t.at)}
          {t.status && <i className={`dot ${t.status}`} title={STATUS[t.status]} />}
        </span>
      </a>
    </div>
  );
}

/** Deletes a take at once, after its own page asked. Null when it is gone, else why not. */
async function deleteNow(url: string): Promise<string | null> {
  const res = await api(url, { method: "DELETE" }).catch(() => null);
  // 404: already gone (another tab); the page catches up all the same.
  return res?.ok || res?.status === 404 ? null : (res?.body.error ?? "Couldn't delete this take");
}

/** The take waiting on its delete confirm (the open one or one of "Other takes"); one at a time. */
function useDelete(urlOf: (id: string) => string, onDeleted: (id: string) => void, onFail: (m: string) => void) {
  const [confirm, setConfirm] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const remove = async (gone: string) => {
    setDeleting(true);
    const error = await deleteNow(urlOf(gone));
    setDeleting(false);
    setConfirm(null);
    if (error) onFail(error);
    else onDeleted(gone);
  };
  return { confirm, setConfirm, deleting, remove };
}

function useToast(): [string | null, (m: string | null) => void] {
  const [toast, setToast] = useState<string | null>(null);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3000);
    return () => clearTimeout(t);
  }, [toast]);
  return [toast, setToast];
}

/** A take of a sentence in a book or a podcast. */
function BookTake({ d, onDeleted }: { d: BookDetail; onDeleted: (id: string) => void }) {
  const { recording: r } = d;
  const [toast, setToast] = useToast();
  const { playing, play, stop } = useClips(setToast);
  const del = useDelete((id) => `/api/listen/shadowing/${encodeURIComponent(id)}`, onDeleted, setToast);
  const native: Clip = { key: "native", url: `/api/listen/audio/${r.trackId}`, what: "the sentence", from: r.sentenceStartMs, to: r.sentenceEndMs };
  const you: Clip = { key: "you", url: r.audioUrl, what: "this take" };
  const others = d.takes.filter((t) => t.id !== r.id && !isGone(t.id));
  const at = bookTime(r);
  const ask = (t: ShadowingRecording) => (
    <DeleteConfirm take={t.takeNumber} of="The book" deleting={del.deleting} onCancel={() => del.setConfirm(null)} onDelete={() => (stop(), void del.remove(t.id))} />
  );
  return (
    <div className="rec-detail" data-recording-id={r.id}>
      <div className="rec-head">
        <span className="badge">
          <HeadphonesIcon />
          {r.bookTitle}
        </span>
        <span className="muted">
          {r.trackTitle} · {dayLabel(at)} {time(at)} · take {r.takeNumber} · {secs(r.durationMs)}
        </span>
      </div>
      <div className="card rec-card">
        <div className="sentence">{r.sentenceText}</div>
      </div>
      <div className="actions rec-play">
        <button className={`btn play-btn${playing === "native" ? " on" : ""}`} onClick={() => play(native)}>
          <PlayIcon /> Native
        </button>
        <button className={`btn play-btn you${playing === "you" ? " on" : ""}`} onClick={() => play(you)}>
          <PlayIcon /> You
        </button>
        <button className="btn" onClick={() => play(native, you)} title="Native, then your take">
          A/B
        </button>
      </div>
      {r.feedbackText && <div className={`rec-feedback ${r.status ?? "feedback"}`}>
        <div className="fb-head">Feedback</div>
        <p className="fb-text">{r.feedbackText}</p>
        {!!r.feedbackTags?.length && <div className="tags">{r.feedbackTags.map((tag) => <span key={tag} className="tag">{tag}</span>)}</div>}
      </div>}
      {del.confirm === r.id ? (
        ask(r)
      ) : (
        <div className="actions rec-actions">
          <a className="btn" href={playerUrl(r.bookId, r.trackId, r.sentenceStartMs)}>
            Open in the book
          </a>
          <button className="btn icon danger rec-delete" onClick={() => del.setConfirm(r.id)} disabled={del.deleting} aria-label="Delete this take" title="Delete this take" data-testid="rec-delete">
            <TrashIcon />
          </button>
        </div>
      )}
      {others.length > 0 && (
        <div className="rec-takes">
          <h3>Other takes of this sentence</h3>
          {others.map((t) => (
            <div key={t.id}>
              <div className="rec-take-row">
                <a href={bookHref(t.id)} className="rec-item small plain">
                  <span className="rec-main">
                    <span>
                      Take {t.takeNumber} · {dayLabel(bookTime(t))} {time(bookTime(t))} · {secs(t.durationMs)}
                    </span>
                  </span>
                </a>
                <button className="btn icon sm ghost rec-take-del" onClick={() => del.setConfirm(t.id)} disabled={del.deleting} aria-label={`Delete take ${t.takeNumber}`} title={`Delete take ${t.takeNumber}`}>
                  <TrashIcon />
                </button>
              </div>
              {del.confirm === t.id && ask(t)}
            </div>
          ))}
        </div>
      )}
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}

function TakeDetail({ d, onDeleted }: { d: Detail; onDeleted: (id: string) => void }) {
  const { recording: r, note: n, takes } = d;
  const [toast, setToast] = useToast();
  const { playing, play: playClips, stop } = useClips(setToast);
  const { confirm, setConfirm, deleting, remove: drop } = useDelete((id) => `/api/recordings/${encodeURIComponent(id)}`, onDeleted, setToast);
  const play = (...what: ("native" | "you")[]) =>
    playClips(
      ...what.flatMap((key): Clip[] =>
        // The native audio at the speed the take was shadowed at.
        key === "you" ? [{ key, url: r.url, what: "this take" }] : n?.sentenceAudioUrl ? [{ key, url: n.sentenceAudioUrl, what: "the sentence", rate: r.speed }] : [],
      ),
    );
  const remove = (gone: string) => {
    if (gone === r.id) stop();
    return drop(gone);
  };

  const others = takes.filter((t) => t.id !== r.id && !isGone(t.id));
  const word = n?.wordForm ?? "take";
  return (
    <div className="rec-detail" data-recording-id={r.id}>
      <div className="rec-head">
        <span className={`badge ${r.status}`}>
          <i className={`dot ${r.status}`} />
          {STATUS[r.status]}
        </span>
        <span className="muted">
          {dayLabel(r.createdAt)} {time(r.createdAt)} · take {r.take} · {speedLabel(r.speed)} · {MODE[r.mode]} · {secs(r.durationMs)}
        </span>
      </div>
      {n ? (
        <div className="card rec-card">
          <div className="word" data-pattern={primaryPattern(n.pitch)}>
            {n.reading && n.reading !== n.wordForm && <span className="reading">{n.reading}</span>}
            {n.wordForm}
          </div>
          <div className="sentence">
            <span dangerouslySetInnerHTML={{ __html: highlightWord(n.sentenceHtml, n.wordForm) }} />
          </div>
          {n.pitch ? <Pitch pitch={n.pitch} /> : n.pitchHtml ? <div className="pitch-html" dangerouslySetInnerHTML={{ __html: n.pitchHtml }} /> : null}
        </div>
      ) : (
        <p className="empty">This take's note was deleted.</p>
      )}

      <div className="actions rec-play">
        <button className={`btn play-btn${playing === "native" ? " on" : ""}`} onClick={() => play("native")} disabled={!n?.sentenceAudioUrl}>
          <PlayIcon /> Native <small>{speedLabel(r.speed)}</small>
        </button>
        <button className={`btn play-btn you${playing === "you" ? " on" : ""}`} onClick={() => play("you")}>
          <PlayIcon /> You
        </button>
        <button className="btn" onClick={() => play("native", "you")} disabled={!n?.sentenceAudioUrl} title="Native, then your take">
          A/B
        </button>
      </div>

      <div className={`rec-feedback ${r.status}`}>
        <div className="fb-head">Claude's feedback</div>
        {r.reviewedAt ? (
          <>
            <p className="fb-text">{r.feedbackText}</p>
            {(r.feedbackTags.length > 0 || r.drill) && (
              <div className="tags">
                {r.feedbackTags.map((t) => (
                  <span key={t} className="tag">
                    {t}
                  </span>
                ))}
                {r.drill && <span className="tag drill">drill this</span>}
              </div>
            )}
          </>
        ) : (
          <p className="fb-text muted">Not reviewed yet. Claude Code reads new takes over Tango's MCP (list_recordings, get_recording) and writes its feedback here.</p>
        )}
      </div>

      {confirm === r.id ? (
        <DeleteConfirm key="confirm" take={r.take} deleting={deleting} onCancel={() => setConfirm(null)} onDelete={() => void remove(r.id)} />
      ) : (
        <div key="actions" className="actions rec-actions">
          {n && (
            <a className="btn" href={`/notes/${n.id}`}>
              Open card
            </a>
          )}
          <a className="btn icon rec-download" href={r.url} download={`${word}-take${r.take}-${dayKey(r.createdAt)}.${RECORDING_EXT[r.contentType] ?? "audio"}`} aria-label="Download" title="Download">
            <DownloadIcon />
          </a>
          <button className="btn icon danger rec-delete" onClick={() => setConfirm(r.id)} disabled={deleting} aria-label="Delete this take" title="Delete this take" data-testid="rec-delete">
            <TrashIcon />
          </button>
        </div>
      )}

      {others.length > 0 && (
        <div className="rec-takes">
          <h3>Other takes of this card</h3>
          {others.map((t) => (
            <div key={t.id}>
              <div className="rec-take-row">
                <a href={cardHref(t.id)} className="rec-item small" data-status={t.status}>
                  <i className={`dot ${t.status}`} title={STATUS[t.status]} />
                  <span className="rec-main">
                    <span className="s">
                      {dayLabel(t.createdAt)} {time(t.createdAt)} · take {t.take} · {speedLabel(t.speed)}
                    </span>
                    {t.feedbackText && <span className="s fb">{t.feedbackText}</span>}
                  </span>
                </a>
                <button className="btn icon sm ghost rec-take-del" onClick={() => setConfirm(t.id)} disabled={deleting} aria-label={`Delete take ${t.take}`} title={`Delete take ${t.take}`}>
                  <TrashIcon />
                </button>
              </div>
              {confirm === t.id && <DeleteConfirm take={t.take} deleting={deleting} onCancel={() => setConfirm(null)} onDelete={() => void remove(t.id)} />}
            </div>
          ))}
        </div>
      )}
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}

/** The one confirm step before a take is deleted: its audio goes for good. */
function DeleteConfirm(p: { take: number; of?: string; deleting: boolean; onCancel: () => void; onDelete: () => void }) {
  return (
    <div className="actions rec-actions rec-confirm" role="group" aria-label={`Delete take ${p.take}`}>
      <span className="q">Delete take {p.take}? Its audio is deleted for good. {p.of ?? "The card"} and its other takes stay.</span>
      <button className="btn" onClick={p.onCancel} disabled={p.deleting}>
        Cancel
      </button>
      <button className="btn danger" onClick={p.onDelete} disabled={p.deleting} data-testid="rec-delete-confirm">
        <TrashIcon /> {p.deleting ? "Deleting…" : "Delete"}
      </button>
    </div>
  );
}
