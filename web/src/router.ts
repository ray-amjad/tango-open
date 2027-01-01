import { MEDIA_PATH } from "@/lib/contract";
import { useEffect, useState } from "preact/hooks";

// A history-API router: same-origin <a> clicks become pushState, and subscribers re-render.
const subs = new Set<() => void>();
const notify = () => subs.forEach((f) => f());

type Direction = "forward" | "back";

/** Depth within a mode; the mode switch and each mode's own tabs are level zero. */
function place(path: string): { mode: string; depth: number } | null {
  if (["/", "/browse", "/stats"].includes(path)) return { mode: "cards", depth: 0 };
  if (path === "/session" || /^\/review\/[^/]+$/.test(path)) return { mode: "cards", depth: 1 };
  if (path === "/shadow") return { mode: "shadow", depth: 0 };
  if (path === "/shadow/all") return { mode: "shadow", depth: 1 };
  if (/^\/shadow\/(take|book|today)\/[^/]+$/.test(path)) return { mode: "shadow", depth: 2 };
  if (["/watch", "/watch/history", "/watch/saved", "/watch/domains"].includes(path)) return { mode: "watch", depth: 0 };
  if (/^\/watch\/[^/]+$/.test(path)) return { mode: "watch", depth: 1 };
  if (/^\/watch\/[^/]+\/(quiz|done)$/.test(path)) return { mode: "watch", depth: 2 };
  if (["/listen", "/listen/passive", "/listen/highlights"].includes(path)) return { mode: "listen", depth: 0 };
  if (/^\/listen\/(book|podcast)\/[^/]+$/.test(path)) return { mode: "listen", depth: 1 };
  return null;
}

/** The page stack, independent of browser history and query parameters. */
export function slide(from: string, to: string): Direction | null {
  const a = from.split(/[?#]/, 1)[0];
  const b = to.split(/[?#]/, 1)[0];
  if (a === "/login" || b === "/login") return null;
  const note = (path: string) => /^\/notes?\/[^/]+$/.test(path);
  if (note(a) || note(b)) return note(a) === note(b) ? null : note(b) ? "forward" : "back";
  const left = place(a);
  const right = place(b);
  if (!left || !right || left.mode !== right.mode || left.depth === right.depth) return null;
  return left.depth < right.depth ? "forward" : "back";
}

let currentPath = typeof location === "undefined" ? "" : location.pathname + location.search;
let navigationId = 0;
let active: { transition: ViewTransition; cleanup: () => void } | null = null;

function stopSlide() {
  if (!active) return;
  try { active.transition.skipTransition(); } catch { /* The next navigation still wins. */ }
  active.cleanup();
  active = null;
}

/** Where each page was scrolled to when it was left: with a slide, the browser puts a page back while the old one still
 *  shows, and that place is lost. */
const places = new Map<string, number>();

function change(direction: Direction | null, scroll: boolean) {
  const back = scroll ? undefined : places.get(currentPath);
  const id = ++navigationId;
  stopSlide();
  const update = () => {
    if (scroll) window.scrollTo(0, 0);
    notify();
  };
  if (!direction || !document.startViewTransition || document.visibilityState !== "visible" || window.innerWidth > 819 || matchMedia("(prefers-reduced-motion: reduce)").matches) {
    update();
    return;
  }

  const root = document.documentElement;
  const className = `slide-${direction}`;
  const toasts = new Map<HTMLElement, string>();
  // There can be a page toast and a player toast at once. Give each a distinct name in both snapshots.
  const nameToasts = () => {
    document.querySelectorAll<HTMLElement>(".toast, .ls-toast").forEach((el, i) => {
      if (!toasts.has(el)) toasts.set(el, el.style.viewTransitionName);
      el.style.viewTransitionName = `slide-toast-${i}`;
    });
  };
  const cleanup = () => {
    root.classList.remove(className);
    toasts.forEach((name, el) => { el.style.viewTransitionName = name; });
  };
  root.classList.add(className);
  nameToasts();
  try {
    const transition = document.startViewTransition(async () => {
      if (id !== navigationId) return;
      update();
      // Preact renders in microtasks: after a timer they are all done. (Frames stand still in here.)
      await new Promise((ok) => setTimeout(ok));
      if (back !== undefined && id === navigationId) window.scrollTo(0, back);
      if (id === navigationId) nameToasts();
    });
    active = { transition, cleanup };
    void transition.ready.catch(() => {});
    void transition.finished.then(() => {
      if (active?.transition === transition) { cleanup(); active = null; }
    }, () => {
      if (active?.transition === transition) { cleanup(); active = null; }
    });
  } catch {
    cleanup();
    update();
  }
}

export function navigate(to: string, replace = false) {
  if (to === location.pathname + location.search) return;
  const from = location.pathname + location.search;
  places.set(from, window.scrollY);
  history[replace ? "replaceState" : "pushState"](null, "", to);
  currentPath = location.pathname + location.search;
  change(replace ? null : slide(from, currentPath), !replace);
}

if (typeof window !== "undefined") {
  addEventListener("popstate", (e) => {
    const next = location.pathname + location.search;
    const direction = (e as PopStateEvent).hasUAVisualTransition ? null : slide(currentPath, next);
    currentPath = next;
    change(direction, false);
  });
  document.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = (e.target as Element | null)?.closest?.("a");
    // Note HTML links carry target=_blank (sanitiser), so they open normally.
    if (!a || a.target || a.hasAttribute("download") || a.origin !== location.origin || a.pathname.startsWith(MEDIA_PATH)) return;
    e.preventDefault();
    navigate(a.pathname + a.search);
  });
}

/** Re-renders the caller on every navigation; returns the current path. */
export function usePath() {
  const [path, setPath] = useState(location.pathname);
  useEffect(() => {
    const f = () => setPath(location.pathname + location.search);
    subs.add(f);
    return () => void subs.delete(f);
  }, []);
  return path.split("?")[0];
}

/** `/review/:deck` against `/review/abc` → { deck: "abc" }; no match → null. */
export function match(pattern: string, path: string): Record<string, string> | null {
  const p = pattern.split("/");
  const s = path.split("/");
  if (p.length !== s.length) return null;
  const out: Record<string, string> = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i].startsWith(":")) out[p[i].slice(1)] = decodeURIComponent(s[i]);
    else if (p[i] !== s[i]) return null;
  }
  return out;
}
