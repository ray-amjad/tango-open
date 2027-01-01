# Instructions mode

**Input:** cards where the learner typed a note into `ai_instructions`. **Output:** the note honoured
and the field cleared.

> "The explanation is too hard to understand."
> "The explanation audio seems to be something else?"

The learner writes these **while reviewing**, at the moment something looks wrong, which is the only
time they will notice it. The other modes only read notes on cards they happen to select. This one
finds every note, however the card was made.

It is a local read of the snapshot, so **offer it at the start of any session about cards**.

**Everything except SOURCE and WRITE is [the shared pipeline](pipeline.md).** Take a **full** snapshot
first: `tango.py snapshot`.

## 1 · SOURCE

```bash
python3 <skill-dir>/scripts/instructions_scan.py            # --note-ids a,b for particular cards
```

Writes `<work>/instructions.draft.json`: each note word for word, plus **`facts[]`** that can be checked
(`explanation_empty`, `explanation_audio_missing`, `explanation_not_house_style`,
`explanation_audio_shared_with:…`).

**`facts` is a second opinion on the note.** Notes are written from memory and can be wrong on details.
If the note says the audio is missing and `facts` doesn't, believe `facts` and ask what was meant. If
it says the audio "sounds like something else" and `facts` names a card sharing the file, you know why.

## 2 · CURATE: read the note, pick the action

Fill in `action` on each entry (comma-separated for several):

| `action` | Use when |
|---|---|
| `retts` | The explanation needs new speech. If the *text* is the problem, put a rewrite in `new_explanation` and its English in `new_english` ([english.md](english.md)); leave both empty to speak the current text again |
| `route` | The note asks for a deck move. Set `route` to `main` or `deferred` |
| `none` | No change is needed, or you can't act safely |

**A better sentence is a replace-mode job**: `replace_search.py --note-ids <id>`, then
`replace_apply.py`, which clears the note itself.

**If a note is ambiguous, don't guess.** Use `none`, leave the field, and tell the learner what it
said. A misread note is worse than an unread one: it rewrites a card they were trying to protect.

## 5 · WRITE, and clear the note

```bash
python3 <skill-dir>/scripts/instructions_apply.py --draft <work>/instructions.draft.json
python3 <skill-dir>/scripts/tango.py apply <the batch it names>
```

One `update_note` per card carries the fix **and** the blanked `ai_instructions`, so a note is never
cleared without its fix. Clearing is the point: a note that survives fires again on every run.
`--dry-run` prints the plan. `--only <ids>` applies a subset.

It won't clear:

- **A standing preference** ("*always* keep this card's sentence short"). The scan marks these
  `looks_standing`.
- **An entry with action `none`.** `--clear-anyway` overrides, for a note you handled another way. It
  covers every `none` entry in the run, so pair it with `--only`.
- **A `retts` whose speech failed.** Run it again.

Then [stage 7](pipeline.md#7--queue--ask-front-or-back-every-mode-every-time).

### Summary shape

```
Instructions mode

  照準
    said : The explanation is too hard to understand
    did  : explanation rewritten, audio regenerated
    note : cleared

2 cards handled · 1 note still outstanding (ambiguous: "fix this?")
```

## Gotchas

- **Notes are typed one-handed or dictated.** Expect typos; read for intent.
- **`retts` with no `new_explanation` speaks the text already there.** If the text was the complaint,
  that repeats the problem.
- **Speech files are named by note id**, never by source sentence. Two words mined from one sentence
  would otherwise share a file, and one card would read out the other's explanation.
