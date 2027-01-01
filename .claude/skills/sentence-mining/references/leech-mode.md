# Leech mode

**Input:** cards tagged `leech`. **Output:** the stuck ones rebuilt, the recovered ones untagged.

This file covers what leech mode does differently: how it SELECTS, and what it does with cards the
cascade can't help. Everything else is [the shared pipeline](pipeline.md).

## First: the tag is a scar, not a diagnosis

Tango adds `leech` when a card reaches its deck's leech threshold and **never removes it**. So the
tag says "this card was trouble once", not "it is trouble now". Many tagged cards have recovered and
sit at long intervals; resetting all of `tag:leech` would throw away months of scheduling on each.

So the tag is a filter and the current interval is the signal:

| Bucket | Test | What happens |
|---|---|---|
| **struggling** | interval under `leech.struggling_interval` (default: `known_words.interval_threshold`) | full treatment: new sentence, media, rehabilitation |
| **recovered** | interval at or above it | `leech` tag removed, **scheduling untouched** |

Untagging doesn't hide a card: Tango tags it again if it keeps lapsing.

Use this mode, not topic mode, for "fix my leeches": topic mode skips any word that has a card, and
every leech has one.

## 1 · SOURCE

```bash
python3 <skill-dir>/scripts/leech_scan.py --summary                       # counts only; a lean snapshot will do
python3 <skill-dir>/scripts/leech_scan.py --out <work>/leech.draft.json   # needs a full snapshot
```

- `--min-lapses N` adds **untagged** cards with at least N lapses and a struggling interval. A card
  forgotten four times on a 3-day interval is just as stuck as a tagged one.
- `--limit N` takes the N worst, for a smaller first batch.
- `--no-search` diagnoses without asking any corpus. A full scan spaces its requests and can take
  several minutes.

Only the two mining decks are touched. Leeches elsewhere are counted and left alone.

Each struggling card gets `defects[]`:

| Defect | Means |
|---|---|
| `word_not_in_sentence` | the card's word isn't in its sentence |
| `word_only_in_compound` | it only appears glued into another word, so the card teaches the wrong one: 穏当 shown only inside 不穏当, its opposite |
| `sentence_short` | under 15 characters: a fragment |
| `above_i+1(n:…)` | n other content words are unknown |
| `picture_blank` | no picture |
| `explanation_missing`, `explanation_not_house_style` | no explanation, or one that doesn't open with the word |
| `sentence_audio_missing` | no native audio |
| `interference_twin(xN)` | another card tests the same word |
| `target_already_known` | the word matured on another card while this one kept failing |

**Defects drive the report, not the remedy.** A struggling card gets a new sentence even when its
current one looks fine: resetting the schedule over the same material just fails again, and the old
sentence is archived anyway.

**Three things override the swap:** the word is too rare, the card's own sentence is better, or it
has a twin.

### Rare words are deferred, not re-mined

A struggling word whose JPDB rank is worse than `leech.rare_rank_cutoff` (default 20,000) skips the
cascade. It keeps its sentence and moves to the deferred deck, at the back of the new queue: a word
that hardly ever appears isn't worth that many failures now. Deferred, **never deleted**: rare means
later, not worthless.

This needs `jpdb_priority_csv`; without it the rule is off and the scan says so. 0 disables it. JPDB
ranks anime and novels, so some everyday words sit deep in it: check the ones near the cutoff.

### `keep_sentence`: when the card's own sentence is better

The cascade optimizes for i+1 and length. It doesn't notice that the card already shows the word's
usual collocation (屈託**ない**) while the new line shows a rare use. **Compare the old and new
columns in the dry run.** To keep the old sentence, move the entry from `entries` to `skipped` in the
draft and add `"disposition": "keep_sentence"`. The card keeps its deck, gets a clean slate, and goes
to the front of the new queue.

## 5 · WRITE

```bash
python3 <skill-dir>/scripts/leech_apply.py --draft <work>/leech.draft.json --dry-run   # the gate
python3 <skill-dir>/scripts/leech_apply.py --draft <work>/leech.draft.json             # without deletions
python3 <skill-dir>/scripts/leech_apply.py --draft <work>/leech.draft.json --confirm-delete
python3 <skill-dir>/scripts/tango.py apply <the batch it names>
```

Always show the dry run and wait for a yes. Then take a fresh snapshot: an old one fails the
version check. `--only <ids>` applies a subset, `--skip-recovered` leaves the recovered cards' tags.

The batch holds, in order:

1. **Recovered:** remove the tag. Nothing else.
2. **Swaps:** exactly what [replace mode](replace-mode.md#5--write) does, rehabilitation included.
3. **Deletes:** misses and the losing twins, only with `--confirm-delete`.
4. **Surviving twins:** lose the tag, keep their scheduling.

Swapped cards go to the front of the **new** queue (`set_due` can't move a reset card), so they
surface at the deck's new cards per day. Ask
[stage 7's question](pipeline.md#7--queue--ask-front-or-back-every-mode-every-time). Above i+1 they go
to the front of the deferred deck's queue.

### Misses and twins are DELETED, not suspended

This is the one place the skill proposes deleting: a card that has failed again and again, with no
usable sentence in any corpus. `leech_apply.py` prints every proposed deletion with the reason, the
lapses, the forms tried and the sentence, and deletes **nothing** without `--confirm-delete`. Pass it
only after the learner has read that table. Tango hides the note and keeps its history. Without the
flag the misses keep their tag and come back at the next scan.

### Twins: check for two meanings

For two cards on one word, the scan proposes keeping the healthier: the longer interval, then fewer
lapses, then the better sentence length. It matches through duplicate counters (主張 and `主張 (2)`).

**It can't tell a duplicate from a word with two meanings.** 生地 can be *dough* on one card and
*fabric* on the other, and deleting either loses a sense. So **read both sentences every time**:

- Same meaning → the merge stands. Flip it by swapping `proposed_survivor` and `proposed_delete`.
- Different meanings → cancel it: remove the entry from `twins`. To give the leech a clean slate, add
  an item to `skipped` with its `note_id`, `word` and `"disposition": "keep_sentence"`. If the other
  card is bare, build it out with replace mode.

## No trace, and what it costs

Every card handled loses the `leech` tag, and no "ex-leech" tag is added. The tag *is* the queue, so
a second run doesn't repeat work, and Tango tags the card again if the fix didn't hold.

The cost: a card that leeches twice looks like a new leech. One sign is left: `tag:leech` with a
non-empty `previous_versions` was swapped before. Look at those by hand instead of swapping again.
