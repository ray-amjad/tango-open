# Setting up Tango

**This file is for an AI coding agent** (Claude Code, Codex or similar) setting Tango up for the person it works for, called
"the learner" here. If you are that person: open your agent in this folder and say **"Read SETUP.md and set up Tango for me"**.
It will ask you for a few things along the way.

## How to work

- Do the steps in order and run each **Check** before going on. Parts 1 and 2 need no accounts, keys or money. Stop after any
  part that gives the learner what they want.
- Ask before anything that costs money, creates an account or puts something on the internet.
- **Never see or print a secret.** Steps marked 👤 are for the learner, in their own terminal or browser. Secrets live in
  git-ignored files (`.dev.vars`, `.prod.vars`, `.env`). Don't `cat` them, paste them in the chat, or commit them.
- Every script here can be run again safely unless this file says otherwise.
- `docs/ARCHITECTURE.md` explains the app, `docs/MCP.md` every tool an agent can use, `AGENTS.md` how to change the code.

Ask the learner first:

1. Just try it on this computer (Part 1 and 2), or use it on their phone too (Part 3 as well)?
2. Which time zone are they in?
3. Do they have an Anki collection to bring over?
4. Which of the optional parts do they want: AI-made cards, Japanese videos (Watch), audiobooks and podcasts (Listen)?

## Part 1: run it on this computer

Needs macOS, Linux or Windows with WSL, git, **Node 22 or newer** and **pnpm 10** (`npm install -g pnpm@10`).

```bash
pnpm install
node scripts/make-secrets.mjs     # writes .dev.vars with random local secrets
pnpm db:migrate:local             # creates the local database in .wrangler/
```

**Time zone.** Tango counts days in one fixed UTC offset, and a new day starts at 04:00 there. It is set to Japan. For anyone
else, change `TZ_OFFSET_HOURS` and `TZ_NAME` in `src/lib/time.ts` **now, before the next command**: the scheduler's day 0 is
stored from it. For Berlin that is `1` and `"Berlin time"`. There is no daylight saving: take the winter offset, and tell the learner
that in summer the day starts at 05:00, and the reminder and the hours in Stats are an hour off.

Start the app and leave it running (a background process or a second terminal):

```bash
pnpm preview                      # builds, then serves http://localhost:8788
```

Then:

```bash
node scripts/init.mjs --samples   # two decks, the pitch accent dictionary, 20 sample cards
```

**Check:** `curl -s -o /dev/null -w '%{http_code}' http://localhost:8788/login` prints `200`, and `init.mjs` ended with
`Sample cards: 20 added`. Tell the learner to open <http://localhost:8788> and sign in with `local-dev-password`.
Under DECKS, in "Main", they should be able to show an answer, hear the sentence and press Pass.

If port 8788 is taken: `pnpm preview --port 8790`, set `LOCAL_UPLOADS=http://localhost:8790` in `.dev.vars`, and pass
`--url=http://localhost:8790` to the scripts here. Set `TANGO_URL=http://localhost:8790` for `pipeline/` and the skill.

Optional, to see Watch and Listen with test content (one short clip each, with made-up text):

```bash
pnpm seed:watch --kind=both
pnpm seed:listen
```

## Part 2: connect yourself to Tango

Tango's cards are made and changed by an agent, over MCP at `/api/mcp`. The token is `MCP_TOKEN` in `.dev.vars` (local) or
`.prod.vars` (deployed). For Claude Code, 👤 the learner runs this in this folder, so the token stays out of the chat:

```bash
export MCP_TOKEN="$(grep '^MCP_TOKEN=' .dev.vars | cut -d= -f2-)"
claude mcp add --scope user --transport http tango http://localhost:8788/api/mcp --header 'Authorization: Bearer ${MCP_TOKEN}'
```

Keep the single quotes: they store a placeholder, not the token. `MCP_TOKEN` has to be set in the environment the agent
starts from (their shell profile or secret manager), and the agent restarted. `docs/MCP.md` has the Codex version.

**Check:** `node pipeline/watch/tango.mjs get_stats` answers with the decks (locally it reads the token by itself). After
the restart, `get_stats` works as one of your own tools too.

## Part 3: put it online, on Cloudflare

Tango runs on one Cloudflare Worker with a D1 database and two R2 buckets. Take the **Workers Paid** plan (about $5 a month).
The free plan has not been tried and two limits stand in its way: 10 ms of CPU per request, when checking the password takes
more, and 100,000 database rows written a day, when the pitch dictionary alone is 124,000. R2 storage is free up to 10 GB;
check current prices before the learner agrees.

1. 👤 Make a Cloudflare account, turn on Workers Paid, and open **R2** once in the dashboard to enable it (it asks for a card).
2. 👤 `pnpm exec wrangler login` (opens a browser).
   **Check:** `pnpm exec wrangler whoami` shows the account. Note its account id.
3. Create the storage. The last command deletes Watch videos after 30 days; the app expects that.

   ```bash
   pnpm exec wrangler d1 create tango
   pnpm exec wrangler r2 bucket create tango-media
   pnpm exec wrangler r2 bucket create tango-audiobooks
   pnpm exec wrangler r2 bucket lifecycle add tango-media expire-videos video/ --expire-days 30
   ```

   If wrangler offers to edit the config for you, decline. Bucket names are per account, so these should be free.
4. Edit `wrangler.jsonc`: `database_id` (printed by `d1 create`) and `R2_ACCOUNT_ID` (the account id). Neither is a secret.
   For a domain of their own on Cloudflare, uncomment `routes`, set the name, and set `workers_dev` to `false`.
5. Make the tables and deploy:

   ```bash
   pnpm exec wrangler d1 migrations apply tango --remote
   pnpm run deploy
   ```

   The deploy prints the address. Put it in `APP_URL` in `wrangler.jsonc`, without a slash at the end, and run
   `pnpm run deploy` again. Until step 7 nobody can sign in, which is fine. (`pnpm deploy` without `run` is another command.)
6. 👤 Secrets, in the learner's own terminal:

   ```bash
   node scripts/make-secrets.mjs --remote     # asks for the password they will sign in with; writes .prod.vars
   ```

   Then, in the dashboard: R2 → Manage API tokens → create a token with **Object Read & Write**, for the bucket `tango-media` only.
   In an editor, add what it shows to `.prod.vars`, as two lines: `R2_ACCESS_KEY_ID=…` and `R2_SECRET_ACCESS_KEY=…`.
   If they want explanations read aloud by the app itself, also `GEMINI_API_KEY=…` ([Google AI Studio](https://aistudio.google.com/apikey)).
7. Send them to Cloudflare and fill the new database:

   ```bash
   cut -d= -f1 .prod.vars                     # names only: all seven must be there (GEMINI_API_KEY is the optional eighth)
   pnpm exec wrangler secret bulk .prod.vars
   node scripts/init.mjs --url=https://<their address> --samples
   ```

   Leave out `--samples` if they are about to import from Anki.
8. AI answers in the app (explain a line, what a word means here). Optional; everything else works without it.
   👤 In the dashboard: AI → AI Gateway. Create a gateway named `default` if there is none, turn on **Authenticated Gateway**, and
   under Provider Keys add an Anthropic API key with the alias `default`. To do without an Anthropic key in Listen, set
   `EXPLANATION_MODEL` in `wrangler.jsonc` to `@cf/google/gemma-4-26b-a4b-it` and deploy. Watch's answers need Claude.

**Check:**

```bash
node tests/mcp/prod-smoke.mjs --url=https://<their address>
```

It uploads a file, makes a note and deletes it again. Then the learner signs in on the web address, and on their iPhone:
Safari → Share → Add to Home Screen (`docs/IPHONE.md`).

Then point yourself at the deployed Tango: `claude mcp remove --scope user tango`, and Part 2 again with the web address and `.prod.vars`
in place of `.dev.vars` (also in the learner's shell profile, if they put the token there). **Check:** `get_stats` shows the decks.

👤 Have the learner keep a copy of `.prod.vars` in their password manager.

## Part 4: bring over an Anki collection (optional)

`import/README.md`. It reads a copy of the collection and never writes to Anki. Cards, review history and the scheduling state
come along, so intervals carry on where they were. Do a local import first and look at it together. **It replaces everything in the
Tango it loads into.**

## Part 5: what the agent does from now on (optional, pick any)

Each needs its own keys and costs a little per use. 👤 The learner puts keys in the environment, or for the skill in its `.env` file.
All of them find Tango through `TANGO_URL` and `TANGO_MCP_TOKEN` (the same value as `MCP_TOKEN`); for the local Tango the pipelines
need neither. The pipelines also need `ffmpeg` and, once, `npm ci` in `pipeline/watch`.

| What | Start here | Keys |
|---|---|---|
| **Make cards** from videos, topics or word lists, and repair bad ones | `.claude/skills/sentence-mining/SKILL.md`, setup mode | Gemini, AssemblyAI (videos and podcasts) |
| **Watch**: real Japanese videos with help, cards and a quiz | `pipeline/watch/RUNBOOK.md` | AssemblyAI, Gemini |
| **Watch**: Japanese summaries of other videos | `pipeline/summary/README.md` | Gemini |
| **Listen**: an audiobook from a folder of audio files | header of `pipeline/podcast/add-book.mjs` | AssemblyAI; none with `--no-transcript`, for sound without text |
| **Listen**: podcasts (follow shows in the app, run once a day) | `docs/MCP.md`, "Podcasts" | AssemblyAI |

Claude Code finds the skill by itself when it works in this folder. To have it everywhere, copy the folder to
`~/.claude/skills/`. For Codex, point it at `SKILL.md`.

Watch sorts videos into twelve topics of daily life in Japan (renting, city hall, doctors, work…). For other topics change
`src/lib/domains.ts` before publishing many videos.

Things worth doing on a schedule, if the learner's agent can run one: act on notes the learner left on cards (`search_notes` with
`has_ai_instructions: true`; such cards wait, hidden, until the note is dealt with), publish one Watch video, run the podcasts.

The learner is responsible for having the right to copy the audio and video they put in, and for each service's terms.

## Before you finish

- `node scripts/init.mjs --remove-samples` deletes the sample cards once they aren't wanted (deployed: with `--url=…`).
- Commit the changes to `wrangler.jsonc` and `src/lib/time.ts` in the learner's own copy of the repo, and keep that copy **private**
  once it holds their things. `git status` must not list `.dev.vars`, `.prod.vars` or `.env`.
- Tell the learner: the address, how to sign in, where the secrets are kept, what was left out, and what will cost money.

## Backups

D1 Time Travel can take the database back to any minute of the last 30 days (`wrangler d1 time-travel`). It doesn't cover R2 files or a
lost account, so for a second copy run this now and then and keep the results somewhere else:

```bash
pnpm exec wrangler d1 export tango --remote --output "tango-$(date +%F).sql"     # blocks the app for a moment
rclone copy r2:tango-media ./tango-media --exclude 'video/**' --exclude 'packages/**'     # an rclone remote "r2" with an R2 key
rclone copy r2:tango-audiobooks ./tango-audiobooks
```

The R2 key from Part 3 only reaches `tango-media`; the second copy needs a key for that bucket. The `.sql` file holds the learner's whole
collection: don't commit it.

## Updating and changing it

After changing code or pulling a new version: `pnpm install`, `pnpm exec wrangler d1 migrations apply tango --remote`, `pnpm run deploy`, in
that order. This repo is a one-time snapshot, so don't expect updates.

To change the password: `node scripts/hash-password.mjs` prints a line `APP_PASSWORD_HASH=…`. 👤 Give the part after the first `=` to
`pnpm exec wrangler secret put APP_PASSWORD_HASH`.

## When something fails

| You see | Do |
|---|---|
| `init: nothing answers at http://localhost:8788` | `pnpm preview` isn't running, or is still building |
| `no such table` | the migrations didn't run: `pnpm db:migrate:local`, or `wrangler d1 migrations apply tango --remote` |
| `… is not set on this Worker` | that name is missing from `.dev.vars` (restart the app after editing) or from the Worker's secrets |
| "Wrong password" ten times, then locked | wait 15 minutes |
| uploads answer 403 when deployed | `R2_ACCOUNT_ID` in `wrangler.jsonc`, or the R2 key doesn't cover `tango-media` |
| AI answers say 503 | locally that is normal (no AI binding); deployed, see Part 3 step 8 |
| no sign-in possible in Safari on `http://localhost` | use another browser locally; over https Safari works |
