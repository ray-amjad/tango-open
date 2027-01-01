import type { ShadowToday, ShadowTodayItem } from "@/lib/contract";
import { api } from "./api";
import type { Echo, EchoTake } from "./echo";
import type { UploadResult } from "./shadow";

let cached: ShadowToday | null = null;
let loadedAt = 0;
const optimistic = new Map<number, Set<number>>();
const listeners = new Set<(day: ShadowToday) => void>();
export const todaySnapshot = () => cached;
export const todayAge = () => Date.now() - loadedAt;
export function watchToday(listener: (day: ShadowToday) => void) {
  listeners.add(listener);
  if (cached) listener(cached);
  return () => { listeners.delete(listener); };
}
export async function loadToday(): Promise<ShadowToday> {
  const r = await api<ShadowToday>("/api/shadow/today");
  if (!r.ok) throw new Error(r.body.error ?? "Could not load today.");
  const done = optimistic.get(r.body.day);
  cached = done ? { ...r.body, items: r.body.items.map((it) => done.has(it.id) ? { ...it, done: true } : it) } : r.body;
  loadedAt = Date.now();
  return cached;
}
export function markTodayDone(id: number) {
  if (cached) {
    const done = optimistic.get(cached.day) ?? new Set<number>();
    done.add(id);
    optimistic.set(cached.day, done);
    cached = { ...cached, items: cached.items.map((it) => it.id === id ? { ...it, done: true } : it) };
    listeners.forEach((f) => f(cached!));
  }
}
export async function tickToday(id: number, tries = 1) {
  markTodayDone(id);
  for (let n = 0; n < tries; n++) {
    const r = await api(`/api/shadow/today/${id}`, { method: "PUT", json: { done: true } }).catch(() => null);
    if (r?.ok) return;
  }
}

// A take whose upload failed, also after its screen was left: kept while Tango is open, sent again when there is signal,
// when Tango comes back, or on Retry.
const unsaved = new Map<EchoTake, Echo>();
const unsavedListeners = new Set<() => void>();
const unsavedChanged = () => unsavedListeners.forEach((f) => f());
export const unsavedCount = () => unsaved.size;
export const keepUnsaved = (take: EchoTake, echo: Echo) => { unsaved.set(take, echo); unsavedChanged(); };
export const dropUnsaved = (take: EchoTake) => { if (unsaved.delete(take)) unsavedChanged(); };
export const retryUnsaved = () => unsaved.forEach((echo, take) => echo.retry(take));
export function watchUnsaved(f: () => void) {
  unsavedListeners.add(f);
  return () => void unsavedListeners.delete(f);
}
if (typeof window !== "undefined" && typeof document !== "undefined") {
  window.addEventListener("online", retryUnsaved);
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && retryUnsaved());
  window.addEventListener("beforeunload", (e) => unsaved.size && e.preventDefault());
}

/** Focus groups follow first appearance. Ungrouped sentences are last. */
export function todayGroups(items: ShadowTodayItem[]) {
  const groups = new Map<string, ShadowTodayItem[]>();
  const rest: ShadowTodayItem[] = [];
  for (const item of items.filter((it) => it.kind !== "video")) {
    const focus = item.focus?.trim();
    if (!focus) rest.push(item);
    else groups.set(focus, [...(groups.get(focus) ?? []), item]);
  }
  return [...[...groups].map(([heading, rows]) => ({ heading, rows })), ...(rest.length ? [{ heading: groups.size ? "More for today" : "", rows: rest }] : [])];
}
export const shownToday = (items: ShadowTodayItem[]) => todayGroups(items).flatMap((g) => g.rows);
export const firstOpenToday = (items: ShadowTodayItem[]) => shownToday(items).find((it) => !it.done) ?? null;
export function coachNote(day: ShadowToday): string | null {
  return day.note || (day.last?.takes.some((t) => t.status === "not_reviewed") ? "Feedback on your last recordings comes later." : null);
}
export function lastLabel(daysAgo: number, now = new Date()): string {
  if (daysAgo === 1) return "Yesterday's recordings";
  const day = new Date(now.getTime() - 4 * 3_600_000); // Tango's day begins at 04:00
  day.setDate(day.getDate() - daysAgo);
  return `${day.toLocaleDateString("en-US", { weekday: "long" })}'s recordings`;
}

/** Book takes use Listen's existing multipart endpoint. */
export async function uploadBookTake(blob: Blob, sentenceId: number, durationMs: number): Promise<UploadResult> {
  const form = new FormData();
  form.append("recording", blob, "take");
  form.append("sentenceId", String(sentenceId));
  form.append("durationMs", String(Math.max(1, Math.round(durationMs))));
  const r = await fetch("/api/listen/shadowing", { method: "POST", body: form }).catch(() => null);
  const body = await r?.json().catch(() => null) as { recording?: { id: string }; error?: string } | null;
  return r?.ok && body?.recording ? { ok: true, id: body.recording.id } : { ok: false, status: r?.status ?? null, error: body?.error };
}
