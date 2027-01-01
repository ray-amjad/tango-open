# Making Watch (見る) videos

How an agent turns real Japanese YouTube videos into Tango "video packages": a transcript, a help track, cards, a quiz,
English and furigana per line. Scripts do the mechanical work; **you**, the agent, choose the videos and write the
content. One run a day fits the app well. "The learner" is the person whose Tango this is.

All commands run in `pipeline/watch/` unless it says otherwise, on the learner's own computer (Linux, macOS, or Windows
with WSL). Some take minutes: give them a long timeout.

**Rights.** The learner is responsible for having the right to download a video and for keeping to YouTube's terms. The
packages are for their own private Tango. Nothing taken from a video belongs in a public repo: `.gitignore` keeps
`work/`, `packages/`, `content/`, `keyterms/` and the caption corpus out.

## Setup (once)

Needed: Node 22+, pnpm, Python 3.10+, `ffmpeg` (with libx264, libmp3lame and libwebp; `ffmpeg -encoders` lists them),
`jq`, `curl` and a recent [`yt-dlp`](https://github.com/yt-dlp/yt-dlp/wiki/Installation).

```bash
(cd ../.. && pnpm install)     # the MCP client, for everything that talks to Tango
npm ci                         # kuromoji and zod, for this folder
./sudachi-setup.sh             # the word splitter: 80 MB, pinned and checked
cp channels.example.json channels.json   # then put in the channels to watch
```

`channels.json` is a list of `{"channel_id", "name", "domain"?}`. The id starts with `UC` (on the channel's page: About →
Share → Copy channel ID). Give a `domain` only when every video of the channel fits it.

Environment, every run:

| Variable | For |
|---|---|
| `TANGO_URL` | the learner's Tango, e.g. `https://tango.example.com`. Default `http://localhost:8788` |
| `TANGO_MCP_TOKEN` | its MCP token. Against localhost, `MCP_TOKEN` in the repo's `.dev.vars` is used when this is unset |
| `ASSEMBLYAI_API_KEY` | transcription ([AssemblyAI](https://www.assemblyai.com/)), about $0.30 per hour of video |
| `GEMINI_API_KEY` | speech for narration and explanations ([Gemini API](https://ai.google.dev/)) |

Optional: `ASSEMBLYAI_BASE_URL` (`https://api.eu.assemblyai.com` keeps the audio in the EU).

Any Tango tool named below can be called from your own MCP connection or with
`node tango.mjs <tool> '<json arguments>'`. `docs/MCP.md` describes them all.

**Known words** (every run, first): `./known.sh` reads the learner's cards from Tango and writes what they know to `lib/`:
the words of their review cards, every word of those cards' sentences, JLPT N5/N4 and basic grammar. Everything below
measures against it.

**Card coverage** (optional, the Cards layer on `/watch/domains`): how much of each domain's real speech the learner's
cards cover, against a FIXED set of videos. Once: list 10–15 typical videos per domain in `corpus-videos.json` (shape:
`corpus-videos.example.json`) and run `node corpus.mjs corpus-videos.json`, which fetches their captions and keeps only
word counts in `domain-corpus.json`. Then every run, after `known.sh`: `node card-coverage.mjs --record`. Without a corpus
it says so and does nothing. Don't rebuild the corpus casually: it is the yardstick, so old and new numbers stop comparing.

## 1. Read what happened

- `list_watch_activity {"since": "<last run's date>"}`: progress, completion, rating, stars, saved and skipped cards, quiz
  answers with self-ratings, card requests.
- So that no published video is picked again:
  `node tango.mjs list_videos '{"status":"all","kind":"hybrid","limit":200}' | jq -r '.results[].youtube_id' > done.txt`
- `archive_video` every `ready` video with `expired: true`: its mp4 is deleted 30 days after upload.

Adapt to it:
- **Level.** Rated `too_hard`, or quiz mostly `missed`: higher coverage, slower, fewer speakers. `too_easy`, or `got_it` on
  hard picks: lower coverage. Unwatched videos are a signal too.
- **Taste.** `stars` (1–5, null = not rated) is how much they LIKED it, not its level. 1–2: fewer like it (channel, format
  or topic); 4–5: more.
- **Domain.** `get_domain_scores`: between candidates that fit equally, prefer one near the top of `weakest_first`. Never
  take a worse-fitting video only for its domain.
- **Backlog.** With 4 or more published videos not completed, publish only ONE today, the best fit, whatever its length.

## 2. Pick the videos

```bash
./candidates.sh 3      # uploads of the last 3 days → captions → AI-label check → known-word score, best first
```

- Up to 45 minutes of video a day in all (ask the learner if they want another budget), as close to it as good candidates
  allow. Prefer two or more short videos to one long one when they fit equally well. One video is at most 45 minutes.
- Coverage comes from YouTube's captions, which mis-hear words, so it is a lower bound. Aim at about 88% and up, i.e. near
  i+1. For a learner with many cards most videos score 90–98%, as every word in their card sentences counts as known:
  use it to rank, not as a pass mark.
- With two or more picks, make at least one HARD MODE: unscripted, fast, two or more speakers, phone audio or dialect.
- Rotate the domains: 不動産・賃貸 → 銀行・お金 → 役所・ビザ・税金 → 病院・歯医者 → 電話 → 家電量販店・買い物 → 仕事・会議 →
  法律・契約 → ニュース → 保険 → 車・免許 → 料理. Use these names exactly: the domain page is built on them.
- Real people talking. The script drops videos YouTube labels as AI-made; also reject obviously synthetic ones (a TTS
  narrator, a faceless slideshow): the point is real speech.
- Read the captions of the top picks (`work/candidates/<id>.ja*.vtt`) before deciding.

## 3. Prepare each video

Write `keyterms/<id>.txt` first: names, the channel, domain words you expect from the title and captions, one per line, at
most 100 lines and 6 words each. It helps the transcription hear them. Then:

```bash
./run.sh <id> prep
```

It downloads the video (`fetch.sh`), transcribes the audio (`transcribe.mjs`; the paid answer is kept in
`work/<id>/assemblyai.json` and reused, `--fresh` pays again), cuts it into sentence lines of 1–8 s (`cues.mjs`) and measures
coverage, speed and difficulty (`stats.mjs`). You get `work/<id>/transcript.txt` and `unknown.txt` (`(T)` = a word waiting in
the learner's new-card queue).

To use a video file you already have, put `video.mp4` (H.264/AAC, at most 720p, faststart), `thumb.jpg`, `audio.mp3` and
`meta.json` (`{"youtube_id", "title", "channel", "duration_s"}`) in `work/<id>/` yourself; `prep` then skips the download.

## 4. Write `content/<id>.json`

Read ALL of `transcript.txt` and `unknown.txt` first. `content/example.json` is a complete invented example: copy its shape
(its `about` and `example_transcript` are only notes).

- `domain` (from the list above). Optional: `title`, `channel`, `speed`, `difficulty`, to overrule what was measured.
- `fixes`: `[wrong, right]` for clear mishearings; only the text changes, never the times. Fix only what the context makes
  certain; don't invent.
- `speaker_fixes`: `[[part of a line, "A"], …]` relabels every line containing that text. The transcriber splits one person
  over several labels and merges different interviewees into one, so check videos with several people.
- `segments`, the help track, which pauses the video. On-screen text (`body_html`) is SHORT, because it is read while the
  video waits; `narration` is 2–4 short sentences of natural Japanese with at most one unknown word each.
  - 1 `primer` first (with `image_at`, a second of the video to show), 1 `recap` last.
  - 2–4 `next` (次はこうなる), `at` the end of the line before a hard part.
  - 2–3 `catch` (気づいた？), right after a cultural reference, a joke, a shift of politeness, dialect or slang.
  - 1–2 `replay` of the densest 10–20 s; `replay.end` = its `at`.
  - `level` 1 or 2 (both are shown; 3 never is). New words go in `<span class="nw">…</span>`. Other tags: `b`, `br`. Furigana
    is added for you, on unknown words only.
- `cards`, 10–15, in video order, each on a real line. Prefer words already waiting in the learner's queue (`(T)`).
  - `near`: about where the line is, in seconds. `raw`: the WHOLE line as transcribed; the exact audio is cut by finding it
    within 25 s of `near`. `sentence`: the corrected line, the target word in `<b>`.
  - `word_form`, `reading` (kana). For a word they already have, use that note's word and reading.
  - `explanation`: simple spoken Japanese (〜だよ), at most about 100 characters, starting with the word.
  - `english`: `<p><b>word</b> means …</p><p>「the whole sentence」</p><p>“translation”</p>`. Quote the card's sentence word for
    word, nothing cut, and translate every clause faithfully in the speaker's register: a paraphrase leaves the learner
    guessing which words say what. `validate.mjs` refuses a quote that isn't the sentence.
  - `node known-check.mjs <word> …` says whether the learner has the word. In review (`known`): allowed, it starts unticked.
    `queued`: saving moves that card to the front and overwrites its fields with yours. So write every card as carefully as
    a new one.
- `quiz`: 3 clips of 20–40 s, from a line's start to a line's end, each understandable on its own. Question, `reference`
  answer and 3–4 `key_points` are in ENGLISH: the clip is the Japanese practice, and the learner should know exactly what is
  asked and what they missed. Put a Japanese term in brackets only when the point turns on it.

Times of segments, replays and quiz clips snap to the nearest line edge within 2 s (logged as `snap`).

## 5. Build, check, publish

```bash
./run.sh <id> build               # i+1 check ("!!" = more than one unknown word in a sentence), speech, media, validation
./verify-cards.sh packages/<id>   # transcribes every card clip again: what you hear against the card
```

- Rewrite narration and explanations marked `!!` and build again; unchanged speech is not paid for twice. Card sentences are
  real speech: prefer other lines instead of changing them.
- In the clip check, judge the EDGES, not the spelling (short clips are often mis-heard). AssemblyAI's times for Japanese are
  loose, so expect to fix a few: a missing first or last word needs `"pad": [before, after]` (seconds) on the card, a
  neighbour's word a negative pad, a bad cut `"clip": [start, end]`.
- `validate.mjs` must say `ok`: it holds every rule above that a script can check.

```bash
node ../../scripts/publish-watch-package.mjs packages/<id>    # --package-key if the transcript is too large for one request
echo <id> >> done.txt
```

Publishing the same video again replaces it and keeps the learner's progress and decisions, so a failed run can be repeated.

Then give every line its English and its words, for the player:

```bash
node lines.mjs <video id>          # the lines still missing, split into words → work/lines/<video id>.json
# write "en" on every line of that file; leave "tokens" alone
node lines.mjs --put work/lines/<video id>.json
```

`<video id>` is the id publishing printed (the YouTube id works too). `en` is natural English for the WHOLE line in the
speaker's register, not a summary; read the neighbouring lines for context. `list_video_lines_missing` without arguments
lists every video with gaps.

## 6. Answer the learner

- **Quiz answers** without feedback: grade each against the item's reference and key points, then
  `set_quiz_feedback {"answer_id", "text"}` in English: what they got and what they missed, quoting the real Japanese line with a short
  gloss. Name the pattern behind the misses (fast speech, a domain word, numbers, jokes) and let it steer step 2 next time.
- **Card requests** (a hearted word or line): make the card as in step 4.
  1. Use the request's `word`, but check it against the line: if it is only a piece of a word, make the whole word. Without
     a word, pick the line's best one.
  2. `./cut-media.sh <video.mp4> <start> <end> <out>` cuts the audio and a picture; `node explain-tts.mjs <text file>
     <out.mp3>` speaks the explanation at the app's speed.
  3. Upload with `create_upload_urls` (PUT each file with the returned headers), then `fulfil_mine_request`. The card lands at
     the front of the queue.
  - `have` means they already had the card: done. `pending: true` means nothing was written: read the request again and
    retry. `ambiguous: true` means several notes fit: pass `allow_duplicate`, or leave it and tell the learner.

## When a word is split wrongly

Add a line with it (your own wording) to `tests/unit/watch-words/key.txt`, fix `words.mjs`, run `node words-score.mjs --save`, then
`pnpm test` at the repo root. `node lines.mjs <video id> --retoken` and `--put work/lines/<video id>.retoken.json` redo a
video's words and keep its English (`.before.json` has the old ones). Coverage uses kuromoji and `lib/known.json` on purpose,
so a better splitter never looks like progress.

## Podcasts and furigana (聴く)

Shows are followed in the app (Listen → Podcasts). Once a day, from the repo root, with the same environment:

```bash
node pipeline/podcast/run.mjs        # reads the feeds, transcribes the queued episodes within the monthly limit
node pipeline/podcast/furigana.mjs   # furigana for audiobook chapters that have none, 40 at a time
```

Nothing here is written by you. `run.mjs` prints one line of JSON and exits 1 if a feed or an episode failed; failed
episodes are tried three times in all. `--max=<n>` limits the episodes.

## Data

`lib/DATA-LICENSES.md` says where the word lists come from and under which licences.
