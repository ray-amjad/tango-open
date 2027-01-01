import { ulid } from "ulid";
import { MAX_SPANS_PER_POST, SpanRecorder, type HeardSource, type HeardSpan } from "@/lib/heard";
import { tx } from "./idb";

// The heartbeat: while a recording really plays, what was heard is written on the phone every few seconds and then sent.
// It stays on the phone until the server has it, so a walk without signal, or the app being killed, loses at most the
// last few seconds. The server keeps one row per span id, so sending twice adds nothing (src/server/heard.ts).

const BEAT_MS = 5_000;
/** Spans not yet written to the phone's storage. */
let fresh = new Map<string, HeardSpan>();
let lastBeat = 0;
let sending: Promise<void> | null = null;

async function store() {
  if (!fresh.size) return;
  const batch = fresh;
  fresh = new Map();
  try {
    await tx("heard", "readwrite", (s) => batch.forEach((x) => s.put(x)));
  } catch {
    // Storage refused (private browsing, full): keep them in memory; they go out with the next send.
    batch.forEach((x, id) => fresh.has(id) || fresh.set(id, x));
  }
}

const waiting = async (): Promise<HeardSpan[]> => {
  const kept = (await tx<HeardSpan[]>("heard", "readonly", (s) => s.getAll(null, MAX_SPANS_PER_POST)).catch(() => undefined)) ?? [];
  const byId = new Map(kept.map((s) => [s.id, s]));
  fresh.forEach((s, id) => byId.set(id, s));
  return [...byId.values()].slice(0, MAX_SPANS_PER_POST);
};

/** Forgets what the server confirmed, unless that span has grown since it was sent. */
async function settle(sent: HeardSpan[]) {
  for (const s of sent) if (fresh.get(s.id)?.toMs === s.toMs) fresh.delete(s.id);
  await tx("heard", "readwrite", (st) => {
    for (const s of sent) {
      const r = st.get(s.id) as IDBRequest<HeardSpan | undefined>;
      r.onsuccess = () => r.result && r.result.toMs <= s.toMs && st.delete(s.id);
    }
  }).catch(() => undefined);
}

async function sendAll() {
  await store();
  for (;;) {
    const spans = await waiting();
    if (!spans.length || !navigator.onLine) return;
    const res = await fetch("/api/heard", {
      method: "POST",
      keepalive: true,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ spans, sentAt: Date.now() }),
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
    if (!res?.ok) return; // no signal, or signed out: they wait on the phone
    await settle(spans);
    if (spans.length < MAX_SPANS_PER_POST) return;
  }
}

/** Sends what waits on the phone. One send at a time; a call during one waits for it. */
export const sendHeard = (): Promise<void> => (sending ??= sendAll().catch(() => undefined).finally(() => (sending = null)));

const recorder = new SpanRecorder(ulid, (span, closed) => {
  fresh.set(span.id, span);
  const now = Date.now();
  if (!closed && now - lastBeat < BEAT_MS) return;
  lastBeat = now;
  void sendHeard();
});

let owner: HTMLMediaElement | null = null;

/** Records what `el` plays. `source` says what that is right now, or null when it is not to be recorded (still
 *  loading). Returns what to call just before moving the position, plus `off` to stop. */
export function recordHeard(el: HTMLMediaElement, source: () => (HeardSource & { offsetMs?: number }) | null) {
  /** Where the recording itself stands: a passive part is a file of its own that starts `offsetMs` into its chapter. */
  const pos = () => el.currentTime * 1000 + (source()?.offsetMs ?? 0);
  const tick = () => {
    const src = source();
    if (!src || el.paused || el.seeking || el.ended || el.muted) return;
    owner = el;
    const { offsetMs = 0, ...what } = src;
    recorder.tick(what, el.currentTime * 1000 + offsetMs, el.playbackRate, Date.now());
  };
  /** Playback stops here: the position is still the one that was heard. */
  const stop = () => {
    if (owner !== el) return;
    owner = null;
    if (source() && !el.seeking) recorder.stop(pos(), Date.now());
    else recorder.stop();
  };
  /** The position already moved (a seek nobody announced): close at the last reading. */
  const moved = () => {
    if (owner !== el) return;
    owner = null;
    recorder.stop();
  };
  const on: [string, () => void][] = [["playing", tick], ["timeupdate", tick], ["ratechange", tick], ["pause", stop], ["ended", stop], ["seeking", moved], ["emptied", moved]];
  on.forEach(([e, f]) => el.addEventListener(e, f));
  return {
    beforeSeek: stop,
    off: () => {
      stop();
      on.forEach(([e, f]) => el.removeEventListener(e, f));
    },
  };
}

/** Once, at start: send what an earlier walk or a killed app left behind, and again whenever the signal returns. */
export function startHeard() {
  void sendHeard();
  addEventListener("online", () => void sendHeard());
  document.addEventListener("visibilitychange", () => void sendHeard());
  addEventListener("pagehide", () => void sendHeard());
}
