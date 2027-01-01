# Topic mode

**Input:** topics from the learner's life, *or* a plain list of Japanese words.
**Output:** one new card per word that is really missing.

> "I work from home, cook a lot and we're about to move house. What words am I missing? Do 200."

> "I keep forgetting 同期, give me a card."

The first starts at step 1. The second is already a word list and starts at step 5. Everything after
SOURCE is [the shared pipeline](pipeline.md).

A URL → [video mode](video-mode.md). A word that **already has a card** →
[replace mode](replace-mode.md).

## The flow

```
 0 SNAPSHOT     tango.py snapshot --lean (gap check and dedupe read it)
 1 BRAINSTORM   write a pool, ~1.5x the target: word<TAB>english<TAB>theme
 2 GAP CHECK    gap_check.py → have / missing, with flags on the doubtful ones
 3 CUT          apply the flags, drop what the learner obviously knows
 4 PRESENT      numbered list in English, grouped by theme → the learner picks
 5 SOURCE       find_sentences.py → the cascade
 6 CURATE       SENSE CHECK every pick against its gloss; swap to a runner-up or drop
 7 EXPLAIN · MEDIA · WRITE · QUEUE
```

For a long word list, run step 2 as well: it catches the spelling variants that
`find_sentences.py`'s exact dedupe can't.

### 1 · Brainstorm

Write the pool yourself.

- **Build from the learner's actual life.** Ask about home, work, family, hobbies, travel. Don't
  save those details anywhere but the run's own files.
- **Lean compound.** Verb compounds (言い返す, 寝過ごす, 見落とす), っぱなし/かけ/忘れる families,
  〜上手/〜がり/〜性 people words, and noun compounds (再配達, 預け荷物) pay off most.
- **Aim for about 1.5x the target:** in a mature collection roughly half the pool is already known.
- **Use themes**, not one flat list: housing, chores, health, work, travel, everyday phrases.
- **Skip the obvious.** A missing card isn't the same as a missing word.

### 2 · Gap check

```bash
python3 <skill-dir>/scripts/gap_check.py --pool <work>/pool.tsv --output <work>/gap.json
```

Checks every word against every deck, then flags the doubtful misses.

### 3 · Cut

- `reading=` → cut: the same word in another spelling (折角/せっかく). Keep a genuine homophone
  (定時 vs 提示).
- `base=` → cut: 都合が悪い with 都合 known is a collocation, not a word.
- `parts=` → your call. Cut when the meaning is the sum of the parts (画面共有), keep when it is more
  (散らかり放題, 土地勘).

Top up the pool and run step 2 again if you fall below the target.

### 4 · Present, in English

List the words by **meaning, not kanji**: seeing the kanji gives the answer away. Number them, group
by theme with counts, and put the total first. Say in one line what you cut and why. Save the
`word → english` map as `<work>/gloss.json` for step 6.

### 5 · Source

```bash
python3 <skill-dir>/scripts/find_sentences.py --words-file <work>/words.txt \
    --output <work>/candidates.json --top 3
```

`--words "同期,西暦"` for a short list. Each word is skipped if it has a card (`flesh_out` when that
card has no audio), built with a warning if the diff thinks it is known (`--skip-known` refuses
instead), run through [the cascade](pipeline.md#the-sentence-cascade), and routed by i-level. Words
with no usable hit are **misses**: report them.

### 6 · Curate: the sense check

The cascade matches a *spelling*; a brainstormed word has an *intended meaning*. Expect several
picks in a hundred to be the right characters with the wrong meaning:

| Word | Wanted | The sentence meant |
|---|---|---|
| 礼金 | key money (rent) | a thank-you reward |
| 取り付ける | to install | to secure an agreement |
| 解凍 | defrosting | unzipping a file |
| お持ち帰り | takeout | taking someone home (slang) |

Read every pick next to its gloss. If it is wrong, try `runner_ups[]`, which are often clearer too.
If nothing fits, **drop the word**.

Also drop or fix, as in [pipeline.md §2b](pipeline.md#2b--drop-what-isnt-worth-a-card): fragments,
captions, garbled lines, and a noun that only appears as its verb (片付け as 片付けましょう). Strip
speaker labels and `<br>`, and fix an obvious typo by hand rather than lose a good clip.

When you change a sentence, remove `sentence_with_furigana`. When you swap in a runner-up (its text
is under `new_sentence`), copy its `sound_url`, `image_url`, `source`, `i_level` and `translation`
too, and set the deck again: `i1` → main, anything else → deferred.

## 7 · MEDIA: push only complete cards

```bash
python3 <skill-dir>/scripts/generate_media_bank.py \
    --candidates <work>/candidates.json --output <work>/topic.draft.json
```

**Don't chain `push.py` straight after this.** A failed download or speech call only logs and moves
on, so a network blip gives a draft of hollow cards. Count first:

```bash
python3 - <<'EOF'
import json
d = json.load(open("<work>/topic.draft.json"))["candidates"]
print(len(d), "cards,", sum(bool(c.get("sentenceAudio_file")) for c in d), "sentence audio,",
      sum(bool(c.get("explanationAudio_file")) for c in d), "explanation audio")
EOF
```

Short? Run `generate_media_bank.py` again. Still short? Drop those cards from the draft.

## 8 · WRITE

Ask stage 7's question (front or back), then:

```bash
python3 <skill-dir>/scripts/push.py --draft <work>/topic.draft.json --queue front
python3 <skill-dir>/scripts/tango.py apply <work>/topic.draft.batch.json
```

Cards are tagged `claude-sentence-bank`, which `push.py` keys on the draft's
`"source": "bank-search"`; leave that line alone.

### Summary shape

```
Added 40 cards from 4 topics   (52 gaps found · 5 no sentence · 7 wrong sense)

  → Main (i+1): 29
  → Deferred (i+2 and above): 11

  No sentence anywhere: plug adapter, to forget to bring, …
  Cut for wrong meaning: key money (reward), to install (secure a deal), …
```

## Gotchas

- **A pasted list may hold words that already have cards.** Say how many up front instead of
  letting them vanish into the misses.
- **〜忘れる and 〜間違える compounds miss a lot**: the corpora are mostly drama and anime. Expect
  some misses on a daily-life pool.
