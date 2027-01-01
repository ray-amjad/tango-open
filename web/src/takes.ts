import { useEffect, useState } from "preact/hooks";
import { api } from "./api";
import type { ShadowTake } from "./types";

// Taking a row off the Shadow page: it goes from the screen at once, and its audio for good only after a few seconds,
// so Undo can bring it back. Kept outside the page: leaving the page does not stop the clock.

export const UNDO_MS = 6000;
type Gone = { take: ShadowTake; state: "waiting" | "deleting" | "deleted" };
const gone = new Map<string, Gone & { timer?: ReturnType<typeof setTimeout> }>();
let failed: string | null = null;
const subs = new Set<() => void>();
const changed = () => subs.forEach((f) => f());

export const takeApi = (t: Pick<ShadowTake, "kind" | "id">) => `${t.kind === "card" ? "/api/recordings" : "/api/listen/shadowing"}/${encodeURIComponent(t.id)}`;
export const takeHref = (t: Pick<ShadowTake, "kind" | "id">) => `/shadow/${t.kind === "card" ? "take" : "book"}/${t.id}`;

export const isGone = (id: string) => gone.has(id);

export function removeTake(take: ShadowTake) {
  if (gone.has(take.id)) return;
  failed = null;
  gone.set(take.id, { take, state: "waiting", timer: setTimeout(() => void commit(take.id), UNDO_MS) });
  changed();
}

/** Brings back the last row taken off, while its audio is still there. */
export function undoRemove() {
  const g = waiting().pop();
  if (!g) return;
  clearTimeout(gone.get(g.take.id)?.timer);
  gone.delete(g.take.id);
  changed();
}

const waiting = () => [...gone.values()].filter((g) => g.state === "waiting");

async function commit(id: string, keepalive = false) {
  const g = gone.get(id);
  if (!g || g.state !== "waiting") return;
  clearTimeout(g.timer);
  g.state = "deleting";
  changed();
  const r = await api(takeApi(g.take), { method: "DELETE", keepalive }).catch(() => null);
  // 404: already gone (another tab).
  if (r?.ok || r?.status === 404) g.state = "deleted";
  else {
    gone.delete(id);
    failed = r?.body.error ?? "Couldn't delete it: no signal. The take is back in the list.";
  }
  changed();
}

/** Tango is closing or going to the background: what they took off is deleted now, not left to come back. */
export const removeNow = () => void waiting().forEach((g) => void commit(g.take.id, true));
if (typeof document !== "undefined") {
  addEventListener("pagehide", removeNow);
  document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && removeNow());
}

/** The takes taken off, the one Undo would bring back, and why the last delete failed. */
export function useRemoved() {
  const [, tick] = useState(0);
  useEffect(() => {
    const f = () => tick((n) => n + 1);
    subs.add(f);
    return () => void subs.delete(f);
  }, []);
  return { isGone, last: waiting().pop()?.take ?? null, count: waiting().length, failed, clearFailed: () => ((failed = null), changed()) };
}
