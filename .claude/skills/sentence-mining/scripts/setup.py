#!/usr/bin/env python3
"""Setup helper for the sentence-mining skill.

  --probe      Print as JSON everything setup mode needs: whether Tango answers and which decks
               it has, the local snapshot, CLI tools, Python packages, which API keys are set
               (never their values), and the current config. The agent reads this, asks a few
               questions and writes config.json (references/setup.md).

  --validate   Check config.json: decks exist, known-word fields exist, podcast entries are usable.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import re
import shutil
import sys
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _config import CONFIG_PATH, load_config
from _env import SKILL_KEYS, load_skill_env
from _tango import FIELDS, SnapshotMissing, load_snapshot, snapshot_age_hours
from tango import TangoError, call, direct_target

TOOLS = ("curl", "ffmpeg", "ffprobe", "yt-dlp")
PACKAGES = ("sudachipy", "sudachidict_core", "google.genai")


def snapshot_facts() -> dict:
    try:
        snap = load_snapshot()
    except SnapshotMissing as e:
        return {"present": False, "error": str(e)}
    decks: dict[str, int] = {}
    for n in snap["notes"]:
        decks[n["card"]["deck"]] = decks.get(n["card"]["deck"], 0) + 1
    return {"present": True, "age_hours": round(snapshot_age_hours(snap), 1), "lean": snap.get("lean"),
            "notes": len(snap["notes"]), "decks_with_cards": decks}


def tango_facts() -> dict:
    """The direct connection (TANGO_URL + TANGO_MCP_TOKEN). Optional: the agent's own `tango`
    MCP server does the same job."""
    try:
        if not direct_target():
            return {"configured": False}
        decks = call("get_stats", {"days": 1}, timeout=30)["decks"]
        return {"configured": True, "ok": True, "decks": [d["name"] for d in decks]}
    except TangoError as e:
        return {"configured": True, "ok": False, "error": str(e)}


def has_package(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except ModuleNotFoundError:  # a dotted name whose parent is missing
        return False


def probe() -> dict:
    load_skill_env()
    return {
        "config_path": str(CONFIG_PATH),
        "config_exists": CONFIG_PATH.exists(),
        "current_config": load_config(required=False),
        "tango_direct": tango_facts(),
        "tango_snapshot": snapshot_facts(),
        "tools": {t: bool(shutil.which(t)) for t in TOOLS},
        "python_packages": {p: has_package(p) for p in PACKAGES},
        "keys_set": {k: bool(os.environ.get(k)) for k in SKILL_KEYS},
    }


def validate() -> dict:
    cfg = load_config(required=False)
    if cfg is None:
        return {"ok": False, "problems": ["config.json does not exist"], "notes": []}
    problems, hints = [], []
    if not cfg.get("flags"):
        hints.append("flags is empty: fine, but nothing protects a record-only flag from `replace_search --flag N`.")

    # The snapshot only names decks that hold cards, so an empty deck is a problem only when
    # Tango itself was asked.
    live, snap = tango_facts(), snapshot_facts()
    decks = set(live.get("decks") or [])
    if not decks and snap["present"]:
        decks = set(snap["decks_with_cards"])
    if live.get("error"):
        hints.append(f"Tango was not checked directly: {live['error']}")
    if not snap["present"]:
        hints.append(snap["error"])

    def check_deck(label, name):
        if name in decks:
            return
        if live.get("ok"):
            problems.append(f"{label} {name!r} is not a Tango deck (have: {sorted(decks)}); make it with create_deck")
        else:
            hints.append(f"{label} {name!r} has no cards in the snapshot: check with get_stats that the deck exists")

    for which in ("main", "deferred"):
        name = cfg["decks"].get(which)
        if name:
            check_deck(f"decks.{which}", name)
        elif which == "main":
            problems.append("decks.main is empty (required)")
    for src in cfg["known_words"].get("sources", []):
        if src.get("field") not in FIELDS:
            problems.append(f"known_words source field {src.get('field')!r} is not a Tango field")
        if src.get("deck"):
            check_deck("known_words source deck", src["deck"])
    for label, path in (("jpdb_priority_csv", cfg.get("jpdb_priority_csv")),
                        ("known_words.extra_words_file", cfg["known_words"].get("extra_words_file"))):
        if path and not Path(path).is_file():
            problems.append(f"{label}: {path} does not exist")
    for slug, show in (cfg.get("podcasts") or {}).items():
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", slug):
            problems.append(f"podcasts.{slug}: use lower-case letters, digits and hyphens for the name")
        if not str(show.get("feed_url", "")).startswith(("https://", "http://")):
            problems.append(f"podcasts.{slug}.feed_url must be an http(s) RSS feed URL")
    return {"ok": not problems, "problems": problems, "notes": hints}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--probe", action="store_true", help="the default")
    ap.add_argument("--validate", action="store_true")
    args = ap.parse_args()
    out = validate() if args.validate else probe()
    print(json.dumps(out, ensure_ascii=False, indent=2))
    if args.validate and not out["ok"]:
        sys.exit(1)


if __name__ == "__main__":
    main()
