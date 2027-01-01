# Video mode

**Input:** a video URL (YouTube, Instagram, TikTok, X) or a local file.
**Output:** new cards, with the sentence, audio and screenshot taken from the video itself.

This mode does **not** use the cascade: the point is the clip the learner actually watched.
Everything after SOURCE is [the shared pipeline](pipeline.md).

Only download what you may: the site's terms and the video's copyright apply.

## 0 · Snapshot

```bash
python3 <skill-dir>/scripts/tango.py snapshot --lean      # a full one if 1e's recency replace is likely
```

## 1 · SOURCE

### 1a · Download

`<work>` is `config.json` → `work_dir`.

```bash
mkdir -p <work> && cd <work>
yt-dlp -o "%(extractor)s-%(id)s.%(ext)s" --no-playlist '<URL>'
```

The stable name keeps re-runs from downloading twice. Note `VIDEO_PATH` and `SOURCE_ID` (the file name
without its extension, e.g. `youtube-abc123`); everything downstream uses them. A local file needs no
download.

### 1b · Transcribe

```bash
python3 <skill-dir>/scripts/transcribe.py "$VIDEO_PATH" > <work>/$SOURCE_ID.transcript.json
```

The output has `full_text` and a flat `words` list with `start_ms`, `end_ms` and `speaker`
([transcript-schema.md](transcript-schema.md)). It is not split into sentences on purpose: automatic
Japanese segmentation is unreliable for fast, casual speech, so you do it with the context. Keep
diarization on for more than one speaker; for a single speaker, `--no-diarization` saves its
surcharge.

### 1c · Correct and split (yourself, no script)

Build a `sentences` list where each chunk is worth a card: about **3-12 seconds**, **20-60 Japanese
characters**, ending at a natural boundary.

**Correct first.** Where the text doesn't read as natural Japanese, work out what was said:
- phonetic mistakes (`線理眼` → `千里眼`), wrong homophones where the topic is clear (`公開` ↔ `後悔`)
- a name heard as random words: once you know the cast, fix every variant, or the "unknown words"
  are mostly one misheard name

Ambiguous? Leave it. Fix obvious errors; don't rewrite the speaker.

**Then split.** A change of speaker is the strongest boundary: always close the chunk there. Inside a
long turn, prefer a sentence-final particle, a clause break or hard punctuation. `analyze.py` skips
anything over 60 characters, so split long turns at a clause. Use judgment with backchannels (うん,
そうだね), which often flip the speaker label mid-sentence.

Each chunk needs `text` (corrected), `start_ms`, `end_ms`, `speaker`, and `words` (the input slice
with its **original timings**, which ffmpeg cuts by). Write the list into the same file under
`sentences`, and print duration, length and the first words of each so bad splits are easy to spot.

### 1d · Analyze

```bash
python3 <skill-dir>/scripts/analyze.py \
    --transcript <work>/$SOURCE_ID.transcript.json --source-id "$SOURCE_ID" --source-url "$URL" \
    > <work>/$SOURCE_ID.candidates.json
```

It diffs against the [known words](known-words.md), finds the best sentence for each unknown word
(fewest other unknowns), drops words that have cards, ranks by frequency if `jpdb_priority_csv` is
set, and keeps at most 50.

**Two or more videos:** one pass shares the tokenizer and the known-word scan.

```bash
# manifest.json: [{"transcript": "…", "source_id": "youtube-AAA", "source_url": "…"}, …]
python3 <skill-dir>/scripts/analyze.py --manifest <work>/manifest.json --output-dir <work>
```

No candidates? Say why (all known, all carded, no Japanese found) and stop.

### 1e · When the diff comes back thin

For an advanced learner, most unknown words in a video already have a card that hasn't matured.
Two more passes on the same transcript:

1. **Phrases the tokenizer can't see.** It splits collocations into words the learner knows
   (地雷を踏む → 地雷 + 踏む). Read the corrected transcript, list the phrases worth having (言葉にする,
   いっぱいいっぱい), check them with `gap_check.py`, and card the missing ones with **this video's**
   sentence: add entries to the candidates file by hand, copying an existing entry's shape, with the
   text and times from the transcript.
2. **Recency replace.** `already_carded` lists every not-yet-known word that has a card, with this
   video's best sentence and the note id. Re-learning a word from a clip just watched works better
   than from an old sentence, so offer it when the list isn't empty. Keep only clean, complete
   sentences in the right sense. For each: cut the clip and a middle frame with ffmpeg
   (`-vf 'scale=min(640\,iw):-2'`), run `replace_search.py --note-ids …` for fresh entries, overwrite
   `new_sentence`, `sound_url` and `image_url` (**local paths work**), `source_url`, `i_level`,
   `explanation` and `english`, then follow [replace mode](replace-mode.md), gate included.

## 2-3 · Curate and explain

[pipeline.md](pipeline.md#2--curate). Fill `explanation` and `english` in the candidates file.

## 4 · MEDIA

```bash
python3 <skill-dir>/scripts/generate_media.py --video "$VIDEO_PATH" \
    --candidates <work>/$SOURCE_ID.candidates.json --source-id "$SOURCE_ID" \
    > <work>/$SOURCE_ID.draft.json
```

Clips the sentence, grabs the middle frame (640px at most) and voices the explanation. For a
teaching channel add `--learner-speed on` (pipeline.md §4).

## 5 · WRITE

Ask stage 7's question first (front or back), then:

```bash
python3 <skill-dir>/scripts/push.py --draft <work>/$SOURCE_ID.draft.json --queue front
python3 <skill-dir>/scripts/tango.py apply <work>/$SOURCE_ID.draft.batch.json
```

### Summary shape

```
Added 17 cards from <SOURCE_ID> (queued at the front)

  → Main (i+1): 12
    1. 気迫 (きはく): "応援団の気迫に…"
    …
  → Deferred (i+2 and above): 5
    …

Dropped while curating: <N> (ads, tokenizer fragments, transcription errors)
Draft: <work>/<SOURCE_ID>.draft.json
```

## Gotcha

**Transcription quality varies.** Music under speech can give garbage. If the transcript is full of
broken sentences, or kana where kanji should be, tell the learner before making cards.
