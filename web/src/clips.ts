import { useEffect, useRef, useState } from "preact/hooks";
import * as P from "./listen/player";
import { playFailure } from "./shadow";

/** One sound to play: a whole file, or `from`–`to` (ms) of a longer one. `what` names it when it can't play. */
export type Clip = { key: string; url: string; what: string; rate?: number; from?: number; to?: number };

/** Stops the player that played last: the list and an open take each have one, and only one is heard at a time. */
let hush: (() => void) | null = null;

/** Plays clips one after another on one audio element. `playing` is the key of the one playing; playing it again stops it. */
export function useClips(onFail: (message: string) => void) {
  const [playing, setPlaying] = useState<string | null>(null);
  const failRef = useRef(onFail);
  useEffect(() => void (failRef.current = onFail));
  const boxRef = useRef<{ play: (clips: Clip[]) => void; stop: () => void } | null>(null);
  useEffect(() => {
    const a = new Audio();
    a.preservesPitch = true;
    (a as unknown as { webkitPreservesPitch: boolean }).webkitPreservesPitch = true;
    let queue: Clip[] = [];
    // What the element is playing now, so a late failure from an earlier source isn't blamed on this one.
    let now: Clip | null = null;
    let frame = 0;
    const stop = () => {
      queue = [];
      now = null;
      cancelAnimationFrame(frame);
      a.pause();
      setPlaying(null);
    };
    const failed = (c: Clip, e: { name?: string; code?: number } | null) => {
      stop();
      failRef.current(e?.name === "NotAllowedError" ? playFailure(e) : `Can't play ${c.what} (${playFailure(e)})`);
    };
    // The fragment can miss: never play the chapter from its beginning.
    const place = () => {
      if (now?.from !== undefined && a.currentTime * 1000 < now.from - 400) a.currentTime = now.from / 1000;
    };
    /** Goes on at the clip's end; true when it did. */
    const atEnd = () => {
      if (now?.to === undefined || a.currentTime * 1000 < now.to) return false;
      next();
      return true;
    };
    // Frames stop it on time on screen; timeupdate also comes while the phone is locked, when frames don't.
    const watch = () => {
      if (now?.to !== undefined && !atEnd()) frame = requestAnimationFrame(watch);
    };
    const next = () => {
      cancelAnimationFrame(frame);
      const c = queue.shift();
      if (!c) return stop();
      now = c;
      a.pause();
      // The fragment starts it at the right place without a moment of the file's beginning.
      a.src = c.from === undefined ? c.url : `${c.url}#t=${(c.from / 1000).toFixed(3)}`;
      a.defaultPlaybackRate = a.playbackRate = c.rate ?? 1;
      setPlaying(c.key);
      // AbortError: a pause() or the next source took over; not a failure.
      a.play().then(watch, (e: DOMException) => e.name !== "AbortError" && now === c && failed(c, e));
    };
    // The chapter's own end can come right after atEnd() went on to the next clip: that one has not ended.
    const ended = () => a.ended && next();
    const onError = () => now && a.getAttribute("src") && failed(now, a.error);
    a.addEventListener("ended", ended);
    a.addEventListener("error", onError);
    a.addEventListener("loadedmetadata", place);
    a.addEventListener("timeupdate", atEnd);
    boxRef.current = {
      stop,
      play: (clips) => {
        const again = clips.length === 1 && now?.key === clips[0].key;
        stop();
        if (again) return;
        if (hush !== stop) hush?.();
        hush = stop;
        P.pause(); // the book in the mini-player
        queue = [...clips];
        next();
      },
    };
    return () => {
      a.removeEventListener("ended", ended);
      a.removeEventListener("error", onError);
      a.removeEventListener("loadedmetadata", place);
      a.removeEventListener("timeupdate", atEnd);
      cancelAnimationFrame(frame);
      if (hush === stop) hush = null;
      a.pause();
      a.removeAttribute("src");
      a.load();
    };
  }, []);
  // The book started again (mini-player, earphones): the take stops.
  const book = P.useListen().playing;
  useEffect(() => {
    if (book) boxRef.current?.stop();
  }, [book]);
  return { playing, play: (...clips: Clip[]) => boxRef.current?.play(clips), stop: () => boxRef.current?.stop() };
}
