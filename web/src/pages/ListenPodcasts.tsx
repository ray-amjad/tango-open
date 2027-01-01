import { useEffect, useRef, useState } from "preact/hooks";
import { playerUrl, showUrl, type PodcastEpisode, type PodcastsResponse, type PodcastUsage, type ShowResponse } from "@/lib/listen";
import { api, requestOrder, type Res } from "../api";
import { KeptMark } from "../components/Kept";
import { Nav } from "../components/Nav";
import { Empty } from "../components/Empty";
import { SearchField } from "../components/SearchField";
import { Skeleton } from "../components/Skeleton";
import { ask } from "../components/Ask";
import { apiKept, useDownloads, type Download } from "../listen/downloads";
import * as P from "../listen/player";
import { navigate } from "../router";
import type { Settings } from "../types";
import { clock, Cover, hours } from "./Listen";

// 聴く's Podcasts shelf and one show's page. A ready episode opens in the same player as a book.

const usd = (n: number) => (n > 0 && n < 0.01 ? "under $0.01" : `$${n.toFixed(2)}`);
const costOf = (ms: number, u: PodcastUsage) => usd((ms / 3_600_000) * u.usdPerHour);
const day = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(new Date(ms).getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" }) });
const failed = <T,>(r: Res<T> | null, what: string) => r?.body.error ?? `${what}. Check the signal and try again`;

export function PodcastShelf({ here, kept, online }: { here: Map<number, Download[]>; kept: Set<number>; online: boolean }) {
  const [data, setData] = useState<PodcastsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void apiKept<PodcastsResponse>("/api/listen/podcasts")
      .then((r) => (r.ok ? setData(r.body) : setError(failed(r, "Could not load the podcasts"))))
      .catch(() => setError("Could not reach Tango"));
  }, []);
  return (
    <section>
      <FollowForm />
      {error && <p className="error">{error}</p>}
      {!data && !error && <Skeleton variant="cover-grid" />}
      {data && !data.shows.length && <Empty icon="headphones" title="No podcasts yet">Paste a link from Apple Podcasts, Spotify or an RSS feed above.</Empty>}
      {data && data.shows.length > 0 && (
        <div className="ls-shelf">
          {data.shows.map((s) => (
            <div key={s.id} className="ls-tile">
              <a className={`ls-book${!online && !kept.has(s.id) ? " away" : ""}`} href={online ? showUrl(s.id) : playerUrl(s.id)}>
                <Cover book={{ ...s, kind: "podcast" }} />
                <b>{s.title}</b>
                <span className="muted sm">{s.ready ? `${s.ready} ready` : "None ready yet"}{s.waiting ? ` · ${s.waiting} waiting` : ""}</span>
                {!s.followed && <span className="muted sm">Not following</span>}
                {s.checkError && s.followed && <span className="error sm">Feed not answering</span>}
              </a>
              <KeptMark title={s.title} unit="episode" total={s.ready} list={here.get(s.id) ?? []} />
            </div>
          ))}
        </div>
      )}
      {data && <Limit usage={data.usage} monthly={data.shows.filter((s) => s.followed).map((s) => s.monthlyMs)} />}
    </section>
  );
}

/** Follows a link. Apple's directory often refuses Tango's server but answers a browser, so then this one asks it. */
async function follow(link: string) {
  const send = (apple?: { url: string; body: string }) => api<ShowResponse & { askApple?: string }>("/api/listen/podcasts", { json: { link, apple } });
  const r = await send();
  if (r.ok || !r.body.askApple) return r;
  const url = r.body.askApple;
  const answer = await fetch(url, { signal: AbortSignal.timeout(15_000) }).then((a) => (a.ok ? a.text() : null)).catch(() => null);
  return answer === null ? r : send({ url, body: answer });
}

function FollowForm() {
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="ls-follow-form"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!link.trim() || busy) return;
        setBusy(true);
        setError(null);
        const r = await follow(link.trim()).catch(() => null);
        setBusy(false);
        if (!r?.ok) return setError(failed(r, "Could not follow it"));
        navigate(showUrl(r.body.show.id));
      }}
    >
      <div className="row">
        <input className="input" type="text" inputMode="url" autoCapitalize="off" autoCorrect="off" aria-label="Podcast link" placeholder="Paste a podcast link" value={link} onInput={(e) => (setLink((e.target as HTMLInputElement).value), setError(null))} />
        <button className="btn primary" disabled={busy || !link.trim()}>
          {busy ? "Finding…" : "Follow"}
        </button>
      </div>
      {error && <p className="error">{error}</p>}
    </form>
  );
}

/** This month's processing against its limit, and what the followed shows usually bring. */
function Limit({ usage, monthly }: { usage: PodcastUsage; monthly: (number | null)[] }) {
  const [u, setU] = useState(usage);
  const [edit, setEdit] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const known = monthly.filter((m): m is number => m !== null).reduce((n, m) => n + m, 0);
  const cap = u.capHours * 3_600_000;
  return (
    <div className="ls-limit">
      <div className="ls-label">This month</div>
      <div className="ls-bar">
        <i style={{ width: `${cap ? Math.min(100, (u.usedMs / cap) * 100) : 0}%` }} />
      </div>
      <p>
        <b>
          {(u.usedMs / 3_600_000).toFixed(1)} of {u.capHours} h
        </b>{" "}
        processed · {costOf(u.usedMs, u)}
        {u.queued > 0 && ` · ${u.queued} waiting (${hours(u.queuedMs)})`}
      </p>
      {monthly.length > 0 && (
        <p className="muted sm">
          Your shows bring about {known ? hours(known) : "0 h"} a month: {costOf(known, u)} at {usd(u.usdPerHour)} an hour
          {monthly.includes(null) && ", not counting shows whose feed gives no lengths"}. English lines add about {usd(u.englishUsdPerHour)} an hour, only where you turn them on.
          {known > cap && " That is over the limit: the rest waits for next month."}
        </p>
      )}
      {edit === null ? (
        <button className="btn sm" onClick={() => setEdit(String(u.capHours))}>
          Change the limit
        </button>
      ) : (
        <form
          className="row"
          onSubmit={async (e) => {
            e.preventDefault();
            const n = Number(edit);
            if (edit.trim() === "" || !Number.isFinite(n) || n < 0 || n > 500) return setError("Give a number of hours from 0 to 500");
            const r = await api<{ usage: PodcastUsage }>("/api/listen/podcasts/limit", { method: "PUT", json: { hours: n } }).catch(() => null);
            if (!r?.ok) return setError(failed(r, "Could not save the limit"));
            setU(r.body.usage);
            setError(null);
            setEdit(null);
          }}
        >
          <input className="input" type="number" min={0} max={500} step="any" inputMode="decimal" aria-label="Hours a month" value={edit} onInput={(e) => setEdit((e.target as HTMLInputElement).value)} />
          <span className="muted">h a month, at most {usd((Number(edit) || 0) * u.usdPerHour)}</span>
          <button className="btn sm primary">Save</button>
        </form>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  );
}

export function ListenShow({ id, settings }: { id: number; settings: Settings }) {
  const [data, setData] = useState<ShowResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const order = useRef(requestOrder());
  const load = async (offset = 0) => {
    const tag = order.current.next();
    const p = new URLSearchParams({ offset: String(offset), ...(q.trim() ? { q: q.trim() } : {}) });
    const r = await api<ShowResponse>(`/api/listen/podcasts/${id}?${p}`).catch(() => null);
    if (!order.current.apply(tag)) return;
    if (!r?.ok) return setError(failed(r, "Could not load the show"));
    setError(null);
    setData((cur) => (offset && cur ? { ...r.body, episodes: [...cur.episodes, ...r.body.episodes.filter((e) => !cur.episodes.some((c) => c.id === e.id))] } : r.body));
  };
  useEffect(() => {
    const timer = setTimeout(() => void load(), q ? 250 : 0);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load reads id and q
  }, [id, q]);

  const setEpisode = (e: PodcastEpisode, usage: PodcastUsage) => setData((cur) => cur && { ...cur, usage, episodes: cur.episodes.map((x) => (x.id === e.id ? { ...x, ...e } : x)) });
  const queue = async (e: PodcastEpisode, add: boolean) => {
    const r = await api<{ episode: PodcastEpisode; usage: PodcastUsage }>(`/api/listen/episodes/${e.id}/queue`, { method: add ? "POST" : "DELETE" }).catch(() => null);
    if (!r?.ok) return setError(failed(r, add ? "Could not add it" : "Could not take it out"));
    setError(null);
    setEpisode(r.body.episode, r.body.usage);
  };
  const follow = async (followed: boolean) => {
    if (!followed && !await ask({ title: "Stop following?", text: "New episodes won't be processed. Ready ones stay.", yes: "Stop following", danger: true })) return;
    setBusy(true);
    const r = await api<ShowResponse>(`/api/listen/podcasts/${id}/followed`, { method: "PUT", json: { followed } }).catch(() => null);
    setBusy(false);
    if (!r?.ok) return setError(failed(r, "Could not change it"));
    setError(null);
    if (q) void load();
    else setData(r.body);
  };

  const show = data?.show;
  return (
    <>
      <Nav on="listen" testDb={settings.testDb} />
      <main className="page ls-show">
        <a className="btn ghost sm" href="/listen">
          ← Listen
        </a>
        {error && <p className="error">{error}</p>}
        {!data && !error && <Skeleton variant="rows" />}
        {show && (
          <>
            <div className="ls-show-head">
              <Cover book={{ ...show, kind: "podcast" }} />
              <div className="meta">
                <h1>{show.title}</h1>
                {show.author && <div className="muted">{show.author}</div>}
                <button className={`btn sm${show.followed ? " sel" : " primary"}`} disabled={busy} aria-pressed={show.followed} onClick={() => void follow(!show.followed)}>
                  {show.followed ? "✓ Following" : "Follow"}
                </button>
              </div>
            </div>
            <p className="muted sm">
              {show.followed ? "New episodes are processed every night. Add an older one to have it processed too." : "New episodes are not processed. Add any one you want."}
              {show.followed && show.monthlyMs !== null && ` About ${show.monthlyMs ? hours(show.monthlyMs) : "0 h"} a month, ${costOf(show.monthlyMs, data.usage)}.`}
            </p>
            {show.checkError && <p className="error">{show.checkError}</p>}
            {data.usage.queuedMs > 0 && data.usage.usedMs + data.usage.queuedMs > data.usage.capHours * 3_600_000 && (
              <p className="hint">What is queued goes over this month's {data.usage.capHours} h. Some of it waits for next month, unless you raise the limit on the Podcasts shelf.</p>
            )}
            {(show.episodes > 10 || q) && <SearchField value={q} placeholder="Search this show" onInput={setQ} />}
            <div className="ls-eps">
              {data.episodes.map((e) => (
                <Episode key={e.id} e={e} show={id} wait={waitText(e, data.usage)} onQueue={(add) => void queue(e, add)} />
              ))}
            </div>
            {!data.episodes.length && (q ? <Empty icon="search" title="No matches">Try a different episode title.</Empty> : <Empty icon="headphones" title="No episodes yet">Follow this show or check back when its feed has episodes.</Empty>)}
            {data.episodes.length < data.total && (
              <button className="btn block" onClick={() => void load(data.episodes.length)}>
                Show older
              </button>
            )}
          </>
        )}
      </main>
    </>
  );
}

/** What a queued episode waits for: the older ones in the queue go first. */
function waitText(e: PodcastEpisode, u: PodcastUsage) {
  const room = u.capHours * 3_600_000 - u.usedMs;
  if (u.queuedMs <= room) return "Processed tonight";
  return e.durationMs > room ? "Over this month's limit" : "Tonight, if the month's limit leaves room";
}

function Episode({ e, show, wait, onQueue }: { e: PodcastEpisode; show: number; wait: string; onQueue: (add: boolean) => void }) {
  const downloads = useDownloads();
  const mine = e.trackId === null ? undefined : downloads.get(e.trackId);
  const place = e.positionMs && e.durationMs ? Math.min(1, e.positionMs / e.durationMs) : 0;
  const ready = e.state === "ready" && e.trackId !== null;
  return (
    <div className={`ls-ep ${e.state}`}>
      <div className="grow">
        {ready ? <a href={playerUrl(show, e.trackId!)}>{e.title}</a> : <b>{e.title}</b>}
        <div className="muted sm">{[e.publishedAt ? day(e.publishedAt) : "", e.durationMs ? clock(e.durationMs) : "", e.state === "queued" ? wait : ""].filter(Boolean).join(" · ")}</div>
        {e.error && e.state !== "ready" && <div className={`sm ${e.state === "failed" ? "error" : "muted"}`}>{e.state === "failed" ? e.error : `Last try: ${e.error}`}</div>}
        {ready && place > 0 && (
          <div className="ls-bar thin">
            <i style={{ width: `${Math.round(place * 100)}%` }} />
          </div>
        )}
      </div>
      {ready ? (
        <button
          className="btn sm primary"
          aria-label={`Play ${e.title}`}
          onClick={() => {
            void P.openBook(show, { trackId: e.trackId!, autoplay: true });
            navigate(playerUrl(show));
          }}
        >
          Play
        </button>
      ) : e.state === "queued" ? (
        <button className="btn sm sel" aria-label={`${e.title} is queued. Take it out`} onClick={() => onQueue(false)}>
          Queued ✕
        </button>
      ) : e.state === "processing" ? (
        <span className="muted sm">Processing…</span>
      ) : (
        <button className="btn sm" aria-label={`${e.state === "failed" ? "Retry" : "Add"} ${e.title}`} onClick={() => onQueue(true)}>
          {e.state === "failed" ? "Retry" : "＋ Add"}
        </button>
      )}
      {mine && <KeptMark title={e.title} unit="episode" total={1} list={[mine]} />}
    </div>
  );
}
