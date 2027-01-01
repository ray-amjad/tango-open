# Audiobook mode

**Input:** cards an *external* audiobook tool made in Tango, tagged `audiobook` plus one tag for the
book (`my-book`). **Output:** the same cards, finished to house standard.

Such a tool gives a card a real sentence and real narration, but no house-style explanation, no
English, and no check against the learner's known words. This mode is that finishing pass. It makes no
cards and mines no audio. With no cards tagged `audiobook`, there is nothing here to do.

**Everything except SOURCE and WRITE is [the shared pipeline](pipeline.md).** Take a **full** snapshot
first: `tango.py snapshot`.

## What to expect

| Defect | Why it matters |
|---|---|
| `explanation_not_house_style` | It opens on the definition or on `ここでは、…`, so the speech never says the word. The most common one |
| `explanation_audio_missing` | No speech for the explanation |
| `sentence_audio_missing` | The tool sent no clip. Reported only; nothing here can make one |
| `word_not_in_sentence` | The clip was cut and lost the word. **Don't explain a word against a sentence that lacks it**: send the card to [replace mode](replace-mode.md) |
| *(sentence above i+1)* | Nobody diffed the card, so known words and very hard sentences sit in the main deck next to good cards |

## 1 · SOURCE

**Ask which batch.** `audiobook_scan.py --groups` lists the books and how many cards each still has to
finish. A learner mid-book usually means "the ones I just added", not the whole backlog.

```bash
python3 <skill-dir>/scripts/audiobook_scan.py --groups
python3 <skill-dir>/scripts/audiobook_scan.py --book <tag>     # or --all, or --note-ids a,b
```

Add `--added-days N` for recent cards only. It writes `<work>/audiobook.draft.json`: each card with its
`defects[]`, `i_level` and a route from the same known-word diff as everywhere else.

| Route | Meaning | What happens |
|---|---|---|
| `main` | i+1 | stays in the main deck |
| `rescue` | above i+1: a **candidate** | see below |
| `deferred` | the word has matured on another card | moved to the deferred deck |

**Never suspend, never tag `not-worth-learning`.** The learner picked these words on purpose while
reading; the diff only says *when* to show them ([why](pipeline.md#6--route)).

Read each entry's `ai_instructions` first and obey it, then write `explanation` and `english`.

### Rescue only i+3 and above

A sentence the learner met in a book they are reading sticks better than a random line from a corpus.
So one extra unknown (i+2) is worth **keeping**: that card goes to the deferred deck with its own
sentence. Send only the **i+3 and harder** ids to the cascade:

```bash
python3 <skill-dir>/scripts/replace_search.py --note-ids <the i+3+ ids> --output <work>/rescue.json
python3 <skill-dir>/scripts/replace_apply.py --draft <work>/rescue.json --dry-run
python3 <skill-dir>/scripts/replace_apply.py --draft <work>/rescue.json --keep-misses
```

**`--keep-misses` is NOT optional here.** Without it, replace mode *retires* each miss (suspended and
tagged `not-worth-learning`), which this mode forbids, and the script can't know where the cards came
from. Replace mode's review gate applies.

What a rescue looks like:

```
book:     焚き火が爆ぜるたび、祖父の皺に刻まれた憂いが揺らいだ。   (i4)
cascade:  彼の顔には憂いの色があった。                         (i1)
```

Rescued cards are routed by their new sentence. Misses keep their hard sentence and stay put; moving
them to deferred (`move_cards`) is **your** step. Don't run `audiobook_apply.py` on rescued cards: that
draft's explanation belongs to the old sentence. Leave them out with `--only`.

## 5 · WRITE

```bash
python3 <skill-dir>/scripts/audiobook_apply.py --draft <work>/audiobook.draft.json
python3 <skill-dir>/scripts/tango.py apply <the batch it names>
```

Per card: speech for the new explanation, one `update_note` (explanation, English, audio, i-level and
`tts::` tags), and a move to deferred where the route says so. `--dry-run` prints the plan, with no
speech and no batch. `--only <ids>` applies a subset.

No approval gate: nothing here is destructive, and the routing is reported afterwards.

Take a fresh snapshot and scan the same cards again: finished ones report no defects. Then
[stage 7](pipeline.md#7--queue--ask-front-or-back-every-mode-every-time).

## Gotchas

- **There is no "done" tag, on purpose.** Done is a state of the fields, which the scan checks. A
  marker would duplicate that, and a tool that rewrites its tags on sync would wipe it.
- **Re-scanning is free** and safe.
- **The tool's own audio isn't checked.** Only media this skill sends is. An `.mp3` that is really M4A
  stays mute on some phones.
