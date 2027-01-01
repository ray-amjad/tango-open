#!/usr/bin/env python3
"""queue_cards.py — make finished cards actually SHOW UP for study.

A card can be perfectly built — sentence, audio, house-style explanation, i+1 verified — and
still not appear for months, because a new card lands at the BACK of the main deck's new
queue: behind 1,000 older new cards at 10 a day, that is 100 days. "Pushed 12 cards" is a lie
if none of them surface.

Only ever queues the **main deck** — the i+1 cards. Deferred cards are deferred on
purpose (they're above i+1); dragging them into today's queue defeats the whole point of
routing them there, so this script refuses to touch that deck. Suspended cards are skipped
too: replace mode suspends the cards it retires, and queueing one would drag it back.

  --front   Move just these NEW cards to the front of the main deck's new queue, in the
            order given. They stay new, keep their learning steps, and come in at the
            deck's normal new/day rate ahead of the backlog.

  --back    Leave them at the back (the default for a new card). Reports where that puts
            them, so "they'll show up" is never a guess.

Tango's set_due only moves review cards, so --front is the way to surface a batch of new
ones (or the fail_cards tool, to study them today: pipeline.md §7). A fresh video/topic batch
can be queued in the same apply as its cards with `push.py --queue front`; this script is for
cards that already exist.

Reads the local snapshot; --front writes a batch (see references/tango.md).
"""
import argparse
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from _config import load_config, deck_main  # noqa: E402
from _tango import Batch, SnapshotMissing, by_id, load_results, select  # noqa: E402

NEW_PER_DAY_HINT = "check get_stats due_today.new for the deck's current daily intake"


def resolve(args, main_deck):
    """Snapshot notes from a draft, a batch's results, explicit ids, or a tag; then keep only
    live cards in the main deck."""
    if args.batch:
        ids = [r["result"]["note_id"] for r in load_results(args.batch)
               if r["ok"] and r["op"] == "create_note"]
    elif args.draft:
        d = json.loads(Path(args.draft).read_text())
        # Drafts name their rows differently by mode: the fix modes write `entries`,
        # video/topic mode writes `candidates`. Accept both.
        rows = d.get("entries") or d.get("candidates") or []
        ids = [e.get("noteId") or e.get("note_id") for e in rows]
        ids = [i for i in ids if isinstance(i, str) and i]
        if not ids:
            # A video/topic draft never learns its note ids (the batch creates them), so
            # match its words against the snapshot instead. Pull a fresh one after applying.
            want = {(c.get("lemma"), c.get("reading")) for c in rows}
            words = {w for w, _ in want}
            ids = [n["id"] for n in select(decks=[main_deck]) if n["word_form"] in words]
        if not ids:
            sys.exit(f"{args.draft}: none of its cards are in the snapshot. Apply the batch, "
                     "pull a fresh snapshot, then re-run (or pass --batch <batch.json>).")
    elif args.note_ids:
        ids = args.note_ids.split(",")
    else:
        ids = [n["id"] for n in select(tag=args.tag)]
    notes = [n for n in (by_id(i) for i in ids) if n]
    return [n for n in notes if n["card"]["deck"] == main_deck and n["card"]["queue"] != "suspended"]


def queue_positions(main_deck, ids):
    """1-based positions of `ids` in the main deck's new queue, and the queue length."""
    queue = sorted((n for n in select(decks=[main_deck]) if n["card"]["queue"] == "new"),
                   key=lambda n: n["card"]["new_position"] or 0)
    want = set(ids)
    return [i + 1 for i, n in enumerate(queue) if n["id"] in want], len(queue)


def main():
    ap = argparse.ArgumentParser()
    src = ap.add_mutually_exclusive_group(required=True)
    src.add_argument("--draft", help="A draft JSON: queue the cards it touched")
    src.add_argument("--batch", help="An applied batch file: queue the notes it created")
    src.add_argument("--note-ids", help="Comma-separated Tango note ids")
    src.add_argument("--tag", help="Every note with this tag")
    how = ap.add_mutually_exclusive_group()
    how.add_argument("--front", action="store_true",
                     help="Move these new cards to the front of the new queue (stay new)")
    how.add_argument("--back", action="store_true",
                     help="Leave them at the back of the new queue; report their position")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    cfg = load_config()
    main_deck = deck_main(cfg)
    try:
        notes = resolve(args, main_deck)
    except SnapshotMissing as e:
        sys.exit(str(e))
    if not notes:
        print(f"Nothing to queue in \"{main_deck}\": no matching cards there "
              "(deferred and suspended cards are excluded on purpose).")
        return

    new = [n for n in notes if n["card"]["type"] == "new"]
    words = "、".join(n["word_form"] for n in notes)

    if args.dry_run or not (args.front or args.back):
        pos, total = queue_positions(main_deck, [n["id"] for n in new])
        print(f"{len(notes)} card(s) in \"{main_deck}\", {len(new)} new"
              + (f", at positions {pos[0]}–{pos[-1]} of {total} in the new queue" if pos else "") + ".")
        print("  " + words)
        if not (args.front or args.back):
            print("  Pass --front to bring them forward, or --back to leave them.")
        return

    if not new:
        print("None of these cards are new, so there is no new-card queue to move them in.")
        return

    if args.back:
        pos, total = queue_positions(main_deck, [n["id"] for n in new])
        print(f'{len(new)} new card(s) at positions {pos[0]}–{pos[-1]} of {total} in "{main_deck}" '
              f"({NEW_PER_DAY_HINT}).")
        print("  " + words)
        return

    # Keep the batch's own order: oldest position first.
    ordered = sorted(new, key=lambda n: n["card"]["new_position"] or 0)
    batch = Batch(f"queue-front-{Path(args.draft or args.batch or 'notes').stem}")
    batch.reposition([n["id"] for n in ordered], "front", label="queue front")
    path = batch.save()
    print(json.dumps({"batch": str(path), "cards": len(ordered), "words": words}, ensure_ascii=False))


if __name__ == "__main__":
    main()
