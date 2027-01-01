import { useEffect, useState } from "preact/hooks";
import type { Book, TranscriptResponse } from "@/lib/listen";
import { api, type Res } from "../api";

// Audiobook chapters kept on the phone (audio, transcript, cover), so a weak signal never stops one.
//
// The audio is stored in 2 MB pieces: a download that loses its signal carries on where it stopped, and never holds a
// whole chapter in memory. A downloaded chapter plays from a blob: URL made from those pieces, not through the service
// worker: Safari can hang on audio a service worker answers, and a locked phone may stop the worker mid-chapter.

export const CACHE = "tango-downloads-v1";
const PIECE = 2 * 1024 * 1024;
const pieceKey = (trackId: number, n: number) => `/offline/audio/${trackId}/${n}`;
const trackKey = (trackId: number) => `/offline/track/${trackId}`;
const jsonKey = (path: string) => `/offline/json${path}`;

/** Kept beside the pieces. `done` false: wanted, still downloading. */
interface Kept {
  trackId: number;
  bookId: number;
  bookTitle: string;
  title: string;
  coverUrl: string | null;
  size: number;
  etag: string | null;
  done: boolean;
}
export interface Download extends Kept {
  got: number;
  /** Why it stopped, in words for the screen; null while it runs or waits its turn. */
  problem: string | null;
}

let all = new Map<number, Download>();
const subs = new Set<() => void>();
const changed = () => {
  all = new Map(all);
  subs.forEach((f) => f());
};
export function useDownloads(): Map<number, Download> {
  const [, tick] = useState(0);
  useEffect(() => {
    const f = () => tick((n) => n + 1);
    subs.add(f);
    f();
    return () => void subs.delete(f);
  }, []);
  return all;
}
export const isDownloaded = (trackId: number) => all.get(trackId)?.done ?? false;

let listed = false;
/** False only when it surely is not on the phone (right after opening Tango, the list is still being read). */
export const mayBeLocal = (trackId: number) => !listed || isDownloaded(trackId);

const supported = typeof caches !== "undefined";
const cache = () => caches.open(CACHE);
const putJson = async (key: string, v: unknown) => (await cache()).put(key, new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } }));
const getJson = async <T>(key: string): Promise<T | null> => (supported ? (((await (await cache()).match(key))?.json() as Promise<T>) ?? null) : null);
const kept = ({ got: _g, problem: _p, ...k }: Download): Kept => k;
const pieces = (size: number) => Math.ceil(size / PIECE);

/** Resolves once the list of downloads has been read from the phone. */
export const ready: Promise<void> = (async () => {
  if (!supported) return;
  const c = await cache();
  const have = new Map<number, number>();
  const found: Kept[] = [];
  for (const r of await c.keys()) {
    const p = new URL(r.url).pathname;
    const piece = /^\/offline\/audio\/(\d+)\//.exec(p);
    if (piece) have.set(Number(piece[1]), (have.get(Number(piece[1])) ?? 0) + 1);
    else if (p.startsWith("/offline/track/")) found.push((await (await c.match(r))!.json()) as Kept);
  }
  for (const k of found) all.set(k.trackId, { ...k, got: k.done ? k.size : Math.min(k.size, (have.get(k.trackId) ?? 0) * PIECE), problem: null });
  for (const id of have.keys()) if (!all.has(id)) await dropPieces(id); // left by a removal cut short
  changed();
})()
  .catch(() => undefined)
  .finally(() => (listed = true));

// ---------- saved answers ----------
/** A GET whose last good answer is kept on the phone: with no signal (or a very slow one) the kept one is used. */
export async function apiKept<T>(path: string, keep: () => boolean = () => true): Promise<Res<T>> {
  const saved = await getJson<T>(jsonKey(path)).catch(() => null);
  const live = api<T>(path).then((r) => {
    if (r.ok && supported && keep()) void putJson(jsonKey(path), r.body).catch(() => undefined);
    return r;
  });
  if (!saved) return live;
  const mine = (): Res<T> => ({ status: 200, ok: true, body: saved as Res<T>["body"] });
  const slow = new Promise<Res<T>>((ok) => setTimeout(() => ok(mine()), 4_000));
  return Promise.race([live.then((r) => (r.status >= 500 ? mine() : r), mine), slow]);
}
const transcriptPath = (trackId: number) => `/api/listen/tracks/${trackId}/transcript`;
export const transcriptOf = async (trackId: number) => (await ready, apiKept<TranscriptResponse>(transcriptPath(trackId), () => all.has(trackId)));

// ---------- playing ----------
const urls = new Map<number, string>();
/** The blob: URL of a chapter made ready before, at once (a locked phone starts the next chapter with it). */
export const readyUrl = (trackId: number) => urls.get(trackId) ?? null;

/** Makes a downloaded chapter playable without signal; null when it is not (whole) on the phone. */
export async function localUrl(trackId: number): Promise<string | null> {
  await ready;
  const d = all.get(trackId);
  if (!d?.done) return null;
  const had = urls.get(trackId);
  if (had) return had;
  const c = await cache();
  const parts = await Promise.all(Array.from({ length: pieces(d.size) }, async (_, n) => (await c.match(pieceKey(trackId, n)))?.blob()));
  const size = parts.reduce((n, p) => n + (p?.size ?? 0), 0);
  if (size !== d.size) {
    // iOS threw part of it away: it counts as not downloaded, and downloads again.
    all.set(trackId, { ...d, done: false, got: 0 });
    changed();
    await putJson(trackKey(trackId), kept(all.get(trackId)!));
    void run();
    return null;
  }
  const url = URL.createObjectURL(new Blob(parts as Blob[], { type: "audio/mpeg" }));
  urls.set(trackId, url);
  return url;
}
/** Lets go of the chapters no longer near the one playing (their files stay on the phone). */
export function releaseUrls(keep: (number | undefined)[]) {
  for (const [id, u] of urls)
    if (!keep.includes(id)) {
      URL.revokeObjectURL(u);
      urls.delete(id);
    }
}

// ---------- downloading ----------
let running: Promise<void> | null = null;
let stopTrack: AbortController | null = null;
let current = 0;

export async function download(book: Book, trackIds: number[]) {
  await ready;
  if (!supported) return;
  void navigator.storage?.persist?.().catch(() => false);
  void putJson(jsonKey(`/api/listen/books/${book.id}`), { book }).catch(() => undefined);
  void apiKept("/api/listen/books").catch(() => undefined); // the Library, for opening Tango without signal
  for (const t of book.tracks) {
    if (!trackIds.includes(t.id) || all.get(t.id)?.done) continue;
    const d: Download = { trackId: t.id, bookId: book.id, bookTitle: book.title, title: t.title, coverUrl: book.coverUrl, size: t.sizeBytes, etag: all.get(t.id)?.etag ?? null, done: false, got: all.get(t.id)?.got ?? 0, problem: null };
    all.set(t.id, d);
    await putJson(trackKey(t.id), kept(d)).catch(() => undefined);
  }
  changed();
  void run();
}

class Refused extends Error {}
const NO_SPACE = "Not enough space on this iPhone";

/** Works through the wanted chapters one at a time. Losing the signal leaves them wanted: `run` is called again when it returns. */
export const run = (): Promise<void> =>
  (running ??= (async () => {
    for (;;) {
      const next = [...all.values()].find((d) => !d.done && !d.problem);
      if (!next || !navigator.onLine) return;
      try {
        current = next.trackId;
        stopTrack = new AbortController();
        await fetchTrack(next.trackId, stopTrack.signal);
      } catch (e) {
        if (stopTrack?.signal.aborted) continue;
        const d = all.get(next.trackId);
        if (!d) continue;
        if (e instanceof Refused || (e instanceof DOMException && e.name === "QuotaExceededError")) {
          all.set(d.trackId, { ...d, problem: e instanceof Refused ? e.message : NO_SPACE });
          changed();
          continue;
        }
        return; // no signal: tried again later
      }
    }
  })().finally(() => (running = null)));

const step = (id: number, p: Partial<Download>) => {
  const d = all.get(id);
  if (!d) return;
  all.set(id, { ...d, ...p });
  changed();
};

async function fetchTrack(id: number, signal: AbortSignal) {
  const c = await cache();
  const d0 = all.get(id)!;
  const tr = await api<TranscriptResponse>(transcriptPath(id));
  if (!tr.ok) throw tr.status === 404 ? new Refused("This chapter is no longer in the library") : new Error("transcript");
  await putJson(jsonKey(transcriptPath(id)), tr.body);
  if (d0.coverUrl && !(await c.match(d0.coverUrl))) {
    const r = await fetch(d0.coverUrl, { signal }).catch(() => null);
    if (r?.ok) await c.put(d0.coverUrl, r);
  }
  for (let n = 0; n === 0 || n < pieces(all.get(id)?.size ?? 0); n++) {
    signal.throwIfAborted();
    const { size, etag } = all.get(id)!;
    const want = Math.min(PIECE, size - n * PIECE);
    if (etag && (await c.match(pieceKey(id, n)))) {
      step(id, { got: Math.min(size, (n + 1) * PIECE) });
      continue;
    }
    const r = await fetch(`/api/listen/audio/${id}`, { headers: { range: `bytes=${n * PIECE}-${(n + 1) * PIECE - 1}` }, cache: "no-store", signal });
    if (r.status === 404) throw new Refused("This chapter is no longer in the library");
    if (r.status !== 206) throw new Error(`audio ${r.status}`);
    const total = Number(/\/(\d+)$/.exec(r.headers.get("content-range") ?? "")?.[1]);
    const tag = r.headers.get("etag");
    if (!total || total !== size || tag !== etag) {
      // First piece, or the file changed on the server: note the real size and version, and start from the beginning.
      if (etag) await dropPieces(id);
      step(id, { size: total, etag: tag, got: 0 });
      await putJson(trackKey(id), kept(all.get(id)!));
      if (n > 0) {
        n = -1;
        continue;
      }
    }
    const buf = await r.arrayBuffer();
    if (buf.byteLength !== Math.min(PIECE, total - n * PIECE) || (total === size && buf.byteLength !== want)) throw new Error("short piece");
    signal.throwIfAborted();
    await c.put(pieceKey(id, n), new Response(buf));
    step(id, { got: Math.min(total, (n + 1) * PIECE) });
  }
  signal.throwIfAborted();
  await putJson(trackKey(id), { ...kept(all.get(id)!), done: true });
  if (signal.aborted) return void (await c.delete(trackKey(id)));
  step(id, { done: true, got: all.get(id)!.size });
}

async function dropPieces(id: number) {
  const c = await cache();
  await Promise.all((await c.keys()).filter((r) => new URL(r.url).pathname.startsWith(`/offline/audio/${id}/`)).map((r) => c.delete(r)));
}

export async function retry(trackId: number) {
  step(trackId, { problem: null });
  await run();
}

/** Takes chapters off the phone (downloaded, or still downloading). What the learner listened to and their place stay. */
export async function remove(trackIds: number[]) {
  const c = await cache();
  for (const id of trackIds) {
    const d = all.get(id);
    all.delete(id);
    if (current === id) stopTrack?.abort();
    await c.delete(trackKey(id));
    await dropPieces(id);
    await c.delete(jsonKey(transcriptPath(id)));
    if (d && ![...all.values()].some((x) => x.bookId === d.bookId)) {
      await c.delete(jsonKey(`/api/listen/books/${d.bookId}`));
      if (d.coverUrl) await c.delete(d.coverUrl);
    }
  }
  changed();
}

/** Signing out: nothing of the library stays on the phone. */
export async function clearDownloads() {
  stopTrack?.abort();
  all.clear();
  changed();
  if (supported) await caches.delete(CACHE);
}

/** With signal, checks a downloaded chapter is still the server's file; a replaced one downloads again. */
export async function refresh(trackId: number) {
  const d = all.get(trackId);
  if (!d?.done || !navigator.onLine) return;
  const r = await fetch(`/api/listen/audio/${trackId}`, { method: "HEAD", cache: "no-store" }).catch(() => null);
  const tag = r?.ok ? r.headers.get("etag") : null;
  if (!tag || tag === d.etag || !all.get(trackId)?.done) return;
  await dropPieces(trackId);
  step(trackId, { done: false, etag: null, got: 0 });
  await putJson(trackKey(trackId), kept(all.get(trackId)!));
  void run();
}

export async function space(): Promise<{ used: number; free: number | null }> {
  await ready;
  const used = [...all.values()].reduce((n, d) => n + d.got, 0);
  const e = await navigator.storage?.estimate?.().catch(() => null);
  return { used, free: e?.quota ? Math.max(0, e.quota - (e.usage ?? 0)) : null };
}

export function startDownloads() {
  void ready.then(run);
  addEventListener("online", () => void run());
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && void run());
  setInterval(() => void run(), 30_000);
}
