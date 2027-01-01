# Audio mode

Fill explanation speech **just in time**, on cards that already exist: `scripts/audio_fill.py`.
There is nothing to source and nothing to judge, so `--dry-run` is the only gate. It needs a **full**
snapshot, under 12 hours old for a real run, and saves a batch to apply.

```bash
python3 scripts/audio_fill.py --due-in 7 --dry-run          # the plan and the price, no calls
python3 scripts/audio_fill.py --due-in 7 --budget-usd 5
```

## Why not voice everything at once

Speech is about 99% of what a card costs to make, roughly $0.02 at the prices in the script. It is
also the part most likely to be replaced: voices improve quickly, and re-voicing a whole collection
costs as much as the first time. Render only what is about to be heard.

## Selecting

**`--due-in N`**: what will be SEEN in the next N days. That is two groups, and missing the second is
the easy mistake: reviews due by then (overdue and learning included), and the next *new per day × N*
**new** cards in the main deck. The deck's setting isn't in the snapshot, so pass `--new-per-day` if
it isn't 10.

**`--stale`**: cards that HAVE audio, but not from the current model. This is the path after a model
change. Audio with no `tts::` tag counts as stale, since nothing says where it came from.

Narrow either with `--tag`, `--deck` or `--note-ids`. With neither, the pool is the whole collection.

## The model tag

Every voiced note gets `tts::<model>`, e.g. `tts::gemini-3-8-flash-tts`, in the same update as the
audio, and loses any older `tts::` tag. Without it, "redo the old ones" would mean "redo everything".
The other modes stamp it too.

## When to run it

- **Weekly**, with `--due-in 7`, if new cards come in without speech (imports, podcast mode).
- **After moving or queueing a batch of old cards**: apply that batch, take a fresh snapshot, then
  run it. On an older snapshot it can't see what changed.

## What it can't fix

A card with no explanation text is skipped and counted as `no_explanation`. A large count is a real
backlog: those cards need an explanation written first, through replace mode.

## Order, budget, failures

Jobs run soonest due first, so `--limit` and `--budget-usd` keep the most imminent cards. The budget
uses an estimate from text length; the figure at the end comes from the API's own token counts. The
prices are constants at the top of the script: check them against Gemini's price page.

`--concurrency` defaults to 6. Use 3 on a free key (about 10 requests a minute).

A card that fails is left out of the batch, so running the same selection again retries only the
failures. Audio already staged from a batch that was never applied is reused, not paid for again.
One batch per run, split only past the 40 MB cap; apply every file it lists.
