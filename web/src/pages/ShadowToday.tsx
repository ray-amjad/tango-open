import type { ShadowToday as Today, ShadowTodayItem, ShadowTodayTake } from "@/lib/contract";
import { useEffect, useRef, useState } from "preact/hooks";
import { useClips } from "../clips";
import { BackIcon, CheckIcon, MicIcon, PauseIcon, PlayIcon } from "../components/Icons";
import { Nav } from "../components/Nav";
import { Echo, type EchoTake } from "../echo";
import { pause as pauseListening } from "../listen/player";
import { navigate } from "../router";
import { uploadTake } from "../shadow";
import { coachNote, dropUnsaved, firstOpenToday, keepUnsaved, lastLabel, loadToday, markTodayDone, retryUnsaved, shownToday, tickToday, todayAge, todayGroups, todaySnapshot, unsavedCount, uploadBookTake, watchToday, watchUnsaved } from "../shadow-today";
import { takeHref } from "../takes";
import type { Settings } from "../types";
import "./ShadowToday.css";

function useToday() {
  const [day, setDay] = useState<Today | null>(todaySnapshot());
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(!day);
  const load = () => {
    setLoading(true);
    void loadToday().then((d) => { setDay(d); setError(null); }, () => setError("Could not load today. Check the signal and try again.")).finally(() => setLoading(false));
  };
  useEffect(() => {
    const unwatch = watchToday(setDay);
    load();
    const visible = () => {
      if (document.visibilityState === "visible" && todayAge() > 5 * 60_000 && !document.querySelector(".today-rec.on")) load();
    };
    const online = () => { if (!document.querySelector(".today-rec.on")) load(); };
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("online", online);
    return () => { unwatch(); document.removeEventListener("visibilitychange", visible); window.removeEventListener("online", online); };
  }, []);
  return { day, error, loading, reload: load };
}

/** Takes that could not be sent, on every page of today. */
function Unsaved() {
  const [n, setN] = useState(unsavedCount());
  useEffect(() => {
    retryUnsaved();
    return watchUnsaved(() => setN(unsavedCount()));
  }, []);
  return n ? <div className="today-error" role="alert">{n === 1 ? "1 take is" : `${n} takes are`} not saved yet. Keep Tango open. <button className="btn sm" onClick={retryUnsaved}>Retry</button></div> : null;
}

function Skeleton() {
  return <div className="today-skeleton" aria-label="Loading today" role="status"><div className="today-skel-note" />{[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => <div key={n} className="today-skel-row"><i /><span><b /><small /></span></div>)}</div>;
}

function Empty({ title, line }: { title: string; line: string }) {
  return <div className="today-empty"><MicIcon /><h2>{title}</h2><p>{line}</p></div>;
}

function LastTake({ take, clips }: { take: ShadowTodayTake; clips: ReturnType<typeof useClips> }) {
  const native = take.native;
  return <div className="today-last-take">
    <a className="today-last-sentence" href={takeHref(take)}>{take.text}</a>
    <p>{take.feedback || "No feedback yet"}</p>
    <div className="today-last-play">
      <button className="btn tonal" disabled={!native} onClick={() => native && clips.play({ key: `original-${take.id}`, url: native.url, from: native.startMs, to: native.endMs, what: "the original" })} aria-label={`Play original for ${take.text}`}>{clips.playing === `original-${take.id}` ? <PauseIcon /> : <PlayIcon />} Original</button>
      <button className="btn tonal" onClick={() => clips.play({ key: `you-${take.id}`, url: take.url, what: "your take" })} aria-label={`Play your take of ${take.text}`}>{clips.playing === `you-${take.id}` ? <PauseIcon /> : <PlayIcon />} You</button>
    </div>
  </div>;
}

export function ShadowToday({ settings }: { settings: Settings }) {
  const { day, error, loading, reload } = useToday();
  const [openLast, setOpenLast] = useState(false);
  const [playError, setPlayError] = useState<string | null>(null);
  const clips = useClips(setPlayError);
  const groups = todayGroups(day?.items ?? []);
  const shown = groups.flatMap((g) => g.rows);
  const done = shown.filter((it) => it.done).length;
  const next = day && firstOpenToday(day.items);
  const note = day && coachNote(day);
  return <>
    <Nav on="shadow" testDb={settings.testDb} />
    <main className="page today-page">
      <div className="today-head"><h1>Today</h1><a href="/shadow/all">All takes</a></div>
      <div className="today-progress" role="progressbar" aria-label="Today's progress" aria-valuenow={done} aria-valuemax={shown.length || 10}><span style={{ width: `${shown.length ? done / shown.length * 100 : 0}%` }} /></div>
      <Unsaved />
      {error && !day && <div className="today-error" role="alert">{error} <button className="btn sm" onClick={reload}>Try again</button></div>}
      {!day && !error && <Skeleton />}
      {day && <>
        {(note || day.last) && <div className="today-note">
          {note && <p>{note}</p>}
          {day.last && <>
            <button className="today-last-toggle" aria-expanded={openLast} onClick={() => setOpenLast(!openLast)}>{lastLabel(day.last!.daysAgo)} · {day.last.takes.length}<span aria-hidden>{openLast ? "⌄" : "›"}</span></button>
            {openLast && <div className="today-last-list">{day.last.takes.map((take) => <LastTake key={take.id} take={take} clips={clips} />)}</div>}
          </>}
        </div>}
        {!shown.length ? <Empty title="Nothing to shadow yet" line="Study a few cards with sound first." /> : groups.map((group) => <section key={group.heading} className="today-group">
          {group.heading && <h2>{group.heading}</h2>}
          {group.rows.map((item) => <a key={item.id} className={`today-row${item.done ? " ticked" : ""}`} href={`/shadow/today/${item.id}`}>
            <span className="today-number">{item.done ? <CheckIcon /> : shown.indexOf(item) + 1}</span>
            <span><span className="today-sentence">{item.text}</span><small>{item.reason}</small></span>
          </a>)}
        </section>)}
      </>}
      {playError && <p className="today-error" role="alert">{playError}</p>}
      {day && shown.length > 0 && <div className="today-bottom">
        {next ? <a className="btn primary" href={`/shadow/today/${next.id}`}>{done ? "Continue" : "Start"}</a> : <p>All {shown.length} done. See you tomorrow.</p>}
      </div>}
      {loading && day && <span className="sr-only" role="status">Refreshing today</span>}
    </main>
  </>;
}

/** `old`: this sentence is no longer on the day's list, so there is no next one here: on to Today. */
function PracticeSession({ day, item, old, settings }: { day: Today; item: ShadowTodayItem; old: boolean; settings: Settings }) {
  const rows = shownToday(day.items);
  const index = rows.findIndex((it) => it.id === item.id);
  const [, setChange] = useState(0);
  const [done, setDone] = useState(item.done);
  const [message, setMessage] = useState<string | null>(null);
  const liveRef = useRef(true);
  const button = useRef<HTMLButtonElement>(null);
  const clips = useClips(setMessage);
  const [echo] = useState(() => { const made: Echo = new Echo(
      () => setChange((n) => n + 1),
      () => { clips.stop(); pauseListening(); },
      (blob, meta) => item.kind === "book" ? (item.sentenceId != null ? uploadBookTake(blob, item.sentenceId, meta.durationMs) : Promise.resolve({ ok: false as const, status: 400, error: "Book sentence unavailable" })) : uploadTake(blob, meta),
      undefined,
      { immediate: true, onFailed: (take) => keepUnsaved(take, made), onSaved: (take) => { dropUnsaved(take); markTodayDone(item.id); if (liveRef.current) setDone(true); void tickToday(item.id, item.kind === "book" ? 3 : 1); } },
    ); return made; });
  const sound = item.kind === "book" ? (item.audioUrl || (item.trackId != null ? `/api/listen/audio/${item.trackId}` : null)) : item.nativeAudioUrl;
  const range = item.kind === "book" && item.startMs !== undefined && item.endMs !== undefined ? { from: item.startMs, to: item.endMs } : undefined;
  const newest = echo.takes[echo.takes.length - 1];
  const youUrl = newest?.url ?? item.lastTakeUrl;
  const move = (to: string) => { clips.stop(); echo.interrupt(); pauseListening(); navigate(to); };
  const next = () => move(!old && index < rows.length - 1 ? `/shadow/today/${rows[index + 1].id}` : "/shadow");
  const playYou = () => {
    if (newest) { clips.stop(); echo.toggleTake(newest.n); }
    else if (item.lastTakeUrl) { echo.interrupt(); clips.play({ key: "last-you", url: item.lastTakeUrl, what: "your take" }); }
  };
  useEffect(() => {
    liveRef.current = true;
    echo.setCard(String(item.id), item.noteId || `today:${item.id}`, sound, range);
    button.current?.focus();
    return () => { liveRef.current = false; clips.stop(); echo.dispose(); pauseListening(); };
    // The session is keyed by item id. Re-running this effect would dispose its recorder.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.repeat || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || (e.target instanceof Element && e.target.closest("input, textarea, select, [contenteditable]"))) return;
      if (e.key === "s") { e.preventDefault(); clips.stop(); echo.press(); }
      if (e.key === "n") { e.preventDefault(); clips.stop(); echo.toggleNative(); }
      if (e.key === "y" && youUrl) { e.preventDefault(); playYou(); }
      if (e.key === "ArrowRight") { e.preventDefault(); next(); }
      if (e.key === "Escape") { e.preventDefault(); move("/shadow"); }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  });
  const youOn = typeof echo.playing === "number" || clips.playing === "last-you";
  const saving = echo.takes.find((t) => t.state === "saving");
  const failed = echo.takes.find((t) => t.state === "failed");
  const retry = (take: EchoTake) => echo.retry(take);
  return <>
    <Nav on="shadow" testDb={settings.testDb} />
    <main className="page today-page practice-page">
      <div className="practice-head"><button className="today-link" onClick={() => move("/shadow")}><BackIcon /> Today</button><span>{index + 1} of {rows.length}</span><button className="today-link" onClick={next}>Skip</button></div>
      <div className="practice-body">
        <p className="practice-reason">{item.reason}</p>
        <p className="practice-sentence">{item.text}</p>
        <p className="practice-source">{item.source}</p>
        {done && youUrl && <button className="practice-your-take" onClick={playYou}>Your take{newest ? ` ${newest.n}` : ""} · {youOn ? "stop" : "play"}</button>}
        {saving && <p className="practice-status" role="status">Saving your take…</p>}
        {failed && <p className="practice-status error" role="alert">Could not save your take. <button onClick={() => retry(failed)}>Retry</button></p>}
        {echo.error && <p className="practice-status error" role="alert">{echo.error}</p>}
        {message && <p className="practice-status error" role="alert">{message}</p>}
      </div>
      <div className="practice-footer">
        <div className="practice-dots" aria-label={`Sentence ${index + 1} of ${rows.length}`}>{rows.map((r) => <i key={r.id} className={r.id === item.id ? "current" : (r.done || (r.id === item.id && done)) ? "ticked" : ""} />)}</div>
        <div className="practice-controls">
          <button className={`practice-side${echo.playing === "native" ? " on" : ""}`} onClick={() => { clips.stop(); echo.toggleNative(); }} disabled={!sound} aria-label={echo.playing === "native" ? "Stop original" : "Play original"}>{echo.playing === "native" ? <PauseIcon /> : <PlayIcon />}Original</button>
          <button ref={button} className={`today-rec${echo.phase === "rec" ? " on" : ""}`} onClick={() => { clips.stop(); echo.press(); }} aria-label={echo.phase === "rec" ? "Stop recording" : "Record your take"} aria-pressed={echo.phase === "rec"}><i /></button>
          {done ? <button className="practice-side" onClick={next} aria-label="Next sentence">Next ›</button> : <button className={`practice-side${youOn ? " on" : ""}`} onClick={playYou} disabled={!youUrl} aria-label={youOn ? "Stop your take" : "Play your take"}>{youOn ? <PauseIcon /> : <PlayIcon />}You</button>}
        </div>
      </div>
    </main>
  </>;
}

export function ShadowPractice({ id, settings }: { id: string; settings: Settings }) {
  const { day, error, reload } = useToday();
  const found = day?.items.find((it) => String(it.id) === id && it.kind !== "video");
  // The list can be replaced meanwhile (the 05:00 run): the sentence they are on stays until they leave it.
  const [kept, setKept] = useState<{ day: Today; item: ShadowTodayItem } | null>(null);
  if (day && found && kept?.day !== day) setKept({ day, item: found });
  const item = found ?? kept?.item;
  if (!day) return <><Nav on="shadow" testDb={settings.testDb} /><main className="page today-page">{error ? <div className="today-error">{error} <button className="btn" onClick={reload}>Try again</button></div> : <Skeleton />}</main></>;
  if (!item) return <><Nav on="shadow" testDb={settings.testDb} /><main className="page today-page"><Empty title="Sentence unavailable" line="Return to Today to choose another." /><a className="btn" href="/shadow">Today</a></main></>;
  return <PracticeSession key={id} day={found ? day : kept!.day} item={item} old={!found} settings={settings} />;
}
