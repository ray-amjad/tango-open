import { baseType, type RECORDING_MODES, type RecordingSource } from "@/lib/contract";

type RecordingMode = (typeof RECORDING_MODES)[number];

// Shadow takes, shared by the reviewer's inline Shadow (echo.ts) and the Shadow tab (pages/Recordings.tsx): which
// container to record in, waveform bars, playback errors in words, and the upload to /api/recordings. Takes are kept
// in R2 by the worker (src/server/recordings.ts); Claude reviews them over MCP. Nothing here touches scheduling.

export { baseType };
/** In order of preference: Chrome/Firefox/Android record webm/opus, Safari mp4/aac. In this list's containers only: the server accepts RECORDING_EXT's (src/lib/contract.ts). */
export const MIME_CANDIDATES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4;codecs=mp4a.40.2", "audio/mp4", "audio/ogg;codecs=opus"];

/**
 * Safari 26 (and so every iOS browser) says it records webm/opus, but an <audio> element there can't play the
 * MediaRecorder's webm back. Its own format, mp4/aac, plays everywhere, so Apple WebKit takes mp4 first.
 */
export function pickMime(isSupported: (t: string) => boolean, preferMp4 = false): string | null {
  const order = preferMp4 ? [...MIME_CANDIDATES.filter((t) => baseType(t) === "audio/mp4"), ...MIME_CANDIDATES.filter((t) => baseType(t) !== "audio/mp4")] : MIME_CANDIDATES;
  return order.find((t) => isSupported(t)) ?? null;
}

/** Safari on the Mac, and every browser on iOS/iPadOS (all WebKit; Chrome there says CriOS, not Chrome). */
export const isAppleWebKit = (ua: string) => /AppleWebKit/.test(ua) && !/Chrome|Chromium|Android/.test(ua);

/** The recorder's MIME type in this browser, or null when it can't record here (no MediaRecorder, no mic API, http). */
export function recorderMime(): string | null {
  const MR = typeof MediaRecorder === "undefined" ? null : MediaRecorder;
  if (!MR || typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) return null;
  return pickMime((t) => MR.isTypeSupported(t), isAppleWebKit(navigator.userAgent));
}

/** Why an audio element couldn't play, in words for a toast. */
export function playFailure(e: { name?: string; code?: number } | null | undefined): string {
  if (e?.name === "NotAllowedError") return "Playback blocked: tap play again";
  if (e?.name === "NotSupportedError" || e?.code === 4) return "format not supported";
  if (e?.code === 3) return "the file couldn't be decoded";
  if (e?.code === 2) return "network error";
  return "playback failed";
}

/** Why the mic didn't open, in words: getUserMedia's rejection name. */
export function micFailure(name: string | undefined): string {
  return name === "NotAllowedError" || name === "SecurityError" ? "Microphone blocked: allow it for this site in the browser's settings." : `No microphone${name ? ` (${name})` : ""}`;
}

/** `n` bars, each the loudest sample of its slice, scaled so the loudest bar is 1. */
export function peaks(samples: Float32Array, n: number): number[] {
  const out = new Array<number>(n).fill(0);
  if (!samples.length) return out;
  const size = samples.length / n;
  for (let i = 0; i < n; i++) {
    let m = 0;
    for (let j = Math.floor(i * size), end = Math.min(samples.length, Math.floor((i + 1) * size)); j < end; j++) m = Math.max(m, Math.abs(samples[j]));
    out[i] = m;
  }
  const top = Math.max(...out);
  return top ? out.map((v) => v / top) : out;
}

/** Folds a live level trace (one value per frame) into at most `n` bars, scaled so the loudest bar is 1. */
export function foldLevels(levels: number[], n: number): number[] {
  if (levels.length > n) return peaks(Float32Array.from(levels), n);
  const top = Math.max(0, ...levels);
  return top ? levels.map((v) => v / top) : levels.slice();
}

/** A take's metadata, as POST /api/recordings reads it from the query (src/server/recordings.ts, UploadMeta). */
export type TakeMeta = { noteId: string; durationMs: number; take: number; speed: number; mode: RecordingMode; source: RecordingSource };
export type UploadResult = { ok: true; id: string } | { ok: false; status: number | null; error?: string };

/** Uploads one take: the raw audio as the body, its MIME type as Content-Type. status null: offline. */
export async function uploadTake(blob: Blob, m: TakeMeta): Promise<UploadResult> {
  const q = new URLSearchParams({ note_id: m.noteId, duration_ms: String(Math.round(m.durationMs)), take: String(m.take), speed: String(m.speed), mode: m.mode, source: m.source });
  const res = await fetch(`/api/recordings?${q}`, { method: "POST", headers: { "content-type": baseType(blob.type) }, body: blob }).catch(() => null);
  if (!res) return { ok: false, status: null };
  const body = (await res.json().catch(() => null)) as { recording?: { id: string }; error?: string } | null;
  if (res.ok && body?.recording) return { ok: true, id: body.recording.id };
  return { ok: false, status: res.status, error: body?.error };
}

/** A 4xx (but not 401/408/429) will not get better by sending the take again. */
export const permanentFailure = (status: number | null) => status !== null && status >= 400 && status < 500 && ![401, 408, 429].includes(status);

/** Where an old Shadow URL lands now that Shadow is the history of takes: /recordings → /shadow, /recordings/<id> →
 *  /shadow/take/<id>, and every old session page (/shadow/revisit, /shadow/go, /shadow/<deck>) → /shadow. null: not an
 *  old Shadow URL. */
export function shadowHistoryPath(path: string): string | null {
  const take = /^\/recordings\/([^/]+)\/?$/.exec(path);
  if (take) return `/shadow/take/${take[1]}`;
  // Listen once had its own Shadowing tab.
  if (/^\/(recordings|listen\/shadowing)\/?$/.test(path)) return "/shadow";
  if (/^\/shadow\/(?!take\/|book\/|all\/?$|today\/)[^/]+\/?$/.test(path)) return "/shadow";
  return null;
}

/**
 * Where the Shadow take page goes once the open take is deleted: another take of the same card, the next older one
 * (else the next newer one), or null when the card has none left (back to /shadow). `takes` is the card's takes,
 * newest first, as GET /api/recordings/:id returns them; the list of every card's takes plays no part.
 */
export function nextTakeAfterDelete(takes: readonly { id: string }[], gone: string): string | null {
  const i = takes.findIndex((t) => t.id === gone);
  const rest = takes.filter((t) => t.id !== gone);
  if (!rest.length) return null;
  if (i < 0) return rest[0].id;
  return (takes[i + 1] ?? takes[i - 1]).id;
}
