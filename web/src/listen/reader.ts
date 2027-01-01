import { useEffect, useRef, useState } from "preact/hooks";
import type { TranscriptResponse } from "@/lib/listen";
import { api } from "../api";
import * as P from "./player";

// How 聴く shows a transcript, for books and podcasts alike: furigana (on until switched off) and an English line under
// each sentence (off until switched on). English that is not there yet is asked for as its lines come near the screen,
// so only what the learner reads with English on is ever translated.

export interface ReaderSettings {
  english: boolean;
  furigana: boolean;
}
const KEY = "tango.listen.reader";
export function loadReader(raw: string | null = readKey()): ReaderSettings {
  let v: { english?: unknown; furigana?: unknown } = {};
  try {
    v = (JSON.parse(raw ?? "{}") as typeof v | null) ?? {};
  } catch {
    /* an edited or broken value: the defaults */
  }
  return { english: v.english === true, furigana: v.furigana !== false };
}
function readKey(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}
export function useReader(): [ReaderSettings, (p: Partial<ReaderSettings>) => void] {
  const [s, setS] = useState(loadReader);
  return [
    s,
    (p) => {
      const next = { ...s, ...p };
      setS(next);
      try {
        localStorage.setItem(KEY, JSON.stringify(next));
      } catch {
        /* private mode: lasts this visit */
      }
    },
  ];
}

/** Sentences asked for at once: small enough that the first English shows within a few seconds. */
export const BLOCK = 20;

/** Fetches the English of blocks of sentences, two at a time, each block once (again only after it failed and is asked
 *  for anew). Kept outside React so that it is tested by itself. */
export function englishLoader(send: (trackId: number, from: number, count: number) => Promise<void>, changed: () => void) {
  const status = new Map<string, "waiting" | "failed">();
  const queue: { trackId: number; block: number }[] = [];
  let busy = 0;
  let token = 0;
  const key = (trackId: number, block: number) => `${trackId}:${block}`;
  const next = () => {
    while (busy < 2 && queue.length) {
      const q = queue.shift()!;
      const mine = token;
      busy++;
      void send(q.trackId, q.block * BLOCK, BLOCK)
        .then(() => mine === token && status.delete(key(q.trackId, q.block)), () => mine === token && status.set(key(q.trackId, q.block), "failed"))
        .finally(() => {
          busy--;
          changed();
          next();
        });
    }
  };
  return {
    want(trackId: number, sentence: number, retry = false) {
      const block = Math.floor(sentence / BLOCK);
      const k = key(trackId, block);
      if (status.get(k) === "waiting" || (status.get(k) === "failed" && !retry)) return;
      status.set(k, "waiting");
      queue.push({ trackId, block });
      changed();
      next();
    },
    status: (trackId: number, sentence: number) => status.get(key(trackId, Math.floor(sentence / BLOCK))) ?? null,
    /** Another chapter, or English switched off: what has not been sent yet no longer is. */
    drop() {
      queue.length = 0;
      status.clear();
      token++;
    },
  };
}

async function fetchEnglish(trackId: number, from: number, count: number) {
  const r = await api<{ translations: Record<number, string> }>(`/api/listen/tracks/${trackId}/translate`, { json: { from, count } }).catch(() => null);
  if (!r?.ok) {
    P.toast(r?.body.error ?? "No signal: the English can't load");
    throw new Error("no English");
  }
  P.addTranslations(trackId, r.body.translations);
}

/** The English lines of the open transcript. `peek` asks for one sentence's (two taps on it). */
export function useEnglish(t: TranscriptResponse | null, on: boolean, root: () => HTMLElement | null) {
  const [, tick] = useState(0);
  const loader = useRef<ReturnType<typeof englishLoader> | null>(null);
  loader.current ??= englishLoader(fetchEnglish, () => tick((n) => n + 1));
  const l = loader.current;
  const trackId = t?.trackId;
  const latestRef = useRef(t);
  useEffect(() => {
    latestRef.current = t;
  }, [t]);
  useEffect(() => () => l.drop(), [l, trackId, on]);
  useEffect(() => {
    const el = root();
    if (!on || !el || trackId === undefined || typeof IntersectionObserver === "undefined") return;
    const seen = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const s = latestRef.current?.sentences[Number((e.target as HTMLElement).dataset.s)];
          if (e.isIntersecting && s && latestRef.current!.translations[s.index] === undefined) l.want(trackId, s.index);
        }
      },
      { rootMargin: "60% 0px" },
    );
    el.querySelectorAll(".ls-row").forEach((r) => seen.observe(r));
    return () => seen.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `root` only reads the DOM node; rows change with the sentences
  }, [on, trackId, t?.sentences, l]);
  return {
    peek: (index: number) => {
      if (t && t.translations[index] === undefined) l.want(t.trackId, index, true);
    },
    status: (index: number) => (t ? l.status(t.trackId, index) : null),
  };
}
