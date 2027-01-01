#!/usr/bin/env python3
"""ENGLISH FILL — find cards with an explanation but no `english`, and write it.

Every card carries `english`: the English version of its Japanese explanation, with the
sentence quoted and translated, hidden until tapped. Every write path refuses an explanation
without English (_style.refuse_if_missing_english); this script backfills cards made elsewhere
(imports, other tools) and catches anything that slips through.

  # 1. list the gap from the FULL snapshot (tango.py snapshot)
  python3 scripts/english_fill.py scan                  # -> <work_dir>/english/todo.json

  # 2. the agent fills each entry's "english" inline (references/english.md), in chunks

  # 3. build one batch of english-only updates (version-checked against a fresh snapshot)
  python3 scripts/english_fill.py apply --draft <work_dir>/english/todo.json

Only `english` is written. A card that gained English since the scan is skipped, so a
re-run never overwrites what is already there.
"""
import argparse
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _config import work_dir  # noqa: E402
from _style import english_offenders, strip_html  # noqa: E402
from _tango import Batch, SnapshotMissing, by_id, load_snapshot  # noqa: E402


def out_dir() -> Path:
    d = work_dir() / "english"
    d.mkdir(parents=True, exist_ok=True)
    return d


def missing(n: dict) -> bool:
    return bool((n.get("explanation") or "").strip()) and not strip_html(n.get("english") or "").strip()


def scan(args):
    snap = load_snapshot(full=True)
    rows = [n for n in snap["notes"] if missing(n)]
    # Cards due soonest first: review/learning, then new by queue position.
    rows.sort(key=lambda n: (n["card"].get("type") == "new", n["card"].get("due_day") or 0,
                             n["card"].get("new_position") or 0))
    if args.limit:
        rows = rows[: args.limit]
    entries = [{
        "note_id": n["id"],
        "word": n["word_form"],
        "reading": n.get("reading", ""),
        "sentence": strip_html(n.get("sentence") or "").strip(),
        "explanation": strip_html(n.get("explanation") or "").strip(),
        "english": "",  # <- the agent fills this in (references/english.md)
    } for n in rows]
    out = Path(args.out) if args.out else out_dir() / "todo.json"
    # Carry over English already written for an entry whose explanation hasn't changed,
    # so a re-scan after a fresh pull only leaves the NEW gaps to write.
    done = {}
    if out.exists():
        for e in json.loads(out.read_text()).get("entries", []):
            if (e.get("english") or "").strip():
                done[(e["note_id"], e["explanation"])] = e["english"]
    for e in entries:
        e["english"] = done.get((e["note_id"], e["explanation"]), "")
    out.write_text(json.dumps({"snapshot": snap.get("exported_at"), "entries": entries},
                              ensure_ascii=False, indent=1))
    todo = sum(1 for e in entries if not e["english"])
    print(f"{len(entries)} card(s) with an explanation but no English ({todo} still to write) -> {out}")


def apply(args):
    try:
        load_snapshot(full=True, max_age_hours=args.max_age_hours)
    except SnapshotMissing as e:
        sys.exit(str(e))
    entries = json.loads(Path(args.draft).read_text())["entries"]
    todo = [e for e in entries if (e.get("english") or "").strip()]
    if len(todo) < len(entries):
        print(f"  {len(entries) - len(todo)} entr(ies) still have no English; skipped this run.")
    bad = english_offenders([(e["word"], e["explanation"], e["english"]) for e in todo])
    if bad:
        for w, why in bad:
            print(f"   · {w}: {why}", file=sys.stderr)
        sys.exit(f"⛔ {len(bad)} English entr(ies) fail the house shape; fix them and re-run.")

    batch, skipped = Batch(args.name), []
    for e in todo:
        note = by_id(e["note_id"])
        if note is None or not missing(note):
            skipped.append(e["word"])
            continue
        batch.update(note, f"english {e['word']}", english=e["english"].strip())
    if skipped:
        print(f"  skipped {len(skipped)} (gone, or already has English): {', '.join(skipped[:20])}")
    if not len(batch):
        sys.exit("Nothing to write.")
    print(f"{len(batch)} update(s) -> {batch.save()}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("scan")
    s.add_argument("--limit", type=int, default=0)
    s.add_argument("--out")
    a = sub.add_parser("apply")
    a.add_argument("--draft", required=True)
    a.add_argument("--name", default="english-fill")
    a.add_argument("--max-age-hours", type=float, default=2.0,
                   help="Refuse an older snapshot: each update carries the note's version.")
    args = ap.parse_args()
    {"scan": scan, "apply": apply}[args.cmd](args)


if __name__ == "__main__":
    main()
