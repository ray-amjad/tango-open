import { MEDIA_PATH } from "@/lib/contract";
import type { QItem } from "./types";

/** Cards after the one on screen whose front and back are kept loaded. */
const AHEAD = 5;
/** Audio files kept in memory: the window (up to 2 per card) plus a few just left behind, still safe to play. */
const KEEP = 2 * (AHEAD + 1) + 4;

// Keeps the card on screen and the next AHEAD cards ready: their audio is held in memory as blob: URLs, which the
// <audio> element plays at once (iOS Safari's media player does not reliably reuse a fetch() in the HTTP cache), and
// their pictures (the front's and any /m/ image in the back's HTML) are decoded. The card on screen goes first, its
// back before anything else, then each next card front then back. Two downloads at a time.
const audio = new Map<string, string | null>(); // /m/ URL → blob: URL, null while it downloads
const order: string[] = []; // audio URLs, oldest first
const todo: string[] = [];
let active = 0;
const warmed = new Set<string>();
const pictures: HTMLImageElement[] = [];
const IMG = new RegExp(`<img\\b[^>]*?\\bsrc="(${MEDIA_PATH}[^"]+)"`, "g");

/** The URL to give <audio>: the in-memory copy when it has downloaded, else the network one. */
export const local = (url: string) => audio.get(url) || url;

/** `items`: the card on screen first, then the cards queued after it. */
export function preload(items: Pick<QItem, "note">[]) {
  const want: string[] = [];
  for (const [i, { note: n }] of items.slice(0, AHEAD + 1).entries()) {
    // The card on screen has already started its sentence (from memory or the network): only its back is fetched,
    // and first. A copy of the sentence already held stays held, for Replay.
    const s = n.sentenceAudioUrl;
    const urls = i === 0 ? [n.explanationAudioUrl, s && audio.has(s) ? s : null] : [s, n.explanationAudioUrl];
    want.push(...urls.filter((u): u is string => !!u));
    for (const src of [n.pictureUrl, ...[...`${n.explanationHtml}${n.englishHtml}`.matchAll(IMG)].map((m) => m[1])]) {
      if (!src || warmed.has(src)) continue;
      warmed.add(src);
      const img = new Image();
      img.decoding = "async";
      img.src = src;
      // Keep a few references so the decoded image is not collected before it is shown.
      pictures.push(img);
      if (pictures.length > 24) pictures.shift();
    }
  }
  todo.splice(0, todo.length, ...want.filter((u) => !audio.has(u)));
  // Forget the oldest copies outside the window, leaving the last few so a sound just started is not cut off.
  for (let i = 0; order.length > KEEP && i < order.length; ) {
    const url = order[i];
    const blob = audio.get(url);
    if (want.includes(url) || blob === null) i++;
    else {
      order.splice(i, 1);
      audio.delete(url);
      if (blob) URL.revokeObjectURL(blob);
    }
  }
  pump();
}

function pump() {
  while (active < 2 && todo.length) {
    const url = todo.shift()!;
    if (audio.has(url)) continue;
    audio.set(url, null);
    order.push(url);
    active++;
    fetch(url)
      .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))))
      .then((b) => (audio.has(url) ? audio.set(url, URL.createObjectURL(b)) : undefined))
      .catch(() => {
        // Plays from the network instead; tried again when it is next wanted.
        audio.delete(url);
        order.splice(order.indexOf(url), 1);
      })
      .finally(() => {
        active--;
        pump();
      });
  }
}

/** One <audio> element for the whole session: iOS only lets an element play without a gesture once a gesture has
 *  played it. Plays a list of URLs in sequence. */
export class Player {
  readonly el = new Audio();
  private queue: string[] = [];
  playing: string | null = null;
  needsTap = false;
  /** Set when the reviewer unmounts: a late play() (a save or a fetch that lands after Back) must stay silent. */
  private disposed = false;

  constructor(private onChange: () => void) {
    this.el.preload = "auto";
    this.el.addEventListener("ended", this.next);
  }

  play(urls: (string | null | undefined)[]) {
    if (this.disposed) return;
    this.el.pause();
    this.queue = urls.filter((u): u is string => !!u);
    this.next();
  }

  stop() {
    this.queue = [];
    this.el.pause();
    this.set(null);
  }

  readonly next = () => {
    const url = this.disposed ? undefined : this.queue.shift();
    if (!url) return this.set(null);
    this.el.src = local(url);
    this.set(url);
    this.el.play().catch((e: DOMException) => {
      if (e.name === "NotAllowedError") {
        this.queue.unshift(url);
        this.needsTap = true;
      }
      if (this.playing === url) this.set(null);
    });
  };

  dispose() {
    this.disposed = true;
    this.stop();
    this.el.removeEventListener("ended", this.next);
    // Drop the source too: iOS can keep a paused element's session alive and resume it from the lock screen.
    this.el.removeAttribute("src");
    this.el.load();
  }

  private set(url: string | null) {
    this.playing = url;
    this.onChange();
  }
}
