# Anki → Tango

Copies one note type out of an Anki collection: notes, cards, full review history, FSRS state, media and pitch accent. Every script
works on a temporary copy; the collection itself is never written to.

**Loading with `--reset` replaces everything in the Tango it loads into**, sample cards and decks included.

## 1. Describe the note type

```bash
cp import/config.example.json import/config.json
```

Set `note_type` to the note type's name in Anki, `timezone` to Anki's, and map Tango's fields (left) to the note type's field names (right).
`word_form`, `reading` and `sentence` matter most; use `null` for what it doesn't have. To see the names: Anki → Browse → select a
card → Fields. Only the note type's first card template is imported. For several note types, pick the main one; the script takes one at a time.

`timezone` and the `TZ_OFFSET_HOURS` in `src/lib/time.ts` should be the same place.

## 2. Export

Sync, then quit Anki. Needs `ffmpeg` and either `uv` or Python 3.10+ with venv (`python3-venv` on Debian and Ubuntu); the script installs the packages `anki` and `nh3` into `import/.venv`.

```bash
import/run.sh "$HOME/Library/Application Support/Anki2/User 1/collection.anki2"   # macOS
import/run.sh "$HOME/.local/share/Anki2/User 1/collection.anki2"                  # Linux
```

| Step | Script | Output in `import/out/` |
|---|---|---|
| media | `media.py` | `media.jsonl`, `media_map.json`, `media_missing.json`, `r2/media/<sha256>.<ext>` (links) |
| pitch | `pitch.py` | `pitch_dict.jsonl`, `note_pitch.json` |
| export | `export.py` | `settings`, `deck_configs`, `decks`, `notes`, `cards`, `reviews` (`.jsonl`), `parity.jsonl`, `parity_meta.json`, `export_report.json` |

Read the summary with the learner: the counts, and media that was not found.

## 3. Load it locally and look

```bash
pnpm db:migrate:local
pnpm preview                  # leave it running
pnpm import:local --reset     # in a second terminal
pnpm media:local              # the audio and pictures of the cards due now and next, not all of them
```

`load.ts` compares row counts with the files, and each deck's new, learning and due counts with Anki's at the time of the export. Any
difference makes it exit 1. Other flags: `--only=notes,cards`, `--check` (compare only), `--no-parity`, `--url=…`.

## 4. Load the deployed one

On every device, finish reviewing and sync first; then quit Anki and export again, so nothing is missing. Media goes up with
[rclone](https://rclone.org/s3/#cloudflare-r2), with a remote named `r2` that holds the R2 key from SETUP.md:

```bash
rclone copy --copy-links --transfers 32 --checkers 64 --ignore-existing import/out/r2/media r2:tango-media/media
node --experimental-strip-types import/load.ts --url=https://<your tango> --reset
```

From then on review in Tango only: the two don't sync.

## What the export does

- **Ids** are made from Anki's (`n_<note>`, `c_<card>`, `r_<review>`, `d_<deck>`), so running it again gives the same ones.
- **Media** is found in every field, hashed and named `media/<sha256>.<ext>`. WAV becomes MP3. References in HTML become `/m/<key>`.
- **HTML** is cleaned with an allow-list (nh3); scripts, handlers and `javascript:` links go.
- **Cards** keep due day, learning step, position, flags, stability and difficulty. Without FSRS in Anki, the state is worked out the way
  Anki does when FSRS is turned on.
- **Reviews**: every row of the log, plus one `import_baseline` row per card with the state it came in with.
- **Pitch**: the note's own pitch field if it can be read, else [Kanjium](data/SOURCE.md) by word and reading. Never by the word
  alone, which gives wrong readings. `pitch_backfill.py` can fill more from Wadoku, UniDic and OpenJTalk (its header says how).
- **Parity**: for every studied card, the next intervals Anki itself would give. With the files still in `import/out/`,
  `pnpm test:parity` checks Tango's scheduler against them.
