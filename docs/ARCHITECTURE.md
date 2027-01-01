# How Tango works

One Cloudflare Worker, one D1 database (`tango`), two R2 buckets (`tango-media`, `tango-audiobooks`), a static Preact app, and an MCP endpoint
that an AI agent uses to fill it. One learner, one password.

```
 browser / iPhone app ──/api, /m──▶ Worker (Hono) ──▶ D1 (Drizzle)
 agent ── MCP at /api/mcp ───────▶        │     └──▶ R2: audio, pictures, videos, takes
 pipeline scripts ── MCP ────────▶        └──▶ AI Gateway: Claude or Workers AI (explanations)
```

The heavy AI work (choosing words, writing explanations, transcribing, cutting clips) happens outside the Worker, in the agent and the
scripts under `pipeline/` and `.claude/skills/`. The Worker itself only asks a model for short answers while the learner is looking: what a
word means here, explain this line.

## Data model

The schema is `src/db/schema.ts`; the migrations are in `drizzle/`. The core:

- `notes`: the word, reading, sentence, explanation, English, media keys, pitch, tags. Soft-deleted only.
- `cards`: one scheduling state per note: type, queue, due day or time, interval, stability, difficulty, reps, lapses, flag.
- `reviews`: every answer, with the card's state before and after. Nothing rewrites or deletes history, except undoing the last answer.
  The browser makes the id, so a repeated send is harmless.
- `decks` and `deck_configs`: daily limits, learning steps, retention, FSRS parameters.
- `media`: one row per R2 object under `media/`, with a reference count.
- `settings`, `sessions`, `login_attempts` (ten tries per 15 minutes), `mcp_log` (every write over MCP).

Watch has `videos`, `video_cards`, `quiz_items`, `quiz_answers`, `mine_requests` and `video_lines`. Listen has `books`, `tracks`, `sentences` and
`words` (made by `drizzle/0016_audiobooks.sql` and read with raw SQL), podcasts, and `listen_*` for covers, translations and cards.
`heard_spans` records what was really played.

**Day number:** `floor((now - crt_ms) / 1 day)`, where `crt_ms` is some past 04:00 in the learner's time zone. So a day starts at 04:00. The offset is fixed
(`src/lib/time.ts`, Japan unless changed), without daylight saving.

**HTML** in notes is cleaned whenever it is written (`sanitize-html` in the Worker, `nh3` in the importer). Pictures load only from `/m/`. The app
runs under a strict Content-Security-Policy with no inline script.

## Scheduling

`src/lib/fsrs.ts` and `src/lib/scheduler.ts`. The aim is to give the same intervals as Anki, so that a collection can move over without a jump.

- FSRS-6 as in fsrs-rs, including 32-bit arithmetic in the same order, same-day reviews and the personal decay parameter. `ts-fsrs` is only a
  cross-check in the tests.
- Anki's rules around it: elapsed days by the learner's day numbers, Good at least a day longer than Hard and Easy longer than Good, learning
  steps of 1 and 10 minutes, a relearning step of 10, cards shown up to 20 minutes early when nothing else is left.
- Anki's fuzz, with its own random generator and seed, so imported cards get the very same number of days.
- Anki's load balancer is not copied.
- **Order:** learning cards that are due, then reviews and new cards mixed, then learning cards due soon. Each deck has its own daily limits.
- **Held cards:** a card whose note has text in `ai_instructions` is left out of the queue, with its schedule untouched, until the note is dealt with.
- **Undo** restores the state saved with the answer. It is refused if the card changed in the meantime.

`pnpm test:parity` compares the results with Anki's own for an exported collection (`import/README.md`).

## Reviewing

The next card has to be there at once, on a phone, on a train:

- `GET /api/review/queue` gives the next cards in order, with their notes and button intervals. The app keeps about eight and loads their sound and pictures ahead.
- An answer shows the next card immediately and is sent in the background, one at a time, repeated until it gets through. Each reply brings a
  fresh queue, which is merged in (`web/src/queue.ts`).
- One audio element plays everything, since iPhones only allow sound that began with a tap.

## Pitch accent

Stored per note as `{reading, morae, accents, source}`. The accent is the mora after which the voice drops: 0 flat (平板, blue), 1 (頭高, red), the last mora
(尾高, green), anything between (中高, orange). `pitch_dict` is filled from Kanjium by `scripts/init.mjs`. Lookups need word **and** reading: matching by
word alone gives wrong readings.

## Media and uploads

- R2 objects are served from `/m/<key>` after the session check, with Range support.
- Agents upload to presigned R2 URLs (`create_upload_urls`), so big files never pass through MCP. `wrangler dev` can't presign, so with
  `LOCAL_UPLOADS` set the Worker hands out signed addresses of its own (`src/server/media.ts`). Without that variable the routes are 404.
- Audiobook chapters go through a signed address on the Worker in both cases.

## Access

- The browser signs in with the password (PBKDF2) and gets an HttpOnly, Secure cookie. Writes need a matching `Origin`.
- `/api/mcp` takes `MCP_TOKEN`. `/api/admin/*` (import, `init.mjs`) takes `ADMIN_TOKEN`. Both as bearer tokens, compared in constant time.
- Anyone with `MCP_TOKEN` can read and change the whole collection, and anyone with `ADMIN_TOKEN` can empty it.

## On a timer

One cron, every five minutes: the daily reminder (`src/server/reminder.ts`), and once an hour keeping the sound of watched videos before their mp4 expires
(`src/server/videoSound.ts`). R2's own lifecycle rule deletes the mp4s after 30 days.
