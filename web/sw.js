// Tango's service worker, built to /sw.js (web/vite.config.mts fills in the constants).
//
// It does three things: keeps the app's own files so it opens without signal, serves the covers of downloaded books,
// and shows the daily reminder. It never touches /api (sign-in, reviews, audio): those requests go to the network as if
// it were not there, and downloaded audio is played by the page itself (web/src/listen/downloads.ts).
//
// Open from the kept, version-matched page and files; the page checks /sw.js for updates on each start.
// Off switches: Settings → Offline app, or a build with TANGO_SW=off, whose worker removes itself and its files.
const FILES = __FILES__;
const OFF = __OFF__;
const PAGE = __PAGE__;
const VERSION = PAGE.join();
const SHELL = "tango-shell-" + __HASH__;

const dropShells = async (keep) => {
  for (const k of await caches.keys()) if (k.startsWith("tango-shell-") && k !== keep) await caches.delete(k);
};

self.addEventListener("install", (e) => {
  if (OFF) return void self.skipWaiting();
  e.waitUntil(
    (async () => {
      const c = await caches.open(SHELL);
      const page = await fetch("/", { cache: "no-store" });
      const html = await page.clone().text();
      // Mid-deploy the page can still be the other version: fail, and the browser tries again later.
      if (!page.ok || !PAGE.every((f) => html.includes(f))) throw new Error("page and worker are different versions");
      await c.put("/", page);
      await c.addAll(FILES);
      // A file that is not there yet mid-deploy is answered with the page itself (200): never keep that as a script.
      for (const f of PAGE) if ((await c.match(f))?.headers.get("content-type")?.includes("text/html")) throw new Error(`${f} is not there yet`);
      if (!self.registration.active) await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    (async () => {
      await dropShells(OFF ? null : SHELL);
      if (OFF) return void (await self.registration.unregister());
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("message", (e) => {
  if (e.data === "skip") void self.skipWaiting();
  if (e.data === "version") e.ports[0]?.postMessage(VERSION);
});

async function page(req) {
  const kept = await caches.match("/", { cacheName: SHELL });
  return kept ?? fetch(req);
}

if (!OFF)
  self.addEventListener("fetch", (e) => {
    const req = e.request;
    const url = new URL(req.url);
    if (req.method !== "GET" || url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;
    if (req.mode === "navigate" && !url.pathname.startsWith("/m/")) e.respondWith(page(req));
    else if (FILES.includes(url.pathname)) e.respondWith(caches.match(url.pathname, { cacheName: SHELL }).then((r) => r ?? fetch(req)));
    else if (url.pathname.startsWith("/m/covers/")) e.respondWith(caches.match(url.pathname, { cacheName: "tango-downloads-v1" }).then((r) => r ?? fetch(req)));
  });

// The one notification: the daily reminder. The push has no text of its own; it is read here, signed in as the learner.
self.addEventListener("push", (e) => {
  e.waitUntil(
    (async () => {
      let say = { title: "Tango", body: "Time for today's Japanese" };
      try {
        const r = await fetch("/api/reminder/text", { signal: AbortSignal.timeout(5000) });
        if (r.ok) say = await r.json();
      } catch {
        // No signal or signed out: the plain words above.
      }
      await self.registration.showNotification(say.title, { body: say.body, icon: "/apple-touch-icon.png", tag: "reminder" });
    })(),
  );
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(
    (async () => {
      const [open] = await self.clients.matchAll({ type: "window" });
      if (open) await open.focus();
      else await self.clients.openWindow("/");
    })(),
  );
});
