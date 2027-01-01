# Setup mode: write `config.json`

Goal: a `<skill-dir>/config.json` that tells every script the learner's decks, known-word sources,
flag meanings and work dir. Come here when asked to set up, or whenever `config.json` is missing.
It is git-ignored, like `.env`: never commit either.

## 1. Install and connect

```bash
cd <skill-dir>
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt    # or: uv venv && uv pip install -r requirements.txt
cp .env.example .env
```

Have the learner put the keys in `.env` themselves (SKILL.md "Requirements" says which mode needs
which), so they never pass through the chat. Run every script with the Python the packages are in
(`.venv/bin/python scripts/…`; the docs write `python3`).

## 2. Snapshot and probe

```bash
python3 scripts/tango.py snapshot        # tango.md, including the way without TANGO_URL
python3 scripts/setup.py --probe
```

`--probe` prints what is present: the connection and deck names (`tango_direct`), the snapshot, CLI
tools, Python packages, which keys are set, and the current config. Say exactly what is missing and
how to install it; `ffmpeg` and `yt-dlp` come from the system's package manager.

## 3. Ask

Offer defaults so the learner mostly confirms.

1. **Decks.** `main` holds i+1 cards, `deferred` holds cards whose sentence is still too hard. A Tango
   started with `scripts/init.mjs` has both, as "Main" and "Deferred". If there is no deferred deck,
   offer to make one:
   ```bash
   python3 scripts/tango.py call create_deck '{"name": "Deferred"}'     # or the create_deck tool
   ```
   It is safe to repeat. With `deferred` left empty, everything goes to `main`.
2. **Known words.** Default: every deck's `sentence` field, `interval_threshold` 21 days
   ([known-words.md](known-words.md)). **If the collection is new but the learner isn't**, nothing
   counts as known yet and nearly every sentence looks too hard: ask for a word list and set
   `known_words.extra_words_file`.
3. **Flags.** What each colour means, and which must never be mined (`ignore: true`).
4. **Frequency list** (optional). `jpdb_priority_csv`: a file with a header line, then one dictionary
   form per line, most frequent first. It ranks candidates and powers leech mode's rare-word rule.
5. **Work dir.** Default `~/sentence-mining`, outside the repository.

## 4. Write and validate

Write `config.json` in the shape of `config.example.json`, then:

```bash
python3 scripts/setup.py --validate
```

Fix its `problems`; `notes` are only advice. Say what was written, then go on with the original
request.
