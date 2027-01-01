#!/usr/bin/env python3
"""Queue audit: what the learner is about to study today, and which of those cards are incomplete.

Old imports and cards made before the house standard can reach the study queue bare: no
explanation, no English, no explanation audio, sometimes no sentence audio. Nothing else looks
at the cards that are actually due, so this does. It reads a FULL snapshot (lean has no
explanation/english) and lists, for the main deck, every card due today (learning, plus
reviews whose due_day <= today_day) with its defects.

    python3 queue_audit.py                 # main deck, today
    python3 queue_audit.py --days 3        # also cards due in the next 3 days
    python3 queue_audit.py --json out.json # machine-readable, for a replace-mode run

Fix what it finds with replace mode (`replace_search.py --note-ids`): a bare card usually
also has a weak sentence. Replace resets the card to new, so if it was failed or in learning,
run `fail_cards` on it again afterwards (pipeline.md §QUEUE).
"""
import argparse
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _config import load_config
from _tango import load_snapshot, select

TAG = re.compile(r"<[^>]+>")


def defects(n: dict) -> list[str]:
    d = []
    if not TAG.sub("", n.get("explanation") or "").strip():
        d.append("no_explanation")
    if not TAG.sub("", n.get("english") or "").strip():
        d.append("no_english")
    if not n.get("explanation_audio_key"):
        d.append("no_explanation_audio")
    if not n.get("sentence_audio_key"):
        d.append("no_sentence_audio")
    if len(TAG.sub("", n.get("sentence") or "")) < 8:
        d.append("short_sentence")
    return d


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=0, help="also include reviews due within N days")
    ap.add_argument("--json", help="write the defective cards here")
    args = ap.parse_args()

    cfg = load_config()
    snap = load_snapshot(full=True)
    today = snap["today_day"]
    main_deck = cfg["decks"]["main"]

    due, bad = 0, []
    for n in select(deck=main_deck):
        c = n.get("card") or {}
        q = c.get("queue")
        if not (q == "learning" or (q == "review" and (c.get("due_day") or 10**9) <= today + args.days)):
            continue
        due += 1
        d = defects(n)
        if d:
            bad.append({"note_id": n["id"], "word": TAG.sub("", n.get("word_form") or ""),
                        "queue": q, "defects": d,
                        "sentence": TAG.sub("", n.get("sentence") or "")[:60]})

    print(f"{due} card(s) due in {main_deck} (today_day {today}, +{args.days}d) · {len(bad)} incomplete")
    for b in bad:
        print(f"  {b['note_id']}  {b['word']} [{b['queue']}] {','.join(b['defects'])} | {b['sentence']}")
    if args.json:
        with open(args.json, "w") as f:
            json.dump(bad, f, ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
