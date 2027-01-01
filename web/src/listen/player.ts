import { listeningProgress, playerUrl, sentenceAt, shadowingRecordingDurationMs, SUPPORTED_SHADOWING_MIME_TYPES, wordAt, type Book, type HighlightMark, type PlaybackProgress, type ShadowingRecording, type Track, type TranscriptResponse } from "@/lib/listen";
import { useEffect, useState } from "preact/hooks";
import { api } from "../api";
import { recordHeard } from "../heard";
import * as D from "./downloads";
import type { HeardSource } from "@/lib/heard";
import { latestPlace, savePlace, type PlaceLabel } from "./positions";

// 聴く's one audio player, alive for the whole app (not a page): switching tabs or modes leaves it playing, and the
// mini-player (pages/Listen.tsx MiniPlayer) shows it; pages with their own sound stop it
// (hold). Ported from the earlier audiobook app's reader: position saved every 5 s, on pause, rate change, chapter end and when the page hides (never paused on hide: background playback), resume from
// the saved place, next chapter at the end, Media Session (lock screen and headphones) with 10 s back and forward. A
// downloaded chapter plays from the phone (downloads.ts); every stretch that really plays is recorded (../heard.ts).

export type RecPhase = "idle" | "preparing" | "countdown" | "recording" | "saving";

export interface ListenState {
  book: Book | null;
  track: Track | null;
  transcript: TranscriptResponse | null;
  loading: boolean;
  error: string | null;
  playing: boolean;
  rate: number;
  /** Sentence index being looped, or null. */
  loop: number | null;
  rec: RecPhase;
  countdown: number | null;
  toast: string | null;
  /** Passive listening has the player (passive.ts): what the mini-player says. */
  guest: { title: string; line: string } | null;
}

/** Something else that plays through the one audio element: passive listening. While it does, no book is loaded. */
export interface Guest {
  /** What plays now, for the listening record; null: not to be recorded. */
  heard(): (HeardSource & { offsetMs: number }) | null;
  /** Called inside the element's own `ended`: the next sound must be started before this returns (locked iPhone). */
  ended(): void;
  /** Next on the lock screen or the earphones. */
  next(): void;
  time(ms: number): void;
  /** The sound stopped loading at `ms`. */
  failed(ms: number): void;
  /** Play was tapped after that. */
  again(ms: number): void;
  /** A book took the player back, or they signed out. */
  left(): void;
}

const SKIP_SECONDS = 10;
/** Get a downloaded next chapter ready this long before the current one ends: a locked phone then moves on by itself. */
const READY_NEXT_MS = 120_000;
/** iPhone and iPad (which calls itself a Mac). Their lock screen has room for either skip-10 or next/previous. */
const IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const SAVE_EVERY_MS = 5000;
export const RATES = [0.75, 0.85, 1, 1.25, 1.5];

let state: ListenState = { book: null, track: null, transcript: null, loading: false, error: null, playing: false, rate: 1, loop: null, rec: "idle", countdown: null, toast: null, guest: null };
const subs = new Set<() => void>();
const set = (patch: Partial<ListenState>) => {
  state = { ...state, ...patch };
  subs.forEach((f) => f());
};
export const getState = () => state;

/** Re-renders on every store change (not on time: see onTime). */
export function useListen(): ListenState {
  const [, setTick] = useState(0);
  useEffect(() => {
    const f = () => setTick((n) => n + 1);
    subs.add(f);
    return () => void subs.delete(f);
  }, []);
  return state;
}

// ---------- the audio element ----------
let el: HTMLAudioElement | null = null;
let pendingRestore: { trackId: number; positionMs: number; rate: number; autoplay: boolean } | null = null;
let lastSave = 0;
let loadToken = 0;
/** The last place the current chapter was seen at, for picking up after the sound failed to load. */
let lastMs = 0;
let heard: ReturnType<typeof recordHeard> | null = null;
let guest: Guest | null = null;

function audio(): HTMLAudioElement {
  if (el) return el;
  el = document.createElement("audio");
  el.preload = "metadata";
  el.setAttribute("playsinline", "");
  el.id = "listen-audio";
  el.hidden = true;
  document.body.appendChild(el);
  el.addEventListener("loadedmetadata", restore);
  el.addEventListener("play", () => {
    // Not from play(): the browser resuming it by itself after an interruption.
    if (held) return el!.pause();
    set({ playing: true });
    mediaState("playing");
    startTicker();
  });
  el.addEventListener("pause", () => {
    set({ playing: false });
    mediaState("paused");
    saveProgress(true);
    emitTime();
  });
  heard = recordHeard(el, () => (guest ? guest.heard() : state.book && state.track && !pendingRestore ? { kind: state.book.kind === "podcast" ? "podcast" : "book", item: String(state.book.id), part: String(state.track.id) } : null));
  // Runs with the phone locked too, where animation frames stop.
  el.addEventListener("timeupdate", () => {
    if (!pendingRestore) lastMs = currentMs();
    if (guest) return guest.time(lastMs);
    if (!el!.paused) loopBack();
    saveProgress(false);
    if (el!.duration * 1000 - currentMs() < READY_NEXT_MS) readyNext();
  });
  el.addEventListener("error", () => {
    if (guest && el!.error) return guest.failed(lastMs);
    if (!state.track || !el!.error) return;
    // A download that will not play: the same place from the server. No signal: Play tries again from here.
    if (el!.src.startsWith("blob:")) return loadSound(null, { positionMs: pendingRestore?.positionMs ?? lastMs, rate: pendingRestore?.rate ?? state.rate, autoplay: pendingRestore?.autoplay ?? state.playing });
    el!.pause();
    set({ playing: false });
    toast(navigator.onLine ? "The sound stopped loading. Tap play to try again" : "No signal, and this chapter isn't downloaded");
  });
  el.addEventListener("ratechange", () => {
    set({ rate: el!.playbackRate });
    positionState();
    saveProgress(true);
  });
  el.addEventListener("seeked", emitTime);
  el.addEventListener("ended", () => {
    if (guest) return guest.ended();
    saveProgress(true);
    void stepTrack(1, true);
  });
  // Background playback keeps going: hiding the page only flushes the position.
  const onHide = () => {
    if (document.visibilityState === "hidden") saveProgress(true);
  };
  addEventListener("pagehide", onHide);
  document.addEventListener("visibilitychange", onHide);
  setupMediaSession();
  return el;
}

export const currentMs = () => (el ? el.currentTime * 1000 : 0);

// ---------- time listeners (a rAF loop while playing; no Preact re-render per frame) ----------
const timeSubs = new Set<(ms: number) => void>();
let ticking = false;
export function onTime(f: (ms: number) => void) {
  timeSubs.add(f);
  f(currentMs());
  return () => void timeSubs.delete(f);
}
function emitTime() {
  const ms = currentMs();
  timeSubs.forEach((f) => f(ms));
}
/** Loop one sentence: back to its start once playback passes its end. */
function loopBack() {
  const s = state.loop === null ? undefined : state.transcript?.sentences[state.loop];
  if (s && currentMs() >= s.endMs) moveTo(s.startMs);
}
/** Every jump goes through here, so what was heard up to it is recorded before the position changes. */
function moveTo(ms: number) {
  heard?.beforeSeek();
  audio().currentTime = Math.max(0, ms) / 1000;
}
function startTicker() {
  if (ticking) return;
  ticking = true;
  const step = () => {
    if (!el || el.paused) {
      ticking = false;
      emitTime();
      return;
    }
    loopBack();
    emitTime();
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/** The sentence and word index playing now (-1 when none). */
export function positionAt(ms: number) {
  const s = state.transcript?.sentences ?? [];
  const i = sentenceAt(s, ms);
  return { sentence: i, word: i >= 0 ? wordAt(s[i].words, ms) : -1 };
}

// ---------- progress ----------
function saveProgress(force: boolean) {
  const a = el;
  const { book, track } = state;
  if (!a || !book || !track || pendingRestore) return;
  const now = Date.now();
  if (!force && now - lastSave < SAVE_EVERY_MS) return;
  lastSave = now;
  const positionMs = Math.round(a.currentTime * 1000);
  const sum = (xs: Track[]) => xs.reduce((n, t) => n + t.durationMs, 0);
  const i = book.tracks.findIndex((t) => t.id === track.id);
  const label: PlaceLabel = {
    trackTitle: track.title,
    trackNumber: i + 1,
    trackDurationMs: track.durationMs,
    ...listeningProgress({ kind: book.kind, beforeMs: sum(book.tracks.slice(0, i)), positionMs, trackDurationMs: track.durationMs, totalDurationMs: sum(book.tracks) }),
  };
  savePlace({ bookId: book.id, trackId: track.id, positionMs, playbackRate: a.playbackRate, label });
}

function restore() {
  const a = audio();
  const p = pendingRestore;
  if (p && state.track?.id === p.trackId) {
    const durationMs = Number.isFinite(a.duration) ? a.duration * 1000 : state.track.durationMs;
    const positionMs = p.positionMs >= durationMs - 1000 ? 0 : Math.min(p.positionMs, durationMs);
    if (positionMs > 0 || a.currentTime > 1) a.currentTime = positionMs / 1000;
    a.playbackRate = p.rate;
    pendingRestore = null;
    if (p.autoplay) play();
  }
  positionState();
  emitTime();
}

// ---------- loading ----------
/** The book being opened, until its chapter is set: a second plain open of it (the player page mounting right after
 *  the Library's Resume) joins this one, adding its autoplay, instead of restarting the load and dropping that. */
let opening: { bookId: number; autoplay: boolean } | null = null;

/** Plays once the loaded chapter is ready (now, when its saved position is already restored). */
function playWhenReady() {
  if (pendingRestore) pendingRestore.autoplay = true;
  else play();
}

/** Where the learner is in a book (or one of its chapters): the server's place or the phone's own, whichever is newer. */
async function placeIn(bookId: number, trackId?: number): Promise<PlaybackProgress | null> {
  const r = await Promise.race([
    api<{ progress: PlaybackProgress | null }>(`/api/listen/progress?bookId=${bookId}${trackId ? `&trackId=${trackId}` : ""}`).catch(() => null),
    new Promise<null>((ok) => setTimeout(() => ok(null), 5_000)),
  ]);
  return latestPlace(r?.ok ? r.body.progress : null, { bookId, trackId });
}

/** Opens a book (no-op when it is already the loaded or loading one and nothing else is asked). Without a track: where
 *  the learner left off in this book, else its first chapter. `atMs` seeks there (a deep link), without autoplay unless asked. */
export async function openBook(bookId: number, o: { trackId?: number; atMs?: number; autoplay?: boolean } = {}) {
  const plain = o.trackId === undefined && o.atMs === undefined;
  if (plain && opening?.bookId === bookId) {
    if (o.autoplay) opening.autoplay = true;
    return;
  }
  if (plain && !opening && state.book?.id === bookId) {
    if (o.autoplay) playWhenReady();
    return;
  }
  const token = ++loadToken;
  const mine = { bookId, autoplay: Boolean(o.autoplay) };
  opening = mine;
  set({ loading: true, error: null });
  const [b, progress] = await Promise.all([D.apiKept<{ book: Book }>(`/api/listen/books/${bookId}`).catch(() => null), placeIn(bookId, o.trackId)]);
  if (token !== loadToken) return;
  opening = null;
  if (!b?.ok) return set({ loading: false, error: b?.body.error ?? (navigator.onLine ? "Could not load the book" : "No signal, and this book isn't downloaded") });
  const book = b.body.book;
  const track = book.tracks.find((t) => t.id === (o.trackId ?? progress?.trackId)) ?? book.tracks[0];
  // The place in what was playing is saved while it still has its own book: under the new one it would be the wrong place.
  saveProgress(true);
  if (!track) el?.pause();
  if (!track) return set({ loading: false, playing: false, book, track: null, error: "This book has no chapters yet" });
  const own = progress && progress.trackId === track.id ? progress : null;
  set({ book, track: null });
  await setTrack(track, { positionMs: o.atMs ?? own?.positionMs ?? 0, rate: own?.playbackRate ?? state.rate, autoplay: mine.autoplay }, token);
}

async function setTrack(track: Track, o: { positionMs: number; rate: number; autoplay: boolean }, token = ++loadToken) {
  const a = audio();
  dropGuest();
  if (state.track && !pendingRestore) saveProgress(true);
  a.pause();
  set({ track, transcript: null, loading: true, loop: null });
  pendingRestore = { trackId: track.id, positionMs: o.positionMs, rate: o.rate, autoplay: o.autoplay };
  mediaMetadata();
  const local = D.readyUrl(track.id) ?? (D.mayBeLocal(track.id) ? await D.localUrl(track.id).catch(() => null) : null);
  if (token !== loadToken) return;
  loadSound(local, pendingRestore);
  D.releaseUrls([track.id]);
  if (local) void D.refresh(track.id);
  const r = await D.transcriptOf(track.id).catch(() => null);
  if (token !== loadToken) return;
  set({ transcript: r?.ok ? r.body : { trackId: track.id, sentences: [], highlights: [], translations: {}, known: [], furigana: {} }, loading: false, error: r?.ok ? null : "Could not load the transcript" });
  emitTime();
}

/** Points the player at the current chapter's sound (`local`: from the phone) and carries on from a place in it. */
function loadSound(local: string | null, o: { positionMs: number; rate: number; autoplay: boolean }) {
  const a = audio();
  const id = state.track!.id;
  pendingRestore = { trackId: id, positionMs: o.positionMs, rate: o.rate, autoplay: o.autoplay };
  lastMs = o.positionMs;
  a.defaultPlaybackRate = o.rate;
  set({ rate: o.rate }); // the element starts at this speed, so no ratechange tells the speed button
  a.src = local ?? `/api/listen/audio/${id}`;
  a.load();
  // A chapter from its start plays at once: a locked iPhone lets the next chapter begin only while this one's end is
  // still being handled, not after a wait for its first bytes.
  if (o.autoplay && !held && o.positionMs === 0) void a.play().catch(() => undefined);
}

let readying = 0;
function readyNext() {
  const { book, track } = state;
  const next = book && track ? book.tracks[book.tracks.findIndex((t) => t.id === track.id) + 1] : undefined;
  if (!next || readying === next.id || D.readyUrl(next.id) || !D.isDownloaded(next.id)) return;
  readying = next.id;
  void D.localUrl(next.id).catch(() => null).finally(() => (readying = 0));
}

export async function stepTrack(delta: number, autoplay: boolean) {
  const { book, track } = state;
  if (!book || !track) return;
  const i = book.tracks.findIndex((t) => t.id === track.id) + delta;
  if (i < 0 || i >= book.tracks.length) return;
  opening = null;
  await setTrack(book.tracks[i], { positionMs: 0, rate: audio().playbackRate, autoplay });
}

export async function chooseTrack(trackId: number) {
  const t = state.book?.tracks.find((x) => x.id === trackId);
  if (!t || t.id === state.track?.id) return;
  // Its own load token: opening another book (or chapter) while this one's position is fetched wins over it.
  const token = ++loadToken;
  opening = null;
  const p = await placeIn(state.book!.id, t.id);
  if (token !== loadToken) return;
  await setTrack(t, { positionMs: p?.positionMs ?? 0, rate: audio().playbackRate, autoplay: true }, token);
}

/** Signed out: stop and forget the book (nothing plays on the sign-in screen, and the next session starts clean). */
export function closeListening() {
  dropGuest();
  loadToken++;
  opening = null;
  pendingRestore = null;
  recToken++;
  clearTimeout(autoStop);
  if (recorder && recorder.state !== "inactive") recorder.stop();
  stopStream();
  if (el) {
    el.pause();
    el.removeAttribute("src");
    el.load();
  }
  if ("mediaSession" in navigator) {
    navigator.mediaSession.metadata = null;
    navigator.mediaSession.playbackState = "none";
  }
  set({ book: null, track: null, transcript: null, loading: false, error: null, playing: false, loop: null, rec: "idle", countdown: null, toast: null, guest: null });
  emitTime();
}

// ---------- passive listening ----------
/** Hands the player to `g`. The book is put away with its place saved. */
export function takeOver(g: Guest) {
  const a = audio();
  saveProgress(true);
  heard?.beforeSeek();
  loadToken++;
  opening = null;
  pendingRestore = null;
  a.pause();
  guest = g;
  set({ book: null, track: null, transcript: null, loading: false, error: null, loop: null });
  setupMediaSession();
}
/** Plays a file for the guest, from `fromMs`. From 0 it starts at once, as a locked iPhone needs. */
export function guestPlay(g: Guest, src: string, o: { title: string; line: string; coverUrl: string | null; fromMs?: number }) {
  if (guest !== g) return;
  const a = audio();
  lastMs = o.fromMs ?? 0;
  a.defaultPlaybackRate = 1;
  a.src = src;
  a.load();
  set({ rate: 1, guest: { title: o.title, line: o.line } });
  if (lastMs) a.addEventListener("loadedmetadata", () => (a.currentTime = (o.fromMs ?? 0) / 1000), { once: true });
  if (!held) void a.play().catch(() => undefined);
  if ("mediaSession" in navigator && typeof MediaMetadata !== "undefined")
    navigator.mediaSession.metadata = new MediaMetadata({ title: o.title, artist: o.line, album: "Tango", artwork: [{ src: o.coverUrl ?? "/apple-touch-icon.png" }] });
}
/** Before the guest moves on: what was heard up to here is still the old part's. */
export const guestMark = () => heard?.beforeSeek();
/** The guest is done: the player is empty and quiet. */
export function leaveGuest(g: Guest) {
  if (guest !== g) return;
  dropGuest();
  el!.removeAttribute("src");
  el!.load();
  if ("mediaSession" in navigator) navigator.mediaSession.metadata = null;
}
function dropGuest() {
  if (!guest) return;
  heard?.beforeSeek(); // the last seconds, while they are still the guest's
  el?.pause();
  const g = guest;
  guest = null;
  lastMs = 0;
  set({ guest: null });
  setupMediaSession();
  g.left();
}

// ---------- transport ----------
/** On while a page with its own sound is open (flashcards, a shadow session, a Watch video): those hide the mini-player,
 *  so the book stops there, and nothing (a chapter still loading, the lock screen, headphones, the browser on coming
 *  back to the tab) may start it. Turning it off does not play: the book waits for a tap on Play. */
let held = false;
export function hold(on: boolean) {
  held = on;
  if (!on) return;
  if (opening) opening.autoplay = false;
  if (pendingRestore) pendingRestore.autoplay = false;
  el?.pause();
}
export function play() {
  if (held) return;
  const a = audio();
  if (a.error && guest) return guest.again(lastMs);
  if (a.error && state.track) return loadSound(D.readyUrl(state.track.id), { positionMs: pendingRestore?.positionMs ?? lastMs, rate: state.rate, autoplay: true });
  void a.play().catch(() => undefined);
}
export function pause() {
  // Still loading: it must not start by itself once it is ready.
  if (pendingRestore) pendingRestore.autoplay = false;
  audio().pause();
}
export const toggle = () => (audio().paused || audio().error ? play() : pause());
export function seek(ms: number, andPlay = false) {
  moveTo(ms);
  emitTime();
  positionState();
  if (andPlay) play();
}
export function seekSentence(i: number, andPlay = true) {
  const s = state.transcript?.sentences[i];
  if (!s) return;
  if (state.loop !== null && state.loop !== i) set({ loop: i });
  seek(s.startMs, andPlay);
}
export function stepSentence(delta: number) {
  const { sentence } = positionAt(currentMs());
  const n = state.transcript?.sentences.length ?? 0;
  const i = Math.min(n - 1, Math.max(0, (sentence < 0 ? 0 : sentence) + delta));
  seekSentence(i, !audio().paused);
}
export const replaySentence = () => {
  const { sentence } = positionAt(currentMs());
  seekSentence(Math.max(0, sentence), true);
};
export function toggleLoop() {
  const { sentence } = positionAt(currentMs());
  const on = state.loop === null;
  set({ loop: on ? Math.max(0, sentence) : null });
  toast(on ? "Looping this sentence" : "Loop off");
}
export function cycleRate() {
  const i = RATES.indexOf(audio().playbackRate);
  audio().playbackRate = RATES[(i + 1) % RATES.length] ?? 1;
}

// ---------- marks (highlights / cards) ----------
export function setMarks(f: (m: HighlightMark[]) => HighlightMark[]) {
  if (state.transcript) set({ transcript: { ...state.transcript, highlights: f(state.transcript.highlights) } });
}
export function addKnown(word: string) {
  if (state.transcript && !state.transcript.known.includes(word)) set({ transcript: { ...state.transcript, known: [...state.transcript.known, word] } });
}
/** English that arrived for a chapter, if it is still the open one. */
export function addTranslations(trackId: number, en: Record<number, string>) {
  if (state.transcript?.trackId === trackId) set({ transcript: { ...state.transcript, translations: { ...state.transcript.translations, ...en } } });
}
/** Re-reads the chapter's marks and translations (after the Highlights tab changed some, or the agent added English). */
export async function refreshTranscript() {
  const t = state.track;
  if (!t) return;
  const r = await D.transcriptOf(t.id).catch(() => null);
  if (r?.ok && state.track?.id === t.id) set({ transcript: r.body });
}

// ---------- toast ----------
let toastTimer = 0;
export function toast(msg: string) {
  set({ toast: msg });
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => set({ toast: null }), 2200);
}

// ---------- shadowing (the earlier audiobook app's flow: hear the sentence, 3-2-1, record, auto-stop, save) ----------
let recorder: MediaRecorder | null = null;
let stream: MediaStream | null = null;
let recToken = 0;
let autoStop = 0;

function playSegment(startMs: number, endMs: number): Promise<void> {
  const a = audio();
  return new Promise((resolve) => {
    const prevLoop = state.loop;
    set({ loop: null });
    moveTo(startMs);
    const stop = () => {
      if (a.currentTime * 1000 >= endMs || a.paused) {
        a.pause();
        a.removeEventListener("timeupdate", stop);
        set({ loop: prevLoop });
        resolve();
      }
    };
    a.addEventListener("timeupdate", stop);
    void a.play().catch(() => {
      a.removeEventListener("timeupdate", stop);
      resolve();
    });
  });
}

export async function startShadow() {
  if (state.rec !== "idle") return;
  const t = state.transcript;
  const { sentence } = positionAt(currentMs());
  const s = t?.sentences[Math.max(0, sentence)];
  if (!s) return;
  const token = ++recToken;
  set({ rec: "preparing" });
  try {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") throw new Error("This browser can't record");
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    if (token !== recToken) return stopStream();
    await playSegment(s.startMs, s.endMs);
    for (let v = 3; v >= 1; v--) {
      set({ rec: "countdown", countdown: v });
      await new Promise((r) => setTimeout(r, 650));
      if (token !== recToken) return;
    }
    set({ countdown: null });
    const mimeType = SUPPORTED_SHADOWING_MIME_TYPES.find((m) => MediaRecorder.isTypeSupported(m));
    const rec = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    recorder = rec;
    const chunks: Blob[] = [];
    const started = Date.now();
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    rec.onstop = () => {
      clearTimeout(autoStop);
      stopStream();
      recorder = null;
      if (token !== recToken) return;
      const blob = new Blob(chunks, { type: rec.mimeType || chunks[0]?.type || "audio/webm" });
      if (!blob.size) {
        set({ rec: "idle" });
        return toast("Nothing was recorded");
      }
      void saveTake(s.id, blob, Date.now() - started);
    };
    rec.start(250);
    set({ rec: "recording" });
    autoStop = window.setTimeout(stopShadow, shadowingRecordingDurationMs(s.startMs, s.endMs));
  } catch (e) {
    stopStream();
    set({ rec: "idle", countdown: null });
    toast(e instanceof Error && e.name === "NotAllowedError" ? "Allow the microphone to shadow" : e instanceof Error ? e.message : "Could not start recording");
  }
}

export function stopShadow() {
  clearTimeout(autoStop);
  if (recorder && recorder.state !== "inactive") recorder.stop();
  else if (state.rec !== "saving") {
    recToken++;
    stopStream();
    set({ rec: "idle", countdown: null });
  }
}

function stopStream() {
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
}

async function saveTake(sentenceId: number, blob: Blob, durationMs: number) {
  set({ rec: "saving" });
  const form = new FormData();
  form.append("recording", blob, "take");
  form.append("sentenceId", String(sentenceId));
  form.append("durationMs", String(Math.max(1, Math.round(durationMs))));
  const r = await fetch("/api/listen/shadowing", { method: "POST", body: form }).catch(() => null);
  set({ rec: "idle" });
  const body = (await r?.json().catch(() => null)) as { recording?: ShadowingRecording; error?: string } | null;
  toast(r?.ok ? `Take ${body?.recording?.takeNumber ?? ""} saved`.replace("  ", " ") : (body?.error ?? "Could not save the take"));
}

/** Plays the sentence, then a take (the earlier audiobook app's 聴き比べ). */
export async function compareTake(take: ShadowingRecording) {
  pause();
  await playSegment(take.sentenceStartMs, take.sentenceEndMs);
  await new Promise((r) => setTimeout(r, 350));
  const a = new Audio(take.audioUrl);
  await a.play().catch(() => undefined);
}

// ---------- Media Session (lock screen) ----------
function setupMediaSession() {
  if (!("mediaSession" in navigator)) return;
  const by = (seconds: number) => seek(Math.min(el!.duration || Infinity, Math.max(0, el!.currentTime + seconds)) * 1000);
  const h: [MediaSessionAction, MediaSessionActionHandler | null][] = [
    ["play", () => play()],
    ["pause", () => pause()],
    ["seekbackward", () => by(-SKIP_SECONDS)],
    ["seekforward", () => by(SKIP_SECONDS)],
    ["seekto", (d) => d.seekTime != null && seek(d.seekTime * 1000)],
  ];
  // Passive listening: Next is what the earphones are for, and an iPhone shows it only when skip-10 is gone.
  if (guest) h.splice(2, 2, ["seekbackward", null], ["seekforward", null], ["nexttrack", () => guest?.next()], ["previoustrack", () => seek(0)]);
  else if (!IOS) h.push(["nexttrack", () => void stepTrack(1, true)], ["previoustrack", () => (el!.currentTime > 3 ? seek(0) : void stepTrack(-1, true))]);
  else h.push(["nexttrack", null], ["previoustrack", null]);
  for (const [action, fn] of h) {
    try {
      navigator.mediaSession.setActionHandler(action, fn && ((d) => held || fn(d)));
    } catch {
      /* unsupported action */
    }
  }
}

function mediaMetadata() {
  const { book, track } = state;
  if (!("mediaSession" in navigator) || !book || !track || typeof MediaMetadata === "undefined") return;
  // Track titles are often bare numbers: name the book in both lines.
  navigator.mediaSession.metadata = new MediaMetadata({
    title: `${book.title} · ${track.title}`,
    artist: book.author ? `${book.author} — ${book.title}` : book.title,
    album: book.title,
    artwork: book.coverUrl ? [{ src: book.coverUrl }] : [{ src: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
  });
}

function mediaState(s: MediaSessionPlaybackState) {
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = s;
  positionState();
}

function positionState() {
  if (!("mediaSession" in navigator) || !el || !Number.isFinite(el.duration)) return;
  try {
    navigator.mediaSession.setPositionState({ duration: el.duration, playbackRate: el.playbackRate, position: Math.min(el.currentTime, el.duration) });
  } catch {
    /* unsupported */
  }
}

/** The player URL for what is loaded now. */
export const nowUrl = () => (state.book ? playerUrl(state.book.id) : "/listen");
