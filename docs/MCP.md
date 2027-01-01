# MCP server

Tango serves MCP at `/api/mcp` (below: `https://tango.example.com/api/mcp`; put your own address in). It is a Streamable HTTP MCP server. It is stateless: every request is a POST and
gets a JSON response, with no sessions and no SSE (GET and DELETE return 405). Every request needs
`Authorization: Bearer <MCP_TOKEN>`. A missing or wrong token gets a 401 with `WWW-Authenticate: Bearer`.
`MCP_TOKEN` is one of the secrets SETUP.md makes. Put it in your shell environment and never
paste it into a config file.

Where this file says Japan time, Tokyo or 04:00, it means the time zone set in `src/lib/time.ts`, which is Japan unless changed.

## Connecting

### Claude Code

```bash
claude mcp add --scope user --transport http tango https://tango.example.com/api/mcp \
  --header 'Authorization: Bearer ${MCP_TOKEN}'
```

Keep the **single quotes**. With double quotes (`"Authorization: Bearer ${MCP_TOKEN}"`) your shell expands the
variable while the command runs, and the token itself ends up in plain text in `~/.claude.json`. With single quotes
the stored entry stays a placeholder that Claude Code fills in from the environment on each start:

```json
{
  "mcpServers": {
    "tango": {
      "type": "http",
      "url": "https://tango.example.com/api/mcp",
      "headers": {
        "Authorization": "Bearer ${MCP_TOKEN}"
      }
    }
  }
}
```

This is exactly what `claude mcp add` (2.1.289) wrote. The same block works in a project's `.mcp.json`. If
`MCP_TOKEN` is unset, `claude mcp list` warns `Missing environment variables: MCP_TOKEN`. A wrong token shows
`Server rejected the configured Authorization header (HTTP 401)`.

### Codex

```bash
codex mcp add tango --url https://tango.example.com/api/mcp --bearer-token-env-var TANGO_MCP_TOKEN
```

This writes the following to `~/.codex/config.toml` (codex-cli 0.154.0):

```toml
[mcp_servers.tango]
url = "https://tango.example.com/api/mcp"
bearer_token_env_var = "TANGO_MCP_TOKEN"
```

Export `TANGO_MCP_TOKEN` (the same value as `MCP_TOKEN`) in the environment Codex starts from.

### Local

`pnpm preview` serves `http://localhost:8788/api/mcp`, using the local D1 and R2 state in `.wrangler/`.
The token is `MCP_TOKEN` from `.dev.vars`. Against a deployment, `tests/mcp/prod-smoke.mjs` uploads a file, makes a note and
deletes it again.

## Adding media

1. Call `create_upload_urls` with `files: [{ content_type: "audio/mpeg" }, { content_type: "image/webp" }]`. You get
   back one `{ key, upload_url, method: "PUT", headers, expires_in_secs: 900, curl }` per file. `key` has the form
   `media/<ULID>.<ext>`.
2. PUT the raw bytes to `upload_url` with **exactly** the returned `Content-Type` header, within 15 minutes. The URL
   is an R2 S3 presigned URL (`https://<account>.r2.cloudflarestorage.com/<bucket>/media/<ULID>.<ext>?X-Amz-…`).
   `X-Amz-SignedHeaders=content-type;host`, so a different Content-Type fails the signature check:
   ```bash
   curl -sf -X PUT -H 'Content-Type: audio/mpeg' --data-binary @sentence.mp3 '<upload_url>'
   ```
3. Pass the key to `create_note` or `update_note` as `sentence_audio_key`, `explanation_audio_key` or `picture_key`.
   You can also use an image inside `explanation` HTML as `<img src="media/<ULID>.png">`, which is
   rewritten to `/m/media/…`. Images from any other host lose their `src` (pages only load media from `/m/`).

When a note first uses a key, the server checks the object in R2 (HEAD). It must exist, its stored content type must
be an allowed audio/image type that matches the extension, and it must be at most 20 MB. If the type or size is
wrong, the object is deleted and the call fails. A key that was never uploaded, or one that `create_upload_urls`
didn't issue and that isn't already on a note, is rejected. Media reference counts follow notes as they are created
and updated.

Allowed types: `audio/mpeg`, `audio/mp4`, `audio/aac`, `audio/ogg`, `audio/webm`, `audio/wav`, `audio/x-wav`,
`image/jpeg`, `image/png`, `image/webp`, `image/gif`, `image/avif` and `image/svg+xml`. `application/json` is also
accepted, but it gets a `batches/<ULID>.json` key for `apply_batch`, which no media field accepts.

### Cleaning up unused media

Replacing a note's audio or picture drops the old file's `media` row to `ref_count` 0, but the row and the R2 object
stay. `delete_unreferenced_media` removes them, and only when asked:

1. Call it with no arguments first. It is a **dry run by default** (`dry_run: true`): nothing changes, and you get
   `files` and `bytes` for this call, a `sample` of the first 20 (`key`, `bytes`, `created_at`), `still_referenced`,
   `remaining` and `total`.
2. Call it again with `dry_run: false` to delete. Each call handles at most `limit` files (500 by default, at most
   1000), oldest first; call again while `remaining` is above 0.

Candidates are `media/` keys whose row has `ref_count` 0 and was created more than `min_age_days` ago (default 7).
The count is not trusted alone: every candidate is checked against a live scan of every note, soft-deleted ones
included since they can be restored (the three `*_key` fields, `/m/` URLs and `[sound:]` tags, and any `media/` key
written in any of the note's text fields), and of the other places a `media/` key can sit without being counted: 見る
videos (thumbnail, help track), staged video cards, quiz items, recordings, Listen covers and settings. A candidate that
is still referenced is kept and listed in `still_referenced` with what references it (up to 5, e.g. `note n_… (deleted)`,
`video_card …`); its count is left as it is. Only keys under `media/` that have a `media` row are ever touched; R2
objects without a row (`batches/`, `exports/`, `rec/`, `video/`, …) are out of scope.

Deleting removes the rows first, each only while it is still at `ref_count` 0, then the R2 objects. A note that
started using a key in between keeps its row and file (listed in `changed_concurrently`). A key a note attached again
in the moment between the two steps is listed in `re_referenced`: its file is gone and must be added again.
The result is `{ dry_run: false, deleted, bytes, sample, still_referenced, still_referenced_total, changed_concurrently,
re_referenced, remaining }`.

Deletion is permanent and no tool undoes it: D1 Time Travel can bring rows back, but not R2 files. Keep your own copy of
`media/` if that matters to you (SETUP.md, "Backups"). It is a destructive tool and not an `apply_batch` op, so it always
arrives as its own call.

## Bulk work: snapshots and batches

An agent behind a gateway pays for every call: each write can need a human approval, and every result lands in its
context. So the two bulk paths go through R2 instead of through tool results.

- **Read everything:** `export_snapshot` writes every live note with its card state to `exports/<ULID>.json` and returns
  a presigned GET (`download_url`, 15 minutes, plus a ready `curl`). Each row has the note fields, `tags` and a `card`
  with `deck`, `type`, `queue`, `interval_days`, `due_day`, `reps`, `lapses` and `flag`; the file also carries `today_day`, the day number `due_day` counts in. `lean: true` leaves out
  `explanation`, `english` and `previous_versions` (`has_explanation` stays). Exports older than a day are deleted when
  a new one is written.
- **Write many:** upload `{"ops": [{"op": "create_note", "args": {…}}, …]}` (up to 500 ops) through
  `create_upload_urls` with `content_type: "application/json"`, then call `apply_batch` with its key. Each op takes the
  same arguments as the tool of that name. `"$N"` in `id`, `note_ids` or `card_ids` stands for the note (or card) that op N
  created, so one batch can create cards and then queue, fail or flag them (a mining run can `fail_cards` `["$0", "$1"]`
  to study the new words at once). Media can travel inside the same file: a top-level
  `"media": {"a1": {"content_type": "audio/mpeg", "data_base64": "…"}}` (same types and 20 MB limit as uploads) and
  `"@a1"` in `sentence_audio_key`, `explanation_audio_key` or `picture_key`. Each entry gets its own issued key and is
  written to R2 just before the ops run, so a whole mining run costs two approvals: one `create_upload_urls`, one
  `apply_batch`. The file can be up to 64 MB. Every op is validated first; if any is invalid
  nothing is applied. `dry_run: true` only validates. Ops then run in order and a failed op doesn't stop the rest (an op
  that refers to a failed one fails too). Each op is logged to `mcp_log` as `apply_batch:<op>`. The input file is
  deleted once applied, so a retry can't apply it twice; the full per-op results are written to `batch-results/` and
  linked from the response.

## Notes for the AI

When the learner saves a ✦ Note on a card while reviewing, the text goes into the note's `ai_instructions` and the card is
**held out of review**: no review queue serves it and the deck's due counts (deck list, reviewer header, `get_stats`
`due_today`) leave it out. Its scheduling is not touched, so once `ai_instructions` is empty again the card is back,
due or overdue as it was. A `create_note` with `ai_instructions` is held from the start.

1. `search_notes` with `has_ai_instructions: true` lists the pending notes, each with its `ai_instructions`.
2. Fix each with `update_note` (or `update_note` ops in `apply_batch`). Changing a field the card shows
   (`word_form`, `reading`, `sentence`, `explanation`, `english`, the media keys, `picture_text`) or passing
   `pitch_accents`, without passing `ai_instructions`, clears it, so the card returns to review. To keep the
   hold (say, half done), pass `ai_instructions` with the text that is still to do.
3. If nothing needs changing, release the card with `update_note` and `ai_instructions: ""`.

Only `update_note` clears it, and the learner's own content saves in the web note editor (`PATCH /api/notes/:id` follows the
same rule, and the editor sends only the fields that changed). Undoing a save + Fail in the reviewer also removes the
note. An update that touches only bookkeeping fields (`tags`, `previous_versions`,
`frequency`, `source_url`; for example archiving the old sentence before a rewrite, or a frequency backfill),
`move_cards`, `set_due`, `fail_cards`, `set_flag` and the other card tools leave a held card held; `delete_note` hides the note anyway.

## Shadowing recordings

The learner shadows inside the reviewer: on a card's back, **Shadow** (key `s`) plays the sentence, then
records their echo (listen, then repeat: `mode: "repeat"`, speed 1). Every take is uploaded the moment it ends, to R2 as
`rec/<ULID>.webm` (or `.m4a` from Safari) with a row in `recordings`, `source: "review"`, and `take` counting that
card's takes in one showing (1, 2, …). Shadowing never grades or reschedules a card. The **Shadow** mode in the web
app (`/shadow`, beside Flashcards and Watch) is now the history of every take, of cards, books and podcasts, with feedback on each.

Older takes came from the Shadow-mode sessions the web app no longer offers (the server's `/api/shadow/*` endpoints
and the tools below still work). Their `source` is `fresh` (random sentences from cards the learner already knew), `revisit`
(sentences they had kept a take of, back 1, 4 and 10 days and then every 30 days; the next day if your latest feedback
had `drill: true`), `note` (a one-sentence round), or, older still, `due`, `failed` or `flagged`. Those sessions let
the learner skip a sentence with a reason or graduate it ("Got it"); the marks are kept in `shadow_marks`, and
`list_shadow_marks` reads them (read-only).

**Daily shadowing (server only).** `shadowDaily` defaults to false. While it is off, both `/api/shadow/today`
and `/api/shadow/today/:id` answer 404. `get_shadow_day` reads a stored day without creating it;
`set_shadow_day` can prepare today or tomorrow even while the switch is off, so it can be tried. The learner never sees
that list until the switch is on. The daily list can contain 1–10 card or book sentences with an
ordered reason and optional focus (1–40 characters) for each. A coach note (1–400 characters) can be sent by itself,
including after a sentence is done; it does not replace the list. A first read with the switch on carries unfinished entries and their focus forward, then fills from
the card shadow queue. A list set over MCP is final: Tango adds
nothing to it, so it must include what is still open from the day before. A day with something done cannot be
replaced. `get_shadow_day` and `/api/shadow/today` return the note and takes from the latest day with recordings in the previous seven Tango days (04:00 Tokyo rollover). This leaves scheduling and shadow marks alone.

1. `list_recordings` with `status: "not_reviewed"` (and `since`, if you only want today's) finds new card takes. Use `kind: "book"` for book and podcast takes; `note_id` applies only to cards.
2. `get_recording` gives presigned GET URLs (15 minutes) for the take and the native sentence audio, the sentence,
   reading and pitch pattern, and the note's other takes with the feedback they got, so you can say whether it improved.
   Download both with the `curl` lines and compare them, for example with `ffmpeg` (decode to wav), Parselmouth
   (pitch contour) and Whisper (missing or wrong words).
3. `save_recording_feedback` works for card and book take ids. It stores a short note for the learner, `tags` from `pitch`, `timing`, `vowel`, `devoicing`,
   `missing-word`, and `drill: true` for a sentence worth more practice. A drilled take shows as Flagged on the Shadow tab, and
   stays flagged until the learner records a later take that you review without `drill`.

Status is `not_reviewed` (no feedback yet), `feedback`, or `flagged` (feedback with `drill`). Saving feedback again
replaces the earlier feedback. The audio itself is never changed by any tool.

**Deleted takes.** The learner can delete a bad take on the Shadow page (the open take's bin button, or the one
beside each of the card's other takes; one confirm). `delete_recording` does the same over MCP, only when the learner asks. Either
way the take's audio (`rec/…`) in R2 goes, then its row; nothing else does: the card's reviews and scheduling,
`shadow_marks` and the note's other takes are untouched. So a take id you saw before may be gone (`get_recording`
answers "No recording"), and a card's take numbers can have gaps (takes 1, 2 and 4 once take 3 is deleted): the other
takes keep the number they were recorded with. If the audio delete fails, the take is kept whole and the call errors
("…the take is kept, try again"); retrying with the same id is safe.

**Bad audio.** When the learner skipped a sentence as "Bad audio" in a Shadow-mode session, the skip sheet told them Claude would see it. `list_shadow_marks`
(default `kind: "bad_audio"`) lists those sentences with the note id, word, reading, plain sentence, `sentence_audio_key`
and the card (id, deck, queue). Fix the note (new audio via `create_upload_urls` → `update_note` `sentence_audio_key`) or
re-mine the word. The mark itself stays: listing never changes it.
Other kinds: `not_now`, `too_hard`, `never`, `easy`, `graduated`, or `all`; `include_expired` adds marks whose day has
passed.

## 見る: hybrid and summary videos

The Watch mode (formerly the 見る tab) plays short Japanese videos (at most 45 minutes) of two **kinds**, filtered by chips on Watch Home
(All / Summaries / Hybrid; `GET /api/videos?kind=hybrid|summary`, no `kind` = both):

- **`hybrid`** (the default): a real Japanese YouTube video, re-transcribed, with a help track, cards and a quiz.
  `youtube_id` is the video itself and `source_lang` is `ja`.
- **`summary`**: a narrated Japanese i+1 summary video we made, usually of an English video. `youtube_id` is the
  **source** video (the player links to it as "Watch original"), `title` is our Japanese title, `video_key` our mp4,
  `transcript` the narration cues, and `help_track` may be empty (`{"segments": []}`: the narration is already i+1; there are
  then no help ticks on the scrubber). Pass `source_lang` (e.g. `en`), `source_title`, `source_channel` and
  `narrator` (e.g. `gemini:Puck`); the list shows "Summary · from <source_title> (EN)" under the title. Cards,
  Save, ★ requests and the quiz work exactly as for a hybrid.

A video is identified by `(kind, youtube_id)`: a hybrid and a summary of the same YouTube video are two videos.

A hybrid's **help track** is segments that pause the video to
prime what comes next, check comprehension or replay a line slowly. The app plays one fixed amount of help (there is no
level control): segments of `level` 1 and 2 show, level 3 never does. After watching they save the staged cards
(they go to the front of the main deck's new queue, in video order), answers a few clip questions (in English, or in Japanese with
optional English under it; they may answer in either language) and rates the video.
The routine does the AI work for the content and talks to Tango only through these tools. The one live model call is
the player's own: Explain, word cards and Ask (see "Lines" below).

1. **Publish.** Upload the mp4 with `create_upload_urls` (`content_type: "video/mp4"` with the video's `youtube_id`; the
   key is `video/<youtube_id>/<ULID>.mp4`, up to 2 GiB) and the thumbnail, segment images, narration and card media as
   ordinary `media/` keys. Then call `publish_video`. It checks every key (HEAD), sanitises `body_html` to `b`, `br`,
   `ruby`/`rt`/`rp` and `span class="nw"`, and refuses anything past the video's end. Each card is checked against
   the learner's live notes with the same word_form and reading:
   - their card for it is studied (learning, review, relearning), or the card says `already_known`: staged
     as `already_known`, unticked in the Save sheet. If the learner ticks it anyway, Save does not add a duplicate: it updates
     their existing live note (the one with the most reviews if there are several); if that note's card is suspended,
     Save also restores it to the queue for its type (deck and scheduling kept; the Save sheet says "suspended · tick
     to restore + update"). Each field the card provides
     (sentence, explanation, english, sentence audio, picture, explanation audio, source_url) overwrites the note's; a
     field the card leaves empty keeps the note's value. It adds the card's tags, archives the old sentence into
     `previous_versions` (`<div class="sm-prev" data-archived="YYYY-MM-DD">`, newest first) and keeps the card's
     scheduling; the video card becomes `added` with that `note_id`. A second ticked card for the same word in one Save
     is only linked to that note, and with no live note left Save adds a new one. So write an `already_known` card as
     carefully as a new one;
   - their card for it is an **unstudied new card** (a word from the sentence bank waiting in their new queue, or a
     suspended new card, e.g. in the Deferred deck): staged ticked, with that `note_id` ("in the deck", `cards.in_deck`
     in the result; the Save sheet labels it 「デッキにあり・前へ・更新」). Save then **moves that existing card** to the
     front of the new queue, in video order with the new ones, instead of adding a note (a note with several new cards
     moves the one earliest in its queue), **and updates the note with the card's content** exactly as a ticked
     `already_known` card does (the recent video's sentence is the one they remember). The card goes
     to the main deck if it sat in another one, and is unburied or unsuspended. The video card becomes `moved` (with
     that `note_id`). Only the first card of a video per note gets this; another card for the same note starts
     `already_known`;
   - no live note (none, or only deleted ones): staged; Save adds a new note.

   If the existing card was studied between publish and Save, Save moves nothing and the video card
   becomes `already_known` (keeping that `note_id`, so ticking it again is still a no-op, never an in-place update);
   if its note was deleted, Save adds a new note instead. If the note (or the card) changes while a Save is writing,
   nothing is written for that card and Save answers 409; saving again applies it.
   `node scripts/publish-watch-package.mjs <dir>` does all of this for a package directory (see the script's header).
   **Large packages:** instead of inline arguments, upload the same JSON (`create_upload_urls` with `content_type:
   "application/json"` and the `youtube_id` → `packages/<youtube_id>/<ULID>.json`, at most 5 MB) and call
   `publish_video {package_key}`. It is validated the same way and the file is deleted once published (`--package-key` in the script).
2. **Republish** the same `kind` and `youtube_id` to fix it. Progress and rating are kept. Cards the learner added, moved or
   skipped are kept and new cards with the same word are left out; staged and `already_known` cards are replaced and
   classified again against their deck as it is now (so republishing a package re-ticks words that have since turned
   out to be unstudied new cards). The quiz is replaced only while it has no answers; once it has answers it is kept,
   and only its English is updated from the new item at the same position, field by field: `question_en` when the
   Japanese question is unchanged, `reference_en` only when the reference is unchanged too, `key_points_en` only when
   the key points are unchanged too. English the new item leaves out keeps what was stored (`quiz.english_updated`
   counts the items changed). Answers are never dropped.
3. **Read what happened** with `list_watch_activity` (`since`): videos watched (with `kind` and `source_lang`, so the
   routine sees which shelf the learner watches; progress, completion, rating (difficulty), `stars` (how much they liked it, 1–5, null = not
   rated; set in the player and on the done screen); card counts `staged`, `added` (new notes),
   `moved` (existing new cards moved forward), `skipped`, `already_known`), card decisions (`added`, `moved` or
   `skipped`, with `note_id`), quiz answers (with the question, reference and key points and their English, for
   feedback; the learner may answer in Japanese or English) and ★ requests. `completed_at` is
   set when the learner reaches the end or taps **Mark watched** in the player (compare `watched_s` with the length to tell them
   apart); **Mark unwatched** clears it again. A completed video leaves Watch Home (it stays in History).
4. **Feed back.** `set_quiz_feedback` puts a short note under an answer (shown purple in the quiz), in English, quoting
   the real Japanese line from the clip with a short English gloss. `fulfil_mine_request`
   makes the requested card at the front of the new queue, or closes it as `have` when they already have one; both count
   as done. A request made from a word card's Save carries that `word`: make the card for that word.

5. **Lines.** Write English + word tokens for every line of every new video (below).
6. **Steer by domain.** `get_domain_scores` returns the learner's live mastery per domain (the same numbers as their
   `/watch/domains` page, computed from the DB on each call). Pick the next videos from the top of `weakest_first`
   (domains with no data first, then the lowest scores), keeping the difficulty at i+1.

### Lines: English, furigana and word cards

The player shows English under each line (a toggle; with it off, a tap on a line peeks its English), furigana over
kanji (all, new words only, or off), romaji, and a card per word. That needs, per transcript line (cue), its English and
its words, which the routine writes after publishing, as 聴く's translations:

- `list_video_lines_missing` (`video_id?`, `kind?`, `limit` 300, `videos_limit` 60): per video, `cue_count`, `done` and
  the lines with nothing yet (`missing`: index, text, start, end) or written from text that changed since (`stale`: a
  republish changed the line; with `written_from` and the old `en`). Without `video_id`: every `ready` video, newest
  first, that has gaps; this is how the daily routine and a backfill find work. Counts are complete; lists stop at `limit`.
- `put_video_lines` (`video_id`, `kind?`, `lines: [{index, en, tokens}]`, up to 500, upsert by index): `en` is natural
  English for the whole line; `tokens` are its words in order, `{surface, reading?, base?, new?}`: `reading` in hiragana
  for words with kanji (furigana), `base` the dictionary form, `new` when the word is not in the learner's known words. Joined,
  the surfaces must spell the line (whitespace aside), or the call fails naming the line. The line's text is stored with
  them, so a stale line shows plain text in the player until it is written again.
- Tango never tokenizes: `pipeline/watch/lines.mjs` does it with Sudachi (`words.mjs`; the answer key and score: `words-score.mjs`) (`node lines.mjs <video id>` writes
  `work/lines/<id>.json` with the missing lines tokenized and an empty `en` each; fill those in, then
  `node lines.mjs --put work/lines/<id>.json`; `--cues=<file>` tokenizes offline).
  `new` comes from `lib/known-words.json` (content words not known, not katakana loanwords, and not a plain compound of words they know).
- The web API returns each cue as `{i, start, end, text, speaker, en, tokens}` (`en`/`tokens` null until written, or
  when stale); `get_video include_transcript` shows the same, and without it `cue_count` and `lines_done`.
- **AI in the player** (the Worker, live): Explain on the current line (translation, key vocabulary, a note), the word
  card's meaning of a word in its line, and Ask (a free question about the line) call **Claude Haiku 5.5**
  (`WATCH_AI_MODEL`) through AI Gateway `AI_GATEWAY_ID` on the `AI` binding, provider `anthropic`, endpoint
  `v1/messages`, with the learner's Anthropic key stored in the gateway (BYOK; the request selects it with the
  `cf-aig-byok-alias` header, alias `AI_GATEWAY_BYOK_ALIAS` = `default`, and carries no API key). Explain and word
  answers are cached in Tango's D1 (`ai_cache`, keyed by model + prompt version + the exact text sent), so each is paid
  once; Ask is not cached. `POST /api/videos/:id/lines/:cue/explain | word | ask` (session). Locally (`wrangler dev
  --local`) the binding is not there: uncached answers are a 503.
- **Hearting a word** requests a card for that line; another word replaces it while pending, and tapping its heart again removes the pending request. ＋ card and long press pick the line's first `new` token when available; `get_video` shows the word and status.
- If they have exactly one live note for the word, the request closes as `have`: an unstudied card moves to the front of the default deck's new queue without changing the note, while a studied card stays put. `list_watch_activity` always lists pending requests and lists closed requests since their fulfilment time.

### Domain mastery

One 0–100 score per domain: the 12 pipeline domains in this order (不動産・賃貸, 銀行・お金, 役所・ビザ・税金, 病院・歯医者, 電話,
家電量販店・買い物, 仕事・会議, 法律・契約, ニュース, 保険, 車・免許, 料理), then any other non-empty `domain` found in the data.

- **Quiz** = the mean, over the latest answer to each quiz question in that domain, of `self_rating` credit (got_it 1,
  partly 0.5, missed 0) × the video's difficulty weight (easy 0.6, medium 0.8, hard 1.0). So 100 needs hard videos.
- **Finished** = videos completed ÷ videos started. A video never started (0 s watched, no completion, no answer) does
  not count, so it never lowers a score.
- **Score** = 100 × (0.7 × quiz + 0.3 × finished); started videos but no answers yet = 100 × finished. Rounded.
- Nothing started and nothing answered = `has_data: false` and score 0: not a measurement.
- History: the score at a week is computed from data up to the end of that week (Monday–Sunday, Japan time, 04:00
  rollover). There is no first-watched column, so a video counts as started at the earliest of `last_watched_at`,
  `completed_at` and its first quiz answer. `score_4_weeks_ago` is the score 28 days before now.

The maths is `src/lib/domains.ts`; the rows come from `src/server/domains.ts`.

### Card coverage

The second layer on `/watch/domains` (the chart "for my flashcards rather than the videos"): how much of
each domain's real spoken Japanese their Tango cards already cover. "Known" is `lib/known.json`: the words of their
review cards, every word in their sentences, and the JLPT N5/N4 basics (counted known with or without a card; the same
set `score.mjs` uses). The page labels it "your cards (+ N5/N4 basics)".

- **Yardstick**: a FIXED corpus of ~10–15 real YouTube videos per domain, `pipeline/watch/domain-corpus.json` (per video,
  the content-lemma counts of its Japanese captions; no raw captions are kept). You choose the videos and build it once with
  `node corpus.mjs corpus-videos.json` (pipeline/watch/RUNBOOK.md); it is not in the repo. The corpus does not change day to day, so a change in
  the number is a change in their cards.
- **Coverage of a video** = 100 × (1 − unknown ÷ content tokens), tokenized as `score.mjs` does (kuromoji; symbols, numbers
  and proper nouns dropped; katakana loanwords count as known; `pipeline/watch/coverage.mjs`). Auto-captions mis-hear
  some words, so it is a lower bound. **Coverage of a domain** = the median over its videos (1 dp).
- **Missing words**: the most-spoken lemmas they have no card for, across the domain's videos (`count`, `videos`); bracketed
  caption tags such as [音楽] and [咳払い] are left out.
- The routine runs `node card-coverage.mjs --record` daily after "Known words" and passes `work/card-coverage.json` to
  `record_card_coverage`. One row per domain per day (`card_coverage` table); recording a date again replaces every row
  of that date.
- `get_domain_scores` returns it as `card_coverage`: `latest_date`, and per domain `coverage`, `date`, `videos`,
  `coverage_4_weeks_ago` (the latest snapshot at least 28 days before the domain's latest; null until there is one),
  `compared_to` (`{date, coverage, full_4_weeks}`: that snapshot, or the earliest one before 4 weeks of history),
  `missing_words` and `history` (daily `{date, coverage}`, last 56 days). A domain with no snapshot has `coverage: null`.
- On the page the Cards shape uses its own radial scale, 90% at the centre and 100% at the edge (coverage lives in
  ~90–100%); the Quizzes shapes stay 0–100.

Videos are kept `VIDEO_RETENTION_DAYS` (30) days: R2's lifecycle rule deletes the mp4 then. The feed hides a video one
day before (counted from the upload time in its key), and `list_videos` gives `expires_at` and `expired` so the routine
can archive it, or publish the package again for a fresh upload.

The **sound** of a video the learner watched for 30 seconds or more stays: once an hour the cron copies the AAC track out of the mp4, as it
is, to `sound/<video id>/<the mp4's ULID>.aac` (`src/server/videoSound.ts`), up to three videos an hour, the ones closest to
deletion first. `list_videos` says `sound_kept`. No table records it: the object is the record.

Videos are streamed from `/m/video/…` (the same session check and Range support as all media). The mp4s
need no backup: the package can be rebuilt.

Locally, presigned R2 URLs don't work, so `LOCAL_UPLOADS=1` in `.dev.vars` makes `create_upload_urls` return URLs on
the Worker itself (`PUT /api/local-upload/<key>?exp=…&sig=…`, HMAC-signed with `SESSION_SECRET`, same 15 minutes and
exact Content-Type). `wrangler dev` rewrites request URLs to the production host, so the base comes from the variable:
`1` means `http://localhost:8788`; for another port give the base itself (`LOCAL_UPLOADS=http://localhost:9000`). The
route is a 404 without that variable, so production never serves it.

## What was heard

While an audiobook chapter or a 見る video really plays, the phone writes down which stretch was heard, at what speed and
when, every five seconds (`web/src/heard.ts`, `src/lib/heard.ts`), and sends it to `POST /api/heard` → `heard_spans`. Without
signal it waits on the phone. One span is one unbroken stretch, at most a minute long; the same id sent again only lengthens
it, so nothing is lost or counted twice. A killed app loses at most the last five seconds.

`list_heard` reads it back per chapter or video: `plays` (in order, joined back together: a replay is a second play, a skip
leaves a gap), `portions` (heard at least once) and the transcript `sentences` inside them (`en` where translated,
`heard_share` 0–1, `times_heard`, `first_heard_at`). A daily routine keeps `synced_through` and passes it as `synced_since` next
time, which also finds a walk that synced hours later; the last few seconds can repeat, so skip sentences already handled.

A podcast episode is `kind: "podcast"`, with the show as `item` and the episode's track as `part`. A new player joins in with
`recordHeard(element, () => ({ kind, item, part }))`.

Each entry's `passive_ms` is how much of `listened_ms` was passive listening (below).

### Passive listening

Listen → Passive ("Road ahead") plays things they already heard while they walk. It is on
unless Settings → Passive listening is off (`settings.passive`); every `/api/passive/*` route answers 404 while it is off.
Book chapters titled only as front matter, such as a title page, cast list or credits, are left off the road.

- **What comes back:** chapters and episodes they finished, and videos they watched to the end whose sound is kept
  (`sound_kept`). Each is cut once into parts of 5 to 10 minutes at a sentence's end (`passive_parts`).
- **Order:** the most overdue for its wait first; never the same book, show or video twice running; at most one in three from the
  old shelf (first heard over 30 days ago). With nothing due it takes the soonest due, so it never ends.
- **Repeats:** 80% of a part heard is one repeat, at most one in 12 hours. The waits are 3, 10 and 30 days; after the third repeat
  the part retires. A skipped part stays away until the next day (unless every part was skipped); its wait is unchanged. Worked out from `heard_spans.passive_part`, so late and repeated
  sends change nothing (`src/server/passiveRepeats.ts`).
- **Sound:** `/api/passive/audio/<part>` is a file per part, ending in a soft two-note sound: a locked iPhone starts
  the next sound only from its beginning, inside the last one's `ended`.
- **Minutes** are by the clock. Passive time never counts toward the daily flashcard goal and never moves a card.

## 聴く (Listen): audiobooks

The Listen mode plays the learner's Japanese audiobooks. Their data is in Tango's one database, `tango`
(tables in `drizzle/0016_audiobooks.sql`): books, tracks,
sentences, words, highlights, listening positions, the explanation cache and shadowing takes. The mp3s and takes stay in
the bucket `tango-audiobooks` (binding `AUDIOBOOKS_MEDIA`). Tango adds `listen_translations` (English per sentence), `listen_books` (covers) and `listen_cards` (highlight → Tango
note). Adding books, chapters and transcripts happens over MCP too (see "Adding books" below).

- **Books and transcripts**: `list_books` (shelf, counts, latest position), `get_book` (by id or slug; its tracks),
  `get_transcript` (sentences of a track, 0-based indexes, ms times; a time window or index range; `include_words`;
  `en` where translated), `search_transcripts` (substring; each match has the player `url`,
  `/listen/book/<id>?track=<track>&t=<ms>`), `recent_listening`.
- **Translations**: `list_untranslated` with `book` or `track_id` gives per chapter how many sentences have English and
  the ones that don't (`missing`, with their Japanese) or whose Japanese changed since (`stale`). Translate each sentence
  into natural English and send `put_translations` (`track_id`, `[{index, en}]`, up to 500, upsert). The learner sees them by
  double-tapping a sentence; a sentence without one shows "No translation yet".
- **Covers**: `set_book_cover` with `image_url` (fetched by the Worker, 15 s, http(s) only) or `image_base64` (a
  `data:` prefix is fine). JPEG, PNG, WebP, GIF or AVIF, checked from the bytes, at most 5 MB. Stored in Tango's bucket
  as `covers/<book id>/<ULID>.<ext>` and served from `/m/`; a new cover deletes the old one. Without a cover the library
  draws a gradient with the vertical title.
- **Highlights → cards**: `list_highlights` (book, since, query, `exported`; `noteId` once carded) and
  `make_card_from_highlight` (`id`). The card goes to the end of the new queue of the deck "Books · 聴く" (made on first
  use with the first deck's settings): `word_form` and `reading` of one form, the dictionary form (its reading derived
from the sentence word's by swapping the kana ending, ながれこんで → ながれこむ) or, when that can't be done reliably
(no shared stem, 来る, a reading that fits neither), the word as it appears in the sentence for both; the sentence with the word in
  `<b>`, the Japanese explanation, the English definition and context, `picture_text` "🎧 book · chapter", `source_url`
  the player link to the sentence, tags `listen` and `book::<slug>`, and the sentence's audio: the Worker cuts whole MP3
  frames for the sentence (±250 ms) out of the chapter and stores them as the note's own `media/<ULID>.mp3`. A word the learner
  already has (same word_form and reading) is linked instead (`status: "linked"`); a second call answers `already`. The
  player's "＋ Make card" and the Highlights tab's "Make all" do the same through `/api/listen`.
- **Adding books.** The easy way, from a folder with one audio file per chapter:
  `node pipeline/podcast/add-book.mjs <folder> --title=… --author=…` (the header of the script says what it needs). It converts,
  uploads, transcribes with AssemblyAI and writes the transcript; then `node pipeline/podcast/furigana.mjs`. The tools under it:
  `create_book` (slug = folder name and
  R2 prefix `audio/<slug>/`; 409-style error if it exists) → `add_chapters` (`book_id`, one entry per mp3: `filename`,
  `title`, `duration_ms`, `size_bytes` ≤ 100 MB, optional `sort_index`, `file_rel_path`; upserted by filename) returns per
  chapter `{track_id, key, uploaded, upload_url, method: "PUT", headers, expires_at}` → PUT the raw bytes to `upload_url`
  with exactly those headers (`Content-Type: audio/mpeg`, `Content-Length` = `size_bytes`) within the hour →
  `confirm_chapters` (`book_id`, `track_ids?`; a track is playable once R2 holds its object at `size_bytes`, the rest come
  back in `missing`) → `put_transcript` (`track_id`, `sentences [{text, start_ms, end_ms, speaker?, words [{text,
  start_ms, end_ms, confidence?, speaker?}]}]`, `segmentation_version?`; a sentence without words is segmented on the
  server) per track, `set_track_status` while a transcription runs elsewhere. `update_book` changes title, author, shelf,
  finished_at, audio_path. `delete_book` (`book_id`, `confirm: true`) removes every R2 object under `audio/<slug>/` and the
  book's shadowing takes, then its rows; D1 reuses ids, so Tango's cover,
  translations and highlight links for that book go too (notes made from its highlights stay; swept before and again
  after the audiobooks rows, so a failed run can be repeated and a concurrent cover or translation write is caught, and
  `create_book` clears any left under a reissued id). A new book shows in the
  Listen library as soon as it has a confirmed chapter: nothing is cached.
  - The upload URL is always the Worker's own signed `PUT /api/upload/<key>?size=&exp=&sig=` (HMAC-SHA256 with
    `SESSION_SECRET` over the key, size and expiry), which streams the body into `tango-audiobooks`. A wrong key, size,
    signature or an expired URL is a 403, another Content-Type a 415, a Content-Length other than `size_bytes` a 400, and a
    chapter already confirmed a 409. Locally (`wrangler dev` rewrites the request host to production) the URL's base is
    `LOCAL_UPLOADS`, as for Tango's own uploads.
  - **HTTP**: the same as an admin API, with Tango's `ADMIN_TOKEN` as the bearer (`MCP_TOKEN` or a session cookie alone is a 401):
    `GET/POST /api/admin/books`, `PATCH/DELETE /api/admin/books/:id` (DELETE body `{"confirm": true}`),
    `POST /api/admin/books/:id/chapters`, `POST /api/admin/books/:id/chapters/confirm`,
    `GET /api/admin/tracks?status=&bookId=&limit=`, `PATCH /api/admin/tracks/:id`, `PUT /api/admin/tracks/:id/transcript`;
    plus `GET /api/audio/:trackId` (Range) with a session or the MCP/admin bearer.
- **Meanings** in the player come from `EXPLANATION_MODEL` through AI Gateway (`AI_GATEWAY_ID`): Claude Haiku 5.5
  (`claude-haiku-5-5`, the learner's stored Anthropic key, as Watch's AI above); a `@cf/…` name (Workers AI
  Gemma 4, `@cf/google/gemma-4-26b-a4b-it`) works too and needs no Anthropic key. Cached in
  `explanation_cache` (keyed by model + context), so a word is paid for once.

### Podcasts

A followed show is a book and a processed episode is one of its chapters: the same rows (slug
`podcast-<16 hex>`, episodes ordered by date), so the one player, highlights, cards, takes, downloads, positions and the
listening record work on them unchanged. `list_books` and the admin lists leave them out. What only podcasts
have is in `podcasts` (feed, following), `podcast_episodes` (the feed's list, and each episode's state) and
`podcast_usage` (the month's hours). `delete_book` with the show's id removes all of it but the usage.

- **Following** (`follow_podcast`, or the link box in Listen → Podcasts): an Apple Podcasts, Spotify or RSS link. Apple's
  lookup names the show's public feed (it refuses most calls from Cloudflare, so then the app asks Apple from the browser); a Spotify link is matched to the same show on Apple Podcasts by name and publisher.
  A show with no public feed (Spotify exclusives) is refused and says so.
- **What is processed**: episodes that come out after they followed, and older ones they add (＋ Add, or
  `queue_podcast_episode`). Nothing else, and nothing at all from a show they stopped following unless they add it.
- **States**: `none` → `queued` → `processing` → `ready`, or `failed` after three tries (a run that died gives the
  episode back after three hours).
- **The limit** (`set_podcast_limit`, 30 hours a month unless changed, Japan time): `start_podcast_episode` counts the
  episode's hours in the same statement that claims it, before anything is paid for. What does not fit stays queued.
- **What it costs**: transcription is $0.23 per hour of audio (AssemblyAI with speaker labels, January 2027). Furigana is free. English lines are off until they turn
  EN on in the player; then Claude Haiku translates twenty lines ahead of where they read and keeps them, about $0.02
  per hour.
- **What is stored**: one private mono mp3 per processed episode in `tango-audiobooks` (about 29 MB an hour), until the show
  is deleted. Publishers swap ads per download, so only the copy that was transcribed fits the transcript's times. Of any
  other episode only the feed's title, date, notes and link are kept.

**The daily run** (on your own computer, after `npm ci` in `pipeline/watch`; needs ffmpeg, `TANGO_URL`, `TANGO_MCP_TOKEN` and `ASSEMBLYAI_API_KEY`):

```
node pipeline/podcast/run.mjs        # reads the feeds, processes the queue; one JSON line, exit 1 if anything failed
node pipeline/podcast/furigana.mjs   # furigana for book chapters that have none yet (40 at a time)
```

Per episode: download → mono mp3 → `start_podcast_episode` → upload → transcription → sentences of a few seconds with word
times and readings → `finish_podcast_episode` (or `fail_podcast_episode`, with the reason the learner sees). Both also
work on a local Tango (`LOCAL_UPLOADS=1`).

Local: `pnpm seed:listen` applies the local D1's migrations and loads a fixture book: a real Japanese mp3 with word timings,
English for two of its three sentences and cached meanings for a few words, and a podcast show with one ready episode. Then `pnpm preview` and open `/listen`.
`wrangler dev` runs `--local`, where the AI binding is not available: uncached words answer 503 (`pnpm preview:remote`
uses the real bindings after `wrangler login`).

## Tools

| Tool | Kind | Arguments | Notes |
|---|---|---|---|
| `search_notes` | read | `query?`, `tag?`, `deck?` (id or name), `has_ai_instructions?`, `flag?`, `limit` 1–100 (20), `offset` | `query` matches part of word_form, reading or sentence. `has_ai_instructions: true` finds the notes the learner left a note for the AI on while reviewing (✦ Note in the reviewer); their cards are held out of review until it is cleared (see "Notes for the AI"). Returns newest first, with the sentence as short plain text, the card's state and any `ai_instructions`. |
| `get_note` | read | `id`, `max_field_chars` (4000, 0 = no limit) | All fields, media keys, pitch, `version` and the card's scheduling. Long fields are cut and listed in `truncated`; never write a cut field back. |
| `create_upload_urls` | write | `files: [{content_type, youtube_id?}]` (1–10) | See "Adding media". `video/mp4` needs `youtube_id` and gets a `video/<youtube_id>/<ULID>.mp4` key (see "見る"). |
| `create_note` | write | `word_form`, `reading`, `sentence`, `explanation?`, `sentence_audio_key?`, `explanation_audio_key?`, `picture_key?`, `picture_text?`, `source_url?`, `frequency?`, `ai_instructions?`, `previous_versions?`, `tags?`, `deck?`, `pitch_accents?`, `allow_duplicate`, `queue_next` (false) | Creates a new card at the end of the deck's new queue (main deck by default), or with `queue_next` at its front, so it is the next new card studied. HTML is sanitised: script, style and iframe are dropped with their content, `on*` attributes are stripped and unknown tags lose only the tag. Fails with "Duplicate of note …" if a note with the same word_form and reading already exists. Pitch is looked up (kanjium, then NHK) unless `pitch_accents` is given. |
| `update_note` | write | `id`, `version`, any `create_note` field, `pitch_accents?` (null removes), `allow_duplicate` | Fields you leave out don't change. A stale `version` gets "Note … is at version N, not M; re-read it". Changing word_form or reading runs the duplicate check again and looks the pitch up again; if the lookup finds nothing, the old accents are applied to the new reading. A call that changes a field the card shows (any field except `tags`, `previous_versions`, `frequency` and `source_url`, or passes `pitch_accents`) and leaves out `ai_instructions` also clears `ai_instructions`, releasing a held card; an explicit `ai_instructions` always wins. Returns the new `version`, the stored `ai_instructions` and `pitch`. |
| `delete_note` | write | `id` | Soft delete: the note is hidden from search, get and review, and its card is suspended. History is kept. |
| `move_cards` | write | `card_ids?`, `note_ids?`, `deck` (id or name) | Scheduling stays the same. |
| `create_deck` | write | `name` (1–200), `config_from?` (deck id or name; default the main deck) | Makes a deck at the end of the deck list that shares `config_from`'s settings (deck_configs). Idempotent: a deck with that exact name is returned as it is, with `existed: true`. Returns `deck_id`, `name`, `existed`. |
| `suspend_cards` / `unsuspend_cards` | write | `card_ids?`, `note_ids?` | Unsuspending returns a card to the queue for its type. |
| `forget_cards` | write | selector, `reset_counts` (false) | Back to new at the end of the deck's new queue, with stability and difficulty cleared. Appends a manual history row. |
| `reposition_new_cards` | write | selector, `position` (`"front"` or `"end"`, default front) | Moves new cards to the front of their deck's new queue (before its lowest `new_position`; positions may go below 0) or to the end, in the order given: card_ids first, then note_ids, and the first id is studied first. Cards that are not new are listed in `skipped`. No history row is written, as in Anki. |
| `fail_cards` | write | selector | Marks cards as failed: the same scheduler answer as pressing **Again** now. A new card goes into learning, a review card into relearning with a lapse counted (and the `leech` tag at the deck's leech threshold), a learning or relearning card back to its first step; FSRS stability, difficulty, reps and last-review time are what a real Again leaves. Each card is then due at once, ahead of every learning card already due, in the order given (card_ids first, then note_ids; the first id comes up first). A separate later call goes in front of everything failed before it; inside one `apply_batch`, the `fail_cards` ops share one block, so a later op's cards come after an earlier op's. It works on new cards and does not use up the new-card limit. Unlike a real Again it never buries the card (the 3-Agains-a-day rule) and its history row is manual. Suspended cards are listed in `skipped`; a card whose note has `ai_instructions` is failed but stays held (listed in `held_for_ai`). With no (re)learning steps, Again leaves a card in review, due today. |
| `set_due` | write | selector, `days` **or** `date` (YYYY-MM-DD, Japan time, 04:00 rollover), `reset_interval` (false) | Review cards only; new and learning cards are listed in `skipped_not_review`. Appends a manual history row. |
| `set_flag` | write | selector, `flag` 0–7 | Anki's flag colours (1 red, 2 orange, 3 green, 4 blue, 5 pink, 6 turquoise, 7 purple); 0 clears. Scheduling is unchanged. `search_notes` takes `flag` as a filter, and `search_notes`/`get_note` show it on the card. |
| `generate_explanation_audio` | write | `note_ids` (1–10), `force` (false) | Voices each note's explanation in the Worker and saves it as `explanation_audio_key`, so a caller needs no TTS key, Python or ffmpeg. It uses the sentence-mining skill's recipe: Gemini `gemini-3.8-flash-tts`, voice Puck, measured (spoken morae from a Claude Haiku katakana reading; a rough estimate if that call fails) and time-stretched, pitch kept, to 6.3 morae/s (clamped 0.75–1.35×, read up to 3 times when Gemini is too slow), then MP3 at 64 kb/s. The note gets the tag `tts::gemini-3-8-flash-tts` (the skill's form) in place of any older `tts::` tag. Its `ai_instructions` stay as they are. Notes with no explanation are skipped, and so are notes with explanation audio already, unless `force`. Returns `results`, one per note: `made` (key, morae, tempo, secs, morae_per_sec, reads), `skipped` or `failed` with a reason. Needs the Worker secret `GEMINI_API_KEY`. |
| `export_snapshot` | read | `deck?`, `lean` (false) | See "Bulk work". |
| `apply_batch` | write | `key`, `dry_run` (false) | See "Bulk work". Ops: `create_note`, `update_note`, `delete_note`, `move_cards`, `suspend_cards`, `unsuspend_cards`, `forget_cards`, `reposition_new_cards`, `fail_cards`, `set_due`, `set_flag`. |
| `delete_unreferenced_media` | destructive | `dry_run` (**true**), `min_age_days` ≥ 0 (7), `limit` 1–1000 (500) | See "Cleaning up unused media". Not an `apply_batch` op. |
| `get_stats` | read | `days` 1–365 (30) | Decks (id and name), due today per deck (`new`/`learning`/`review`), card totals, reviews per day, retention (young and mature). |
| `lookup_pitch` | read | `word`, `reading?` | Exact (word, reading) match, giving `accents`, `morae` and `patterns`. Otherwise `{found: false}`. |
| `list_recordings` | read | `kind` (`card` default, or `book`), `since?` (YYYY-MM-DD or ISO datetime), `note_id?` (card only), `status` (`all`, `not_reviewed`, `reviewed`, `flagged`; default all), `limit` 1–100 (50) | Takes newest first. The card answer is unchanged. Book results include book title, track and sentence bounds, speaker, status, feedback, and take/native audio bucket keys. See "Shadowing recordings". |
| `list_shadow_marks` | read | `kind` (`bad_audio` default, `not_now`, `too_hard`, `never`, `easy`, `graduated`, `all`), `include_expired` (false), `limit` 1–200 (50) | Shadow-mode skips and "Got it"s, newest first: note id, word, reading, short plain sentence, `sentence_audio_key`, kind, `created_at`, `until_at` (null = forever), `active`, and the card (`id`, `deck_id`, `deck_name`, `queue`). Deleted notes are left out. See "Bad audio" above. |
| `get_shadow_day` | read | `day?` (Tango day number; default today) | Reads `{day, items, note, last}` without creating a list. `last` is the latest prior day with takes in the past seven days, oldest first; null if none. Works while `shadowDaily` is off. Missing sources are omitted. |
| `set_shadow_day` | write | `day?` (today or tomorrow), `items?` (1–10 ordered card or book entries with `why`, `reason` 1–80, optional `focus` 1–40), `note?` (1–400; at least one of items and note) | Replaces an untouched list and/or upserts the coach note. A note alone works after items are done. If a list is refused, its note is not saved. Works while `shadowDaily` is off. |
| `get_recording` | read | `id` | One take: `take_audio` and `native_audio` with presigned 15-minute `download_url`s and `curl` lines, the note (sentence, reading, pitch with patterns, card id), and the note's `earlier_takes` / `later_takes` with their feedback. |
| `delete_recording` | destructive | `id` | Deletes one take for good: its R2 audio, then its row (if the audio delete fails the take is kept and it errors; retry is safe). Nothing else on the card changes (reviews, scheduling, `shadow_marks`, other takes and their numbers). Returns the deleted take's summary and `audio_key`; an unknown id is an error. Not an `apply_batch` op. See "Deleted takes". |
| `save_recording_feedback` | write | `id`, `text` (1–4000), `tags` (`pitch`, `timing`, `vowel`, `devoicing`, `missing-word`), `drill` | Replaces the take's feedback and marks it reviewed; `drill: true` flags it for practice. Never touches the audio or the card's scheduling. |
| `publish_video` | write | `package_key` **or** `kind` (`hybrid` default, or `summary`), `youtube_id`, `title`, `channel`, `duration_s` (≤ 2700), `domain`, `stats {coverage, speed, speakers, difficulty}`, `video_key`, `thumbnail_key?`, `help_track {segments}`, `transcript {cues}`, `quiz` (≤ 10), `cards` (≤ 40), `source_lang` (`ja`), `source_title?`, `source_channel?`, `narrator?` | Creates or replaces the 見る video with this `kind` and `youtube_id`. Segments: `id`, `kind` (`primer`, `next`, `catch`, `replay`, `recap`), `at`, `level` 1–3, `title`, `body_html`, `keywords`, `image_key?`, `narration_key?`, `duration_s`, `replay {start, end, rate}` (kind replay only). Cues: `i` (0, 1, 2…), `start`, `end`, `text`, `speaker`. Quiz: `start`, `end`, `question`, `reference`, `key_points`, and their English `question_en?`, `reference_en?`, `key_points_en?` (shown under the Japanese; optional, so older packages still publish). Cards: the `create_note` fields plus `cue` and `already_known`. Result `cards`: `staged` (of which `in_deck`: the learner's unstudied new cards that Save moves forward), `already_known`, `kept_from_before`, `left_out_as_already_decided`. See "見る". |
| `list_videos` | read | `status` (`ready`, `archived`, `all`; ready), `kind?` (`hybrid`, `summary`; both), `limit` 1–200 (30) | Newest first, with kind, source fields, progress, rating and card counts (`cards_added` includes existing cards moved forward). |
| `get_video` | read | `id` (or youtube id), `kind?`, `include_transcript` (false) | The video with its help track, cards, quiz and heart requests (`word` and `status`: pending, fulfilled or have). `include_transcript` adds cues with `en` and `tokens`; without it, it gives `cue_count` and `lines_done`. A youtube id with both kinds needs `kind` or the video id. |
| `archive_video` | write | `id` (or youtube id), `kind?`, `archived` (true) | Hides it from the feed (or brings it back). Nothing is deleted. `kind` as for `get_video`. |
| `update_video_cards` | write | `cards`: 1–100 of `{ id, sentence_audio_key?, explanation_audio_key?, picture_key?, explanation?, english? }` | Changes a video card's payload in place while it is not a note yet (`staged`, `already_known`, `skipped`), e.g. to swap in new TTS audio without republishing. HTML sanitised and media keys checked as `publish_video` does; `added`/`moved` cards are refused (use `update_note` on the `note_id`). Per-card results (`ok` or `error`); one bad card does not stop the rest. `updated_at` is not touched, so the learner's activity and "saved at" stay as they were. |
| `list_watch_activity` | read | `since` (YYYY-MM-DD from 00:00 Japan time, or ISO) | What the learner did in 見る since then: videos, card decisions, quiz answers and heart requests. Pending requests always appear; fulfilled and `have` requests appear if closed since `since`. |
| `get_domain_scores` | read | `weeks` 1–26 (8) | Live 見る mastery per domain (see "Domain mastery"): `formula`, `weakest_first`, and per domain `score`, `has_data`, `score_4_weeks_ago`, `quiz`, `finished`, `videos`, `started`, `completed`, `answers` and `history` (`week_ending`, `score`, null = no data yet); plus `card_coverage` (see "Card coverage"). |
| `record_card_coverage` | write | `date?` (YYYY-MM-DD, default today in Japan time), `domains` (1–50: `domain`, `coverage` 0–100, `videos`, `missing_words` ≤ 20 `{word, count, videos}`) | Records one day's card coverage (see "Card coverage"): `work/card-coverage.json` from `card-coverage.mjs`, as is. Replaces every row of that date. Returns `date`, `recorded`, `replaced`. A domain listed twice or an impossible date is refused. |
| `list_video_lines_missing` | read | `video_id?` (or youtube id), `kind?`, `limit` 1–2000 (300), `videos_limit` 1–200 (60) | 見る. Lines without English + tokens (`missing`) or written from changed text (`stale`), per video; all ready videos with gaps without `video_id`. See "Lines". |
| `put_video_lines` | write | `video_id`, `kind?`, `lines: [{index, en, tokens: [{surface, reading?, base?, new?}]}]` (1–500) | 見る. Upserts English + word tokens per line; the surfaces must spell the line. From `pipeline/watch/lines.mjs`. |
| `set_quiz_feedback` | write | `answer_id`, `text` (1–4000) | Replaces the feedback under a quiz answer. Write it in English, quoting the Japanese line from the clip. |
| `fulfil_mine_request` | write | `request_id`, the `create_note` fields, `pitch_accents?`, `allow_duplicate` | Makes the card for the request's word (the whole word when that is only a piece of one in the line), or closes an existing card as `have` (`had_card: true`), which counts as done; an unstudied card moves forward without changing its note. A repeat changes nothing; repeated `have` results may have null `note_id` and `card_id`. `pending: true` means nothing was written: retry the current request. With `ambiguous: true`, several notes have this word and reading; `note_ids` lists them. Pass `allow_duplicate` or leave it pending and report it. |
| `list_heard` | read | `since?`, `until?`, `synced_since?`, `kind?` (book, video, podcast), `item?`, `include_sentences` (true), `min_share` 0–1 (0.5), `limit` 1–2000 (500), `offset` | What the learner really heard: plays, portions and the sentences inside them. See "What was heard". |
| `list_books` | read | `shelf?` | 聴く. Every audiobook with counts and its latest position. |
| `get_book` | read | `book` (id or slug) | 聴く. The book and its tracks. |
| `get_transcript` | read | `track_id`, `from_ms?`, `to_ms?`, `from_sentence?`, `to_sentence?`, `include_words` (false), `limit` 1–1000 (200), `offset` | 聴く. Sentences with `en` where translated; `next_offset` when more remain. |
| `search_transcripts` | read | `query`, `book?`, `limit` 1–500 (50), `offset` | 聴く. Matching sentences with a player `url`. |
| `recent_listening` | read | `limit` 1–100 (20) | 聴く. Latest position per book. |
| `list_highlights` | read | `book?`, `since?`, `query?`, `exported?`, `limit` 1–500 (50), `offset` | 聴く. Saved words with the explanation the learner saw and `noteId` once carded. |
| `list_untranslated` | read | `book?` or `track_id?`, `limit` 1–1000 (200) | 聴く. Sentences without English (`missing`) or with changed Japanese (`stale`). |
| `put_translations` | write | `track_id`, `translations: [{index, en}]` (1–500) | 聴く. Upsert by sentence index; every index must exist. |
| `set_book_cover` | write | `book`, `image_url?` or `image_base64?` | 聴く. Image checked from its bytes, at most 5 MB; replaces the old cover. |
| `make_card_from_highlight` | write | `id` | 聴く. A card in "Books · 聴く" with the sentence's audio clip; `linked` to an existing note with the same word and reading; idempotent. |
| `create_book` | write | `slug`, `title`, `author?`, `shelf`, `finished_at?`, `audio_path?` | 聴く. Step 1 of adding a book; fails if the slug exists. |
| `update_book` | write | `book_id`, `title?`, `author?`, `shelf?`, `finished_at?`, `audio_path?` | 聴く. Omitted fields stay; a move into listened stamps today (Tokyo). |
| `add_chapters` | write | `book_id`, `chapters` (1–500: `filename`, `title`, `duration_ms`, `size_bytes` ≤ 100 MB, `sort_index?`, `file_rel_path?`) | 聴く. Upsert by filename; a signed 1-hour upload URL per chapter not yet in R2 at that size. |
| `confirm_chapters` | write | `book_id`, `track_ids?` | 聴く. Uploaded chapters become playable; the rest are listed in `missing`. |
| `put_transcript` | destructive | `track_id`, `sentences` (≤ 50,000), `segmentation_version?` | 聴く. Replaces the transcript atomically and marks the track completed. |
| `set_track_status` | write | `track_id`, `status`, `error?`, `assembly_transcript_id?` | 聴く. Transcription status. |
| `delete_book` | destructive | `book_id`, `confirm: true` | 聴く. Every R2 object and row of the book (and Tango's cover, translations, links for it). Cannot be undone. |
| `list_podcasts` | read | none | 聴く. Shows with counts and hours a month; this month's hours, limit and price. |
| `list_podcast_episodes` | read | `show_id`, `query?`, `state?`, `offset` | 聴く. A show's episodes, newest first, 50 at a time. |
| `follow_podcast` | write | `link` | 聴く. Apple Podcasts, Spotify or RSS link. Processes nothing that is already out. |
| `set_podcast_followed` | write | `show_id`, `followed` | 聴く. Stopping keeps what is ready and what the learner added themselves. |
| `queue_podcast_episode` | write | `episode_id`, `cancel?` | 聴く. Adds an episode to the next daily run, or takes it out. |
| `set_podcast_limit` | write | `hours` 0–500 | 聴く. Hours of audio processed a month at most. |
| `check_podcasts` | write | none | 聴く. Daily run: reads the followed feeds, queues new episodes, returns the queue and the hours left. |
| `start_podcast_episode` | write | `episode_id`, `duration_ms`, `size_bytes` | 聴く. Daily run: claims it within the limit and returns the upload URL, or `started: false` with the reason. |
| `finish_podcast_episode` | write | `episode_id`, `transcript_key` | 聴く. Daily run: stores the uploaded transcript and makes it ready. |
| `fail_podcast_episode` | write | `episode_id`, `error`, `spent?` (true) | 聴く. Daily run: back in the queue, or `failed` after three tries. |
| `list_missing_furigana` | read | `track_id?`, `limit` | 聴く. Chapters without furigana, or the sentences of one. |
| `put_furigana` | write | `track_id`, `sentences: [{index, words}]` | 聴く. Readings per word; every one must spell the stored sentence. |

A selector is `card_ids` and/or `note_ids`, up to 200 each. Unknown ids and cards of deleted notes are an error. If a
card changes between the server reading it and writing it, `forget_cards`, `fail_cards`, `set_due` and `reposition_new_cards` skip it and list it in
`changed_concurrently_retry`. No history row is written for a skipped card.

Errors come back as tool results with `isError: true` and a message saying what to do next. Bad arguments give the
SDK's `Input validation error: …`.

## Guarantees

- Every call to a write tool, failed ones included, adds a row to `mcp_log` with the tool name, its arguments
  (strings cut to 300 characters, arrays to their first 50 items) and a result summary (cut to 500). Read tools are not logged.
- No tool can update or delete rows in `reviews`. `forget_cards`, `fail_cards` and `set_due` only add `kind = 'manual'`,
  `rating = 0`, `source = 'mcp'` rows that store the card state before and after (`fail_cards` rows also carry
  `"op": "fail"` in `state_after_json`). Manual rows are not reviews: they leave reviews per day, retention, the daily
  new/review limits and the 3-Agains bury out.
