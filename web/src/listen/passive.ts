import { useEffect, useState } from "preact/hooks";
import { HEARD_SHARE, sourceOf, type PassiveStop, type PassiveToday } from "@/lib/passive";
import { api } from "../api";
import { sendHeard } from "../heard";
import * as P from "./player";

// Passive listening on the phone: the road (a list of parts the server puts in order), played one after another through
// the app's one audio element (player.ts `takeOver`). It never ends by itself. Each part is a file of its own, and the
// next one is fetched while this one plays, so a locked iPhone can start it the moment this one ends.

export type RoadStop = PassiveStop & {
  /** Unique on the road: a part can come round twice on a long walk. */
  key: number;
  state: "ahead" | "now" | "heard" | "skipped";
  startedAt?: number;
};
export type Road = {
  phase: "before" | "walk" | "after";
  stops: RoadStop[];
  /** The stop playing (walk). */
  at: number;
  loading: boolean;
  error: string | null;
  today: PassiveToday | null;
};

const EMPTY: Road = { phase: "before", stops: [], at: 0, loading: false, error: null, today: null };
/** Ask for more when fewer than this are ahead. */
const LOW = 5;
/** Fetch the next part this long before this one ends. */
const READY_MS = 180_000;
/** Parts in a row that may fail to load before it stops. */
const MAX_FAILS = 3;

let road: Road = EMPTY;
const subs = new Set<() => void>();
const set = (p: Partial<Road>) => {
  road = { ...road, ...p };
  subs.forEach((f) => f());
};
export const getRoad = () => road;
export function useRoad(): Road {
  const [, tick] = useState(0);
  useEffect(() => {
    const f = () => tick((n) => n + 1);
    subs.add(f);
    return () => void subs.delete(f);
  }, []);
  return road;
}

export const lengthOf = (s: PassiveStop) => s.toMs - s.fromMs;
const ahead = () => road.stops.filter((s) => s.state === "ahead");
let keys = 0;
let asking: Promise<void> | null = null;
/** Goes up when a road is thrown away or its walk ends: an answer still on its way then adds nothing. */
let trip = 0;
/** Taken off this road with ×: the server may not know yet when it is asked for more. */
let out = new Set<number>();

/** Puts more stops at the end of the road. */
function more(): Promise<void> {
  const mine = trip;
  return (asking ??= (async () => {
    const q = new URLSearchParams({ exclude: [...out, ...road.stops.map((s) => s.id)].join(",") });
    road.stops.slice(-3).forEach((s) => q.append("before", `${sourceOf(s)}${s.old ? "!" : ""}`));
    const r = await api<{ stops: PassiveStop[] }>(`/api/passive/next?${q}`).catch(() => null);
    if (mine !== trip) return;
    if (r?.ok) set({ error: null, stops: [...road.stops, ...r.body.stops.filter((s) => !out.has(s.id)).map((s) => ({ ...s, key: ++keys, state: "ahead" as const }))] });
    else if (!road.stops.length) set({ error: r?.body.error ?? "Could not reach Tango" });
  })().finally(() => (asking = null)));
}

/** Opening the page: a fresh road, unless a walk is on. */
export async function openRoad() {
  if (road.phase !== "before" || road.loading) return;
  trip++;
  out = new Set();
  set({ stops: [], loading: true, error: null });
  await asking;
  await more();
  set({ loading: false });
}

const skipOnServer = (id: number) => api(`/api/passive/parts/${id}/skip`, { method: "POST", keepalive: true }).catch(() => null);

/** × before leaving: not today. The server knows that before it is asked for more. */
export async function takeOut(key: number) {
  const s = road.stops.find((x) => x.key === key);
  if (!s || s.state !== "ahead") return;
  out.add(s.id);
  set({ stops: road.stops.filter((x) => x.key !== key) });
  await skipOnServer(s.id);
  await asking;
  if (ahead().length < LOW) void more();
}

// ---------- the sound ----------
const file = (id: number) => `/api/passive/audio/${id}`;
let ready: { id: number; url: string } | null = null;
let playingUrl: string | null = null;
let fetching = 0;
let fails = 0;
/** The seconds of the part playing now that really played, wherever they jumped. */
let played = new Set<number>();
let lastMs = 0;
function note(ms: number) {
  if (ms >= lastMs && ms - lastMs < 5_000) for (let s = Math.floor(lastMs / 1000); s < Math.floor(ms / 1000); s++) played.add(s);
  lastMs = ms;
}
const heardEnough = () => {
  const s = now();
  note(P.currentMs());
  return Boolean(s) && played.size * 1000 >= HEARD_SHARE * Math.min(lengthOf(s), Math.floor(lengthOf(s) / 1000) * 1000);
};

async function getReady() {
  const next = ahead()[0];
  if (!next || ready?.id === next.id || fetching === next.id) return;
  fetching = next.id;
  const blob = await fetch(file(next.id)).then((r) => (r.ok ? r.blob() : null)).catch(() => null);
  if (fetching !== next.id) return;
  fetching = 0;
  if (!blob || road.phase !== "walk") return;
  if (ready) URL.revokeObjectURL(ready.url);
  ready = { id: next.id, url: URL.createObjectURL(blob) };
}

function playStop(i: number) {
  const s = road.stops[i];
  const old = playingUrl;
  played = new Set();
  lastMs = 0;
  playingUrl = ready?.id === s.id ? ready.url : null;
  if (playingUrl) ready = null;
  set({ at: i, stops: road.stops.map((x, k) => (k === i ? { ...x, state: "now", startedAt: Date.now() } : x)) });
  P.guestPlay(guest, playingUrl ?? file(s.id), { title: s.title, line: s.partTitle, coverUrl: s.coverUrl });
  if (old) URL.revokeObjectURL(old);
  if (ahead().length < LOW) void more();
}

/** On to the next stop, at once: this runs inside `ended`, or a press on Next. */
function goOn(as: "heard" | "skipped") {
  set({ stops: road.stops.map((s, k) => (k === road.at ? { ...s, state: as } : s)) });
  let i = road.stops.findIndex((s) => s.state === "ahead");
  if (i < 0) {
    // Run out (no signal for long, or Next faster than answers come): this walk goes round again, what was heard first.
    const heard = road.stops.filter((s) => s.state === "heard");
    const again = heard.length ? heard : road.stops;
    i = road.stops.length;
    set({ stops: [...road.stops, ...again.map((s) => ({ ...s, key: ++keys, state: "ahead" as const, startedAt: undefined }))] });
  }
  playStop(i);
}

const now = () => road.stops[road.at];
const guest: P.Guest = {
  heard() {
    const s = now();
    // The soft sound after the part is not listening.
    if (road.phase !== "walk" || !s || P.currentMs() > lengthOf(s)) return null;
    return { kind: s.kind, item: s.item, part: s.part, passive: s.id, offsetMs: s.fromMs };
  },
  ended() {
    fails = 0;
    goOn("heard");
  },
  next() {
    P.guestMark();
    const s = now();
    if (heardEnough()) return goOn("heard");
    void skipOnServer(s.id);
    goOn("skipped");
  },
  time(ms) {
    note(ms);
    if (ms > 0) fails = 0;
    if (lengthOf(now()) - ms < READY_MS) void getReady();
  },
  failed(ms) {
    // A part whose recording is gone never starts: carry on with the next. In the middle, or without signal, it waits.
    if (ms === 0 && navigator.onLine && ++fails < MAX_FAILS) return goOn("skipped");
    P.pause();
    P.toast(navigator.onLine ? "The sound stopped loading. Tap play to try again" : "No signal. Tap play when it is back");
  },
  again(ms) {
    const s = now();
    P.guestPlay(guest, file(s.id), { title: s.title, line: s.partTitle, coverUrl: s.coverUrl, fromMs: ms });
  },
  left() {
    if (road.phase === "walk") void showAfter();
  },
};

/** The one press. */
export function start() {
  const i = road.stops.findIndex((s) => s.state === "ahead");
  if (i < 0) return;
  fails = 0;
  P.takeOver(guest);
  set({ phase: "walk" });
  playStop(i);
}
export const next = () => guest.next();
export const finish = () => P.leaveGuest(guest);

/** After the walk: what was heard, once the server has it all. */
async function showAfter() {
  const done = heardEnough();
  set({ phase: "after", today: null, stops: road.stops.filter((x) => x.startedAt).map((x) => (x.state === "now" ? { ...x, state: done ? "heard" : "ahead" } : x)) });
  trip++;
  fetching = 0;
  for (const u of [ready?.url, playingUrl]) if (u) URL.revokeObjectURL(u);
  ready = playingUrl = null;
  await sendHeard();
  await sendHeard(); // the first may have joined a send that began before the last seconds
  const r = await api<PassiveToday>("/api/passive/today").catch(() => null);
  if (r?.ok && road.phase === "after") set({ today: r.body });
}
export function closeRoad() {
  set({ ...EMPTY });
  void openRoad();
}
