# Summary videos → Watch packages (`kind: summary`)

Turns a narrated Japanese summary **you made** of some other video (often an English one) into a Watch package
(docs/MCP.md, "見る"). `youtube_id` is the SOURCE video; the title, mp4, transcript, cards and quiz are yours, and there is
no help track, because the narration itself is already at the learner's level. It reuses `../watch`.

Do `../watch/RUNBOOK.md` "Setup" first (same programs and variables), and `../watch/known.sh` before each run. `work/`,
`packages/` and `content/` here are gitignored; `SUMMARY_WORK` and `SUMMARY_PACKAGES` put the first two elsewhere.

## 1. Have the summary video

Any mp4 with Japanese narration, 45 minutes at most, made with any tool. To make one from nothing:

1. Write the narration in simple spoken Japanese, and check it with `node ../watch/lib/check.mjs script.txt`: no sentence
   should have more than one unknown word (`!!`).
2. Speak it, a paragraph at a time: `node ../watch/lib/tts.mjs paragraph.txt paragraph.mp3`.
3. Put pictures or slides over it with any tool (ffmpeg is enough). Leave captions out: the player draws its own. Keep the
   script, for step 3 below.

The source is someone else's work: explain it in your own words, don't reuse its footage without the right to.

## 2. Prepare

```bash
./prep.sh <source_youtube_id> <summary.mp4> [--source-lang ja] [--thumb-at <seconds>] [--crop auto|none|W:H:X:Y]
```

Scales to 720p, takes a thumbnail, looks up the source's title and channel, transcribes, and measures coverage.
`--source-lang` is the source's language (default `en`). `--crop auto` keeps the top 16:9 of a taller frame, which cuts off a
caption band burned in under the slides. Look at `work/<id>/thumb.jpg` and one frame of `video.mp4`: no caption band left, no
slide cut off.

## 3. Write `content/<id>.json`

Take the shape from `../watch/content/example.json`, without `segments` and `speaker_fixes`, and add:

- `"kind": "summary"` and `title`, a short Japanese title. Optional: `narrator` (the voice, e.g. `gemini:Puck`), and
  `source_title` / `source_channel` if the lookup found none (they are required in the package).
- `fixes`: compare the transcript with your script and correct the homophones the transcriber chose wrongly.
- `cards` (10–15) and `quiz` (3): the rules of `../watch/RUNBOOK.md` step 4. `near` and the quiz times are seconds in YOUR
  video. Check each word with `node ../watch/known-check.mjs <word>` and include several the learner has no card for.

## 4. Build, check, publish

```bash
./build.sh <id>                                                   # i+1 check, speech, media, validation
WATCH_WORK="$PWD/work" ../watch/verify-cards.sh packages/<id>     # clip edges: RUNBOOK step 5
node report.mjs packages/<id>                                     # one line: title, length, cards by deck status
node ../../scripts/publish-watch-package.mjs packages/<id>
```

Then the English and words per line: `node ../watch/lines.mjs <video id>`, as in RUNBOOK step 5. Publishing the same source
again replaces the summary, never a normal video of it.
