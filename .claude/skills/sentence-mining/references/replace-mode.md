# Replace mode

**Input:** existing cards whose *sentence* is bad. **Output:** the same cards, better, in place.

Bad means too short, a fragment of a conversation, a proper noun taken for a word (a card for 紅葉
"autumn leaves" whose sentence says 紅葉くん), or meaningless on its own. Replace mode swaps in a
better sentence and archives the old one. It makes no cards: that is [topic](topic-mode.md) or
[video](video-mode.md) mode.

**Everything except SOURCE and WRITE is [the shared pipeline](pipeline.md).**

## The flow

1. Take a **full** snapshot: `tango.py snapshot`. The apply step refuses one over 12 hours old.
2. `replace_search.py` writes the draft.
3. Curate, explain, and show the learner the dry run.
4. `replace_apply.py` stages the media and saves **one batch**.
5. `tango.py apply <batch>`, then a fresh snapshot.

## 1 · SOURCE

```bash
python3 <skill-dir>/scripts/replace_search.py --flag 1 --output <work>/replace.json
```

Pick one selector:

| Selector | Cards |
|---|---|
| `--flag N` | every card with that flag in the mining decks. With none flagged, falls back to `--asks` |
| `--asks` | every card in the mining decks whose `ai_instructions` asks for a better sentence |
| `--note-ids a,b` | those notes |
| `--words 同期,西暦` | each word's existing card; a word with none is reported, not mined |

`--limit N` caps the cards; flag and asks cards come due soonest first. A flag `config.json` marks
`ignore` is refused ([flag table](../SKILL.md#flags-are-an-input-queue));
pass `--force-ignored-flag` only when the learner asks for that flag outright.

**The flag alone is the queue.** Suspended cards are included. Don't narrow by suspended state
unless asked, or flagged cards get silently skipped.

Each word goes through [the cascade](pipeline.md#the-sentence-cascade). One extra rule: the card's
**current** sentence is excluded, so a word whose only hit is already on the card is a true miss.

### The word is searched in more than one form

A word field often carries a copula or an ending (`爽快だ`, `撒き散らしながら`, `突っ伏した`) that no
corpus indexes. The cascade tries a ladder per word: as written, with trailing particles and
auxiliaries dropped, in dictionary form, then in kana. Every tier runs on each form.

Each entry records the `query_form` that found the sentence, and `word_form_differs: true` when that
isn't what the card says. Then the word field probably wants renaming: your call at curate. A miss
prints every form it tried. The ladder can't go from kana to kanji, so try another spelling by hand
for those.

**A source error is not a miss.** When a word misses right after `<tier> error: …`, report a possible
outage and try again later; don't retire the card.

### Curate

**Start with each entry's `ai_instructions`** ([pipeline.md](pipeline.md#2--curate)).
`replace_apply.py` clears the note on every card it swaps and prints it. Set `"keep_note": true` on an
entry whose note is a standing preference, and leave out any card whose note asks for something a new
sentence doesn't do.

Then check the top pick per word:

- Is the target in the **card's** sense and a usual collocation?
- Is the sentence complete, and one line, not two unrelated subtitle lines run together?
- Does `english` agree with the explanation on who says what to whom?
- Is the word only a name? Drop any the automatic check missed.
- Name the word WITHOUT a duplicate counter (`生命`, not `生命 (2)`) in the explanation and English.
  The apply step refuses a draft that carries one.

For a weak pick, copy a `runner_ups[]` item over the entry's `new_sentence`, `translation`,
`image_url`, `sound_url`, `hit_id`, `source`, `source_url` and `i_level`, or drop the entry.
**Don't forget `source_url`**, or the card links to the search for a different sentence.

## 3 · Review gate: every run, no exceptions

```bash
python3 <skill-dir>/scripts/replace_apply.py --draft <work>/replace.json --dry-run
```

Show the old → new table. The learner drops or swaps entries (edit the draft). **Go on only after a
clear yes**: this overwrites cards they have already studied.

## 5 · WRITE

```bash
python3 <skill-dir>/scripts/replace_apply.py --draft <work>/replace.json
python3 <skill-dir>/scripts/tango.py apply <the batch it names>
python3 <skill-dir>/scripts/tango.py snapshot
```

Per card, the batch:

- **archives** the current sentence in `previous_versions`, newest first
- overwrites the sentence, its audio, the picture, the explanation and its audio, and `english`; no
  image from the source clears the picture, and `picture_text` is always cleared, since it described
  the old one
- **rewrites `source_url`** to the new sentence's page (empty if the tier has none) and drops any
  `source:<id>` tag. Otherwise the card credits the old video for a line that isn't in it
- retags the i-level and **routes by the new sentence**: main for i+1, deferred above it. Only a card
  already in one of the two mining decks moves
- **rehabilitates** the card ([why](pipeline.md#rehabilitation-replace-leech))
- clears the input flag. `--done-flag N` sets another flag instead; `-1` leaves it alone

**Explanation speech is best-effort**: if it fails, the text, sentence audio and image still land and
the script names the card. **`--tango-tts`** makes no speech here: after the apply, call Tango's
`generate_explanation_audio({note_ids, force: true})`, at most 10 ids a call, on the ids it prints
(also in `<draft name>.tango_tts.json`). Use it on a machine with no Gemini key. The **server** needs
its own, or that tool fails too. Report any result that isn't `made`.

### Misses

Without a flag, a miss is **retired**: tagged `not-worth-learning`, suspended, flag cleared, so the
same card isn't picked up every run. Offer the learner the other two choices whenever there are
misses:

- `--keep-misses`: leave them completely untouched, listed with the forms tried.
- `--confirm-delete`: delete them. Only on a clear yes. Tango hides the note and keeps its history.

Then [stage 7, the queue](pipeline.md#7--queue--ask-front-or-back-every-mode-every-time). Summarize:
replaced N, retired M, batch path, apply result.

## Rehabilitate a flagged set, changing no field

```bash
python3 <skill-dir>/scripts/replace_apply.py --rehab-flag 3
```

De-leeches, unsuspends and resets every card with that flag to the front of the new queue. It saves a
batch to apply. It resets scheduling, so get a yes first.

## Reverting a card

Copy the archived sentence from `previous_versions` back into `sentence` by hand (`update_note`). This
is also why the apply step needs a full snapshot: it sends the whole field back, old blocks included.

## Gotcha: "Note … is at version N, not M; re-read it"

Each edit carries the note's version from the snapshot, and reviewing a card raises it. So if the
learner studied after the snapshot, the text updates fail while the resets in the same batch succeed.
Take a fresh snapshot right before `replace_search.py` if they have been reviewing. If it happens
anyway: fresh snapshot, run `replace_search.py` again for those ids, copy your chosen fields onto the
new entries, and apply again.
