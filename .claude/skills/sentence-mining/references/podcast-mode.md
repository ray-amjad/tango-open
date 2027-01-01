# Podcast mode

**Input:** a podcast's RSS feed. **Output:** new cards, an episode at a time, over as many sessions as
it takes. **For a single episode, [video mode](video-mode.md) is simpler** if you have its file.

A back catalogue can be hundreds of episodes, so this mode adds three things: a durable record of what
is finished, one cover picture instead of screenshots, and deleting each episode's audio once its cards
are in Tango. Everything else is [pipeline.md](pipeline.md).

The show's copyright applies: keep the clips in your own collection.

## Set up a show

Add it to `config.json` under a short name (lowercase letters, digits, dashes):

```json
"podcasts": {
  "my-show": {
    "feed_url": "https://example.com/feed.xml",
    "cover": "",
    "diarize": false,
    "skip_lemmas": ["a host's name"],
    "skip_substrings": []
  }
}
```

| Key | Meaning |
|---|---|
| `cover` | a local picture for every card; empty takes the feed's own artwork |
| `diarize` | `true` only for several speakers. AssemblyAI bills labels on top, and for one host they say nothing |
| `skip_lemmas`, `skip_substrings` | words never to propose: the hosts' names, the show's title. Every episode says them, and they would be candidates every time |

```bash
cd <skill-dir>/podcast-pipeline
python3 episodes.py build      # reads the feed; run again for new episodes
python3 episodes.py status
```

With more than one show, add `--show my-show` to every command here (for `episodes.py`, before the
subcommand: `episodes.py --show my-show status`). Episodes are numbered in
publishing order from 1, which may differ from the show's own numbers.

Everything for a show lives in `<work_dir>/podcasts/my-show/`.

## Price it first

Transcription bills by the hour of audio, and a back catalogue adds up. Multiply the hours by
AssemblyAI's current rate and tell the learner before a long run. Try two episodes first.

## Done lives in `state.json`, not in tags

An episode can rightly give zero cards, when the learner knows every word. Judged by tags it would
look untouched, and a later run would pay to transcribe it again.

| Status | Meaning |
|---|---|
| `pending` | not started; the only status `episodes.py next` hands out |
| `staged` | clips cut, draft written, audio still on disk |
| `batched` | its cards are in a batch file that isn't applied yet |
| `done` | applied; `cards` is what Tango really created |
| `failed` | media or a card failed. The audio is kept; fix the cause and run its steps again |
| `skipped` | set by hand: `episodes.py mark 12 skipped` |

Every card also gets `podcast::my-show::0001-0100::ep0012`. This is the one exception to the
[tag rule](pipeline.md#tags): with hundreds of episodes, "which one was this from?" is worth a tag. The
hundreds level keeps the tag list usable, and the zeros make it sort.

## Running

1. **Snapshot:** `python3 ../scripts/tango.py snapshot --lean`.
2. **Per episode** (`episodes.py next --count 5` lists them):

   ```bash
   python3 source_episode.py --episode 12
   # read my-show-12.candidates.json, CURATE, EXPLAIN, save my-show-12.curated.json
   python3 finish_episode.py --episode 12 --curated <show dir>/my-show-12.curated.json
   ```

   Nothing survived curation? `finish_episode.py --episode 12 --zero-cards`.
3. **Ask front or back, then batch, once per run:** `python3 finish_episode.py --batch --queue back`.
   Every staged episode goes into one file, or more past the 40 MB cap. Words that have a card, or
   came up earlier in the run, are left out and listed.
4. **Apply each batch:** `python3 ../scripts/tango.py apply <batch>`.
5. **Record it:** `python3 finish_episode.py --applied <batch>` marks the episodes done and deletes
   their audio, transcripts and clips (`--keep-audio` keeps them).
6. Take a fresh snapshot before the next `--batch`, so it sees these cards.

**Front or back:** ask as always, but expect "back". Say that "front" puts this episode ahead of the
whole backlog.

**Explanation speech is left out by default**, since thousands of clips may wait months to be heard:
[audio mode](audio-mode.md) voices cards as they come due. `--explanation-tts` does it now.

**Parallel agents** can each take their own episodes through step 2; `state.json` is locked, and each
agent writes only its own episode's files. Steps 3 to 5 belong to one process.

## Curation is not optional here

Unscripted talk gives a lot of unusable candidates, often close to half. Watch for:

- **Names** of hosts and guests in every opening. Add them to `skip_lemmas`.
- **Sounds written as words**: vocal drills, jingles, laughter.
- **Mis-splits and mis-hearings**, e.g. 今鏡 for 今、鏡.
- **Wrong readings** from the tokenizer. Fix the reading; keep the word.
- **Bound fragments** of a fixed phrase: 有言 from 有言実行. Card the whole phrase or nothing.
- **Mimetic adverbs that lost their と**: スカッ should be スカッと.
- **Plain English loanwords** the learner gets for free (ネックレス). But katakana alone is **not** a
  reason to drop: コストパフォーマンス is made in Japan, キラキラ is mimetic, and キーホルダー isn't
  what it sounds like.

## Auditing a large run

If you check finished cards with several agents, **never delete on one agent's word**. Have a second
pass try to *refute* each proposed deletion; many "errors" turn out to be ordinary words (内科) or
ordinary unscripted speech. Show what is left to the learner before deleting. Don't bulk-"fix"
readings with the tokenizer: with no sentence in view it is the one that is often wrong (側, 昼飯).

## Re-cutting a clip after the audio is gone

To shorten a run-on sentence, don't download the episode again: **the clip on the card is the
sentence**. Transcribe just the clip, choose the span by **word index** rather than quoted text, and
check that the target word is inside it, allowing for another script or an inflected form. Archive the
old sentence in `previous_versions` as replace mode does.

## Gotcha

**Clips are mono and resampled on purpose.** Encoding some stereo episodes straight through makes
ffmpeg's MP3 encoder fail (`inadequate AVFrame plane padding`, exit 234). `-ac 1` with `aresample`
avoids it and halves the file. Don't remove either.
