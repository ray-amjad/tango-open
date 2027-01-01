"""Load the skill's config.json into a dict, merged over sane defaults.

config.json lives at the skill root and is git-ignored. It holds per-user setup: Tango deck
names, what counts as known vocabulary, flag meanings, podcasts and the work dir. Setup mode
(references/setup.md) writes it. Every script reads it through here, so no script carries a
user-specific value.
"""
from __future__ import annotations

import copy
import json
import os
from pathlib import Path

SKILL_ROOT = Path(__file__).resolve().parent.parent
CONFIG_PATH = SKILL_ROOT / "config.json"

DEFAULTS: dict = {
    "decks": {
        "main": "",       # i+1 cards (one unknown): daily review
        "deferred": "",   # i+2 and above: optional; falls back to main if empty
    },
    # The i+1 diff. Each source is a Tango deck (null = every deck) + the note field to
    # tokenize. We tokenize that field with SudachiPy and record each lemma's highest card
    # interval; a lemma is "known" once that interval >= interval_threshold (21 days is the
    # usual line for a mature card). Read from the local Tango snapshot.
    "known_words": {
        "interval_threshold": 21,
        "cache_hours": 6,  # reuse the scanned known-set for N hours (0 = always rescan)
        "sources": [{"deck": None, "field": "sentence"}],
        # Optional text file, one word per line: words the learner knows without a mature card.
        "extra_words_file": "",
    },
    # Optional frequency list for ranking unknowns (lower line = more frequent).
    # Absent/empty: ranking falls back to source order.
    "jpdb_priority_csv": "",
    # Teaching material whose sentence clips are brought to one speaking speed (see _speed.py:
    # edge silence trimmed, slow clips sped up to 5.2 morae/s, never slowed). A card counts when
    # its source_url contains one of url_contains or it carries one of tags. Empty = nobody.
    "learner_sources": {"url_contains": [], "tags": []},
    "work_dir": "~/sentence-mining",
    # What each flag colour means to this user, and whether the mining modes may touch it.
    # `ignore: true` makes a flag off-limits to `replace_search --flag` / `replace_apply
    # --rehab-flag` unless the caller passes --force-ignored-flag, so cards that are only a
    # record are never swept into a run. An empty map is valid: no flag conventions.
    "flags": {},
    # Leech mode's struggling/recovered cut. Tango tags a card `leech` at its deck's leech
    # threshold and never removes the tag, so it means "gave me trouble once", not "is failing
    # now". A card at or above this interval is treated as recovered: the tag is stripped and
    # its scheduling is left alone.
    "leech": {
        "struggling_interval": 21,  # days; falls back to known_words.interval_threshold
        # A struggling leech whose word is rarer than this frequency rank is not given a new
        # sentence: fighting a word that barely appears costs the most reviews for the least
        # gain. Such cards are deferred, never deleted. 0 / null disables the rule.
        # Needs jpdb_priority_csv.
        "rare_rank_cutoff": 20000,
    },
    # Podcast mode, one entry per show: {slug: {feed_url, cover, diarize, skip_lemmas,
    # skip_substrings}}. See references/podcast-mode.md.
    "podcasts": {},
}


def _deep_merge(base: dict, override: dict) -> dict:
    out = copy.deepcopy(base)
    for k, v in (override or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _deep_merge(out[k], v)
        else:
            out[k] = v
    return out


def _expand_paths(cfg: dict) -> dict:
    expand = lambda p: str(Path(p).expanduser())  # noqa: E731
    for block, k in ((cfg, "jpdb_priority_csv"), (cfg, "work_dir"), (cfg["known_words"], "extra_words_file")):
        if block.get(k):
            block[k] = expand(block[k])
    return cfg


def load_config(required: bool = True) -> dict | None:
    """Return the merged config dict, or None if absent and not required.

    When required and missing, exits with a message pointing at setup.
    """
    if not CONFIG_PATH.exists():
        if required:
            raise SystemExit(
                "No config.json found for sentence-mining.\n"
                "Run `/sentence-mining setup` (or `python3 scripts/setup.py --probe`) "
                "to create it."
            )
        return None
    raw = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    return _expand_paths(_deep_merge(DEFAULTS, raw))


def work_dir(cfg: dict | None = None) -> Path:
    """Where drafts, media, snapshots and batches live; the default when nothing is configured."""
    cfg = cfg or load_config(required=False) or {}
    return Path(cfg.get("work_dir") or DEFAULTS["work_dir"]).expanduser()


def deck_main(cfg: dict) -> str:
    return cfg["decks"].get("main", "") or ""


def deck_deferred(cfg: dict) -> str:
    """Deferred deck, falling back to the main deck when unset."""
    return cfg["decks"].get("deferred", "") or deck_main(cfg)


def leech_interval(cfg: dict) -> int:
    """Interval (days) at or above which a leech-tagged card counts as RECOVERED.

    Defaults to the known-word maturity threshold so the collection has one idea of
    "this has stuck" rather than two that can drift apart."""
    fallback = cfg.get("known_words", {}).get("interval_threshold", 21)
    return int((cfg.get("leech") or {}).get("struggling_interval") or fallback)


def leech_rare_cutoff(cfg: dict) -> int:
    """Frequency rank above which leech mode defers a word instead of re-mining it.
    0 = rule off."""
    return int((cfg.get("leech") or {}).get("rare_rank_cutoff") or 0)


def _flag_entry(cfg: dict, n) -> dict:
    """The config block for flag N. Keys are JSON strings, callers pass ints."""
    entry = (cfg.get("flags") or {}).get(str(n))
    return entry if isinstance(entry, dict) else {}


def flag_meaning(cfg: dict, n) -> str:
    """What this user's flag N means, or "" when nothing is recorded for it."""
    return _flag_entry(cfg, n).get("meaning", "") or ""


def flag_ignored(cfg: dict, n) -> bool:
    """True when flag N is off-limits to the mining modes (cards that are a record and
    must never be swept into a run)."""
    return bool(_flag_entry(cfg, n).get("ignore"))
