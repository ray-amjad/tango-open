import { useEffect, useState } from "preact/hooks";

// The service worker's page side: registering it, offering a new version, and switching it off (web/sw.js).

/** Opened from the home screen, not in a Safari tab. */
export const onHomeScreen = () => matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;

const CHECK_EVERY_MS = 10 * 60_000;
const AUTO_WINDOW_MS = 15_000;
const AUTO_MARK = "tango.autoUpdated";
const started = Date.now();
const hadController = "serviceWorker" in navigator && !!navigator.serviceWorker.controller;
let touched = false;
for (const type of ["pointerdown", "keydown", "wheel", "touchstart", "touchmove", "touchend"])
  document.addEventListener(type, () => { touched = true; }, { capture: true, passive: true });
let autoAllowed = false;
try {
  if ((performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type !== "reload") sessionStorage.removeItem(AUTO_MARK);
  autoAllowed = sessionStorage.getItem(AUTO_MARK) !== "1";
} catch { /* Without storage, offer the button instead of risking another automatic reload. */ }
let waiting: ServiceWorker | null = null;
let reloading = false;
let reloadTimer: ReturnType<typeof setTimeout> | null = null;
let lastCheck = 0;
const subs = new Set<() => void>();
const offer = (w: ServiceWorker | null) => {
  waiting = w;
  subs.forEach((f) => f());
};

/** The files this page runs, in the order the worker lists its own. */
const running = () =>
  [...document.querySelectorAll<HTMLScriptElement | HTMLLinkElement>("script[src], link[rel=stylesheet][href]")]
    .map((e) => new URL("src" in e ? e.src : e.href).pathname)
    .filter((p) => p.startsWith("/assets/"))
    .sort()
    .join();
const versionOf = (w: ServiceWorker) =>
  new Promise<string>((ok) => {
    const c = new MessageChannel();
    c.port1.onmessage = (e) => ok(String(e.data));
    w.postMessage("version", [c.port2]);
    setTimeout(() => ok(""), 3000);
  });

const idle = () =>
  !touched && document.visibilityState === "visible" &&
  !document.activeElement?.closest("input, textarea, select, [contenteditable]:not([contenteditable=false])") &&
  ![...document.querySelectorAll<HTMLMediaElement>("audio, video")].some((m) => !m.paused && !m.ended) &&
  navigator.mediaSession?.playbackState !== "playing";

/** `byItself`: they may have started using the page before the new worker is in charge. Then no reload: the bar offers it,
 *  and this page runs on with the files it has already loaded. */
let ready = false;
function reloadNow(byItself: boolean) {
  reloading = false;
  if (reloadTimer) clearTimeout(reloadTimer);
  if (!byItself || idle()) return location.reload();
  ready = true;
  subs.forEach((f) => f());
}
let itself = false;
function switchTo(w: ServiceWorker, byItself = false) {
  if (reloading) return;
  reloading = true;
  itself = byItself;
  offer(null);
  w.postMessage("skip");
  reloadTimer = setTimeout(() => {
    if (reloading) reloadNow(itself);
  }, 3000);
}

async function found(w: ServiceWorker) {
  // Compare the files in the page actually running, which may be the old kept page.
  const version = await versionOf(w);
  if (w.state === "redundant" || reloading) return;
  if (!version) return offer(w);
  if (version === running()) return w.postMessage("skip");
  if (hadController && autoAllowed && Date.now() - started <= AUTO_WINDOW_MS && idle()) {
    try { sessionStorage.setItem(AUTO_MARK, "1"); }
    catch { offer(w); return; }
    autoAllowed = false;
    switchTo(w, true);
    return;
  }
  offer(w);
}

export async function startPwa() {
  if (!("serviceWorker" in navigator) || import.meta.env.DEV) return;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!reloading) return;
    reloadNow(itself);
  });
  // Keep the worker script out of the HTTP cache when checking for a new build.
  const reg = await navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" }).catch(() => null);
  if (!reg) return;
  lastCheck = Date.now();
  const watched = new WeakSet<ServiceWorker>();
  const watch = (w: ServiceWorker | null) => {
    if (!w || watched.has(w)) return;
    watched.add(w);
    const changed = () => {
      if (w.state === "installed" && reg.active) void found(w);
      if (w.state === "redundant" && reg.waiting) void found(reg.waiting);
    };
    w.addEventListener("statechange", changed);
    changed();
  };
  reg.addEventListener("updatefound", () => {
    watch(reg.installing);
  });
  watch(reg.installing);
  // Re-registering an unchanged script can skip the fetch. Check explicitly, then consider an older waiting worker.
  // This lets a newer deploy replace a worker left waiting from the previous start.
  let checkTimer: ReturnType<typeof setTimeout> | null = null;
  const checked = reg.active ? reg.update().catch(() => undefined) : Promise.resolve();
  void Promise.race([checked, new Promise<void>((ok) => { checkTimer = setTimeout(ok, AUTO_WINDOW_MS); })]).then(() => {
    if (checkTimer) clearTimeout(checkTimer);
    if (!reg.installing && reg.waiting) void found(reg.waiting);
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || Date.now() - lastCheck < CHECK_EVERY_MS) return;
    lastCheck = Date.now();
    void reg.update().catch(() => undefined);
  });
}

/** The off switch: removes the worker and the kept app files. Downloads and unsent listening stay. */
export async function stopPwa() {
  if (!("serviceWorker" in navigator)) return;
  for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
  for (const k of await caches.keys()) if (k.startsWith("tango-shell-")) await caches.delete(k);
  offer(null);
}

/** `apply` is null while this is the newest version. */
export function useUpdate(): { apply: (() => void) | null } {
  const [, tick] = useState(0);
  useEffect(() => {
    const f = () => tick((n) => n + 1);
    subs.add(f);
    f();
    return () => void subs.delete(f);
  }, []);
  return {
    apply: ready
      ? () => location.reload()
      : waiting
      ? () => { if (waiting) switchTo(waiting); }
      : null,
  };
}

// ---------- the daily reminder's permission ----------
export const canRemind = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

const registration = () => Promise.race([navigator.serviceWorker.ready, new Promise<null>((ok) => setTimeout(() => ok(null), 5000))]);
export async function pushAddress(): Promise<string | null> {
  if (!canRemind()) return null;
  return (await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription())?.endpoint ?? null;
}
/** Asks for permission (from a tap) and returns this phone's push address, or words for why not. */
export async function askForPush(publicKey: string): Promise<{ endpoint: string } | { why: string }> {
  if ((await Notification.requestPermission()) !== "granted") return { why: "Notifications are off for Tango. Turn them on in iPhone Settings → Notifications → Tango." };
  const reg = await registration();
  if (!reg) return { why: "Turn on the offline app first" };
  try {
    const old = await reg.pushManager.getSubscription();
    if (old) await old.unsubscribe();
    const key = Uint8Array.from(atob(publicKey.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
    const asked = reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    // Apple's push service can leave this unanswered: say so instead of leaving the switch stuck, and drop an address
    // that comes after all, since the server never heard of it.
    const sub = await Promise.race([asked, new Promise<null>((ok) => setTimeout(() => ok(null), 20_000))]);
    if (sub) return { endpoint: sub.endpoint };
    void asked.then((late) => late.unsubscribe()).catch(() => undefined);
    return { why: "Apple's notification service did not answer. Try again." };
  } catch {
    return { why: "This phone would not turn on notifications. Try again." };
  }
}
export async function dropPush() {
  await (await (await navigator.serviceWorker?.getRegistration())?.pushManager?.getSubscription())?.unsubscribe();
}
