import { DEFAULT_BUTTON_MODE, DEFAULT_REVEAL_AUDIO } from "@/lib/contract";
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { api, auth } from "./api";
import { Browse } from "./pages/Browse";
import { Empty } from "./components/Empty";
import { AskBox } from "./components/Ask";
import { Decks } from "./pages/Decks";
import { Login } from "./pages/Login";
import { ListenHighlights, ListenLibrary, ListenPlayer, MiniPlayer } from "./pages/Listen";
import { ListenShow } from "./pages/ListenPodcasts";
import { Note } from "./pages/Note";
import { Recordings } from "./pages/Recordings";
import { ShadowPractice, ShadowToday } from "./pages/ShadowToday";
import { Review } from "./pages/Review";
import { Session } from "./pages/Session";
import { Settings } from "./pages/Settings";
import { Stats } from "./pages/Stats";
import { lastMode, MODE_HOME, showPassive } from "./components/Nav";
import { SavedCards, WatchDone, WatchFeed, WatchHistory, WatchPlayer, WatchQuiz } from "./pages/Watch";
import { WatchDomains } from "./pages/WatchDomains";
import { closeListening } from "./listen/player";
import { startHeard } from "./heard";
import { startDownloads } from "./listen/downloads";
import { startPlaces } from "./listen/positions";
import { ListenPassive } from "./pages/ListenPassive";
import { startPwa, stopPwa, useUpdate } from "./pwa";
import { match, navigate, usePath } from "./router";
import { shadowHistoryPath } from "./shadow";
import type { Settings as S } from "./types";
import { installSheetDrag } from "./sheet-drag";
import "./styles.css";

installSheetDrag();

// Opening Tango at / goes back to the mode used last (a fresh load only: the Flashcards switch itself still goes to /).
const last = lastMode();
if (location.pathname === "/" && !location.search && last && last !== "flashcards") history.replaceState(null, "", MODE_HOME[last]);
// Shadow is the history of takes now (shadowing happens in the reviewer): old links to a take or to a shadow session
// (/recordings, /recordings/<id>, /shadow/revisit, /shadow/go?…, /shadow/<deck>) land on it, rewritten before the first render.
// So does Listen's old Downloads tab: each book and episode carries its own mark.
const movedTo = (path: string) => (path === "/listen/downloads" ? "/listen" : shadowHistoryPath(path));
const oldPath = movedTo(location.pathname);
if (oldPath) history.replaceState(null, "", oldPath);

const loadMe = () => api<{ settings: S }>("/api/me").catch(() => null);
// Started before the first render, in parallel with the page's own data request.
const firstMe = loadMe();

// The iPhone app's parts: what waits on the phone is sent, downloads carry on, and the service worker is installed,
// or removed when the off switch (Settings → Offline app) says so.
startHeard();
startPlaces();
startDownloads();
void firstMe.then((r) => (r?.ok && !r.body.settings.offlineApp ? stopPwa() : startPwa()));

function Redirect({ to }: { to: string }) {
  useEffect(() => navigate(to, true), [to]);
  return null;
}

function App() {
  return (
    <>
      <Routes />
      <MiniPlayer />
      <UpdateBar />
      <AskBox />
    </>
  );
}

/** A newer Tango is ready: one tap loads it when this start was already in use or the update arrived later. */
function UpdateBar() {
  const { apply } = useUpdate();
  if (!apply) return null;
  return (
    <div className="update-bar" role="status">
      <span>A new version of Tango is ready</span>
      <button className="btn sm primary" onClick={apply}>
        Update
      </button>
    </div>
  );
}

/** The switch as it was last time, so Shadow opens on the right page before the settings are here (or without signal). */
const SHADOW_DAILY = "tango.shadowDaily";
const lastShadowDaily = () => {
  try { return localStorage.getItem(SHADOW_DAILY) === "true"; } catch { return false; }
};

function Routes() {
  const path = usePath();
  // undefined: not known yet (pages render and fetch meanwhile); null: signed out.
  const [settings, setSettings] = useState<S | null | undefined>(undefined);
  const s = settings ?? { buttonMode: DEFAULT_BUTTON_MODE, revealAudio: DEFAULT_REVEAL_AUDIO, testDb: false, offlineApp: true, passive: true, shadowDaily: lastShadowDaily() };
  showPassive(s.passive);
  useEffect(() => {
    if (settings) try { localStorage.setItem(SHADOW_DAILY, String(settings.shadowDaily)); } catch { /* private mode */ }
  }, [settings]);

  useEffect(() => {
    auth.lost = () => setSettings(null);
    void firstMe.then((r) => setSettings((cur) => (cur === null ? null : r?.ok ? r.body.settings : r?.status === 401 ? null : cur)));
  }, []);

  useEffect(() => {
    if (settings && path === "/login") navigate("/", true);
  }, [settings, path]);

  // Signed out (or the session lapsed): the book stops; the audio element would otherwise play on over the sign-in screen.
  useEffect(() => {
    if (settings === null) closeListening();
  }, [settings]);

  if (settings === null || path === "/login") {
    if (settings === undefined) return null;
    return (
      <Login
        onDone={async () => {
          const r = await loadMe();
          if (r?.ok) setSettings(r.body.settings);
          if (location.pathname === "/login") navigate("/", true);
        }}
      />
    );
  }

  let m: Record<string, string> | null;
  if (path === "/") return <Decks settings={s} />;
  // Keyed on ?video= too: "Back to deck" from a video's cards is a new session over the whole deck.
  if ((m = match("/review/:deck", path))) return <Review key={`${m.deck}?${new URLSearchParams(location.search).get("video") ?? ""}`} deckId={m.deck} settings={s} />;
  if (path === "/session") return <Session settings={s} />;
  if (path === "/shadow") return s.shadowDaily ? <ShadowToday settings={s} /> : <Recordings settings={s} />;
  if (path === "/shadow/all") return settings === undefined && !s.shadowDaily ? null : s.shadowDaily ? <Recordings settings={s} /> : <Redirect to="/shadow" />;
  if ((m = match("/shadow/today/:id", path))) return settings === undefined && !s.shadowDaily ? null : s.shadowDaily ? <ShadowPractice key={m.id} id={m.id} settings={s} /> : <Redirect to="/shadow" />;
  if ((m = match("/shadow/take/:id", path))) return <Recordings settings={s} id={m.id} />;
  if ((m = match("/shadow/book/:id", path))) return <Recordings settings={s} id={m.id} book />;
  // Old shadow links followed inside the app (a fresh load was rewritten above, before App subscribed).
  const old = movedTo(path);
  if (old) return <Redirect to={old} />;
  if (path === "/browse") return <Browse settings={s} />;
  if (path === "/watch") return <WatchFeed settings={s} />;
  if (path === "/watch/domains") return <WatchDomains settings={s} />;
  if (path === "/watch/history") return <WatchHistory settings={s} />;
  if (path === "/watch/saved") return <SavedCards settings={s} />;
  if ((m = match("/watch/:id", path))) return <WatchPlayer key={m.id} id={m.id} settings={s} />;
  if ((m = match("/watch/:id/quiz", path))) return <WatchQuiz key={m.id} id={m.id} />;
  if ((m = match("/watch/:id/done", path))) return <WatchDone key={m.id} id={m.id} />;
  if (path === "/listen") return <ListenLibrary settings={s} />;
  if ((m = match("/listen/podcast/:id", path))) return <ListenShow key={m.id} id={Number(m.id)} settings={s} />;
  // Off (Settings) or not known yet: the switch decides, the server refuses anyway.
  if (path === "/listen/passive" && (s.passive || settings === undefined)) return settings === undefined ? null : <ListenPassive settings={s} />;
  if (path === "/listen/highlights") return <ListenHighlights settings={s} />;
  if ((m = match("/listen/book/:id", path)) && /^\d+$/.test(m.id)) return <ListenPlayer key={m.id} id={Number(m.id)} settings={s} />;
  if (path === "/stats") return <Stats settings={s} />;
  if ((m = match("/notes/:id", path))) return <Note id={m.id} settings={s} />;
  if (path === "/settings") return <Settings settings={s} update={setSettings} signedOut={() => (setSettings(null), navigate("/login", true))} />;
  return <main className="page"><Empty title="Not found" action={{ href: "/", label: "Back to decks" }}>This page isn’t here any more.</Empty></main>;
}

render(<App />, document.getElementById("app")!);
