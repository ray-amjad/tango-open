# Tango as an iPhone app

Add it to the home screen from Safari (Share → Add to Home Screen). iPhone only; nothing here is tuned for Android.
The home-screen app has its own storage: sign in once there, and download there (what Safari downloaded stays in Safari).

On phone layouts (600px wide or narrower), Tango has a five item bottom tab bar; mode sub tabs stay at the top. The bar clears the home indicator and hides while a text field is focused, and it is omitted from the full-screen review, video, book and Passive pages.

- **Locked phone.** One `<audio>` element plays the book (`web/src/listen/player.ts`). Everything that must happen while locked
  hangs off its own events, never animation frames. The lock screen shows play, pause, 10 s back and forward, title and cover.
  iPhones show either the skip-10 pair or next/previous chapter; Tango registers the skip pair there.
- **Downloads** (`web/src/listen/downloads.ts`). Audio in 2 MB pieces, the transcript and the cover, in Cache Storage
  `tango-downloads-v1`. A lost signal carries on from the last piece. A downloaded chapter plays from a `blob:` URL, not through the
  service worker: Safari can hang on audio a worker answers. If iOS discards part of a chapter it counts as not downloaded and
  downloads again. There is no Downloads tab: a mark at the top right of a cover or an episode says what is on the phone, and
  tapping it removes it (`web/src/components/Kept.tsx`). A chapter whose file changed on the server (its ETag) downloads again when next opened with signal.
- **Rows** (`web/src/swipe.ts`, `web/src/takes.ts`). A take on the Shadow page is deleted by dragging its row left. Its sound goes
  six seconds later, or when Tango goes to the background; until then Undo brings it back.
- **Place** (`web/src/listen/positions.ts`). Kept on the phone and sent with the time it happened, so an old place never
  replaces a newer one.
- **What was heard**: docs/MCP.md, "What was heard".
- **Daily reminder** (`src/server/reminder.ts`). Off until turned on in Settings from the home-screen app. A cron checks every five
  minutes and sends one push a day at the set time (in the time zone of `src/lib/time.ts`). Needs `VAPID_SECRET` on the Worker: any long random text
  (`scripts/make-secrets.mjs` makes one). Until it is there the switch says it is not set up. Changing it means turning the reminder on again.
- **Service worker** (`web/sw.js`, page side `web/src/pwa.ts`). Keeps the app's own files, serves downloaded covers, shows the
  reminder. It never answers `/api`, so it cannot get between the learner and sign-in. A kept page opens immediately without a page
  request, with its matching files; `/api/me` still decides who is signed in, and the kept HTML contains no account data.
  Each start checks `/sw.js` for a new version. If it is ready within 15 seconds and the page is visible and untouched, with
  no field focused or media playing, Tango switches and reloads once. Otherwise it offers "Update". A first visit does not reload.

## If the service worker misbehaves

1. If Settings still works: Settings → Offline app → Off. Each phone removes the worker and kept app files at its next start with signal.
2. If the kept page is broken, deploy a fixed version from the server. Browser update checks fetch `/sw.js` outside the worker;
   close every Tango window and reopen. If the replacement was just installed, close and reopen once more to activate it.
   If the page cannot run its update code, deploy a `TANGO_SW=off` build with `TANGO_SW=off pnpm run deploy`: its worker
   skips waiting, removes itself and the kept app files,
   and the next open loads the page from the server. The server-side off build works even when Settings cannot open.

Downloads and listening not yet sent survive both.
