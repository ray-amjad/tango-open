# Tango: where the cards live

Cards live in Tango, reached through its MCP server. The mining scripts never write to it
directly: they read one local file (the **snapshot**) and write another (a **batch**), under
`<work_dir>/tango/`.

**Why files and not one tool call per card:** every tool call can need an approval, and every
result lands in the agent's context. A 40-card run as single calls is 50 calls or more; as files
it is one snapshot and one batch.

## Two ways to move the files

### Direct (simplest)

With `TANGO_URL` (say `http://localhost:8788`, or the deployed address) and `TANGO_MCP_TOKEN` (the
server's `MCP_TOKEN`) in the environment or the skill's `.env`, `tango.py` calls Tango itself:

```bash
python3 scripts/tango.py snapshot [--lean] [--deck NAME]
python3 scripts/tango.py apply <name>.batch.json [--dry-run]
python3 scripts/tango.py call fail_cards '{"note_ids": ["…"]}'     # any tool, JSON in and out
```

`apply` uploads the batch, applies it, saves the per-op results as `<name>.results.json` and prints
only the counts and the failures. The token is sent only to `TANGO_URL` and never printed. Plain
`http://` is refused for anything but localhost.

### Through the agent's `tango` MCP server

The same steps when the agent is connected to Tango (`docs/MCP.md`) and the scripts have no token:

| | Agent calls the tool | Script moves the file |
|---|---|---|
| read | `export_snapshot({})` → `download_url` | `tango.py pull '<download_url>'` |
| write | `create_upload_urls({files: [{content_type: "application/json"}]})` → `key`, `upload_url` | `tango.py put <batch> '<upload_url>'` |
| | `apply_batch({key})` → `results.download_url` | `tango.py results <batch> '<download_url>'` |

The URLs are valid for 15 minutes. Wherever these docs say "take a snapshot" or "apply the batch",
either way will do.

**On a local instance** (`pnpm preview`), set `LOCAL_UPLOADS=1` in Tango's `.dev.vars`, or uploads
go to an R2 address the local server doesn't have. Another port needs the base URL instead, e.g.
`LOCAL_UPLOADS=http://localhost:9000`.

## Read: the snapshot

One row per note: every field, `tags`, `version`, and a `card` with `deck`, `type`
(new/learning/review/relearning), `queue` (new/learning/review/suspended/buried), `interval_days`,
`due_day`, `new_position`, `reps`, `lapses`, `flag` (0-7). `today_day` at the top is the day number
`due_day` counts in.

- **Take one at the start of a run.** `--lean` (no explanation, english or previous_versions) is
  enough for a pure video, podcast or topic mine. The modes that edit cards need a full one and
  refuse a lean one.
- **Take another after every applied batch**, before anything else writes, and right before an
  edit run if the learner has been reviewing. A batch or a review bumps a note's `version`, and an
  update built on an old one fails with "Note … is at version N, not M". Scripts that edit cards
  refuse a snapshot older than 12 hours (`english_fill.py apply`: 2).
- The known-word scan is cached and keyed on the snapshot, so a new snapshot refreshes it.

`SM_TANGO_DIR` points the snapshot and batches at another folder, so a test against a local Tango
can't touch the real ones.

## Write: the batch

Scripts build a `_tango.Batch` and save it. For a one-off change, do the same:

```python
from _tango import Batch, by_id
b = Batch("video-abc123")
ref = b.create_note(word_form="考え", reading="かんがえ", sentence="…<b>考え</b>…",
                    explanation="…", english="…", sentence_audio_key=Path("clip.mp3"),
                    picture_key=Path("shot.webp"), source_url=url, tags=[...], deck="Main")
b.reposition([ref], "front")              # a "$N" ref works in any later op of the batch
b.update(by_id("01…"), sentence="…")      # several updates to one note merge into one op
b.set_tags(note, add=["x"], remove=["leech"])
b.forget([...]); b.set_due([...], days=0); b.move([...], "Deferred"); b.set_flag([...], 0); b.delete(note_id)
path = b.save()                           # <work_dir>/tango/batches/<name>.batch.json
```

- Media fields (`sentence_audio_key`, `explanation_audio_key`, `picture_key`) take a **local path**
  (sent inside the batch), an existing `media/…` key, or `None` (clears). `.mp3` and `.wav` files are
  checked first, so the extension matches the bytes.
- Limits: 500 ops and 40 MB of media per batch. Split a bigger run.
- Every op is validated first: **if any is invalid, nothing is applied**. After that, ops run in
  order and a failed op (a duplicate, a version conflict) doesn't stop the rest. An op that refers
  to a failed `$N` fails too. An uploaded batch is deleted once applied, but `apply` uploads the
  file again each time, so **don't run `apply` twice on one batch**: new cards are refused as
  duplicates and updates by their version, but card ops (reset, queue, flag) would run again.
- `tango.py status` lists saved batches with no results yet. `_tango.load_results(batch_path)` gives
  a script the new note ids.

One note is one card, so card tools take `note_ids`. `set_due` moves only review cards; a new or
learning card is skipped. `previous_versions` and `tags` replace the whole field: `set_tags` merges
for you, and the apply scripts prepend to the archive.
