#!/usr/bin/env python3
"""WRITE stage for instructions mode: act on the learner's note, then CLEAR it.

Takes the draft from instructions_scan.py with the agent's `action` filled in per entry and
turns it into ONE Tango batch (references/tango.md) that applies it and then blanks
`ai_instructions` — because an instruction that survives the pass that honoured it re-fires on
every future run, and the learner ends up being asked about a card that is already fixed. Clearing is not a courtesy here; it is what makes the field a queue rather than a pile.

The one exception is a STANDING preference ("always keep this card's sentence short"), which
is meant to outlive the pass that read it. The scan flags those; this script leaves them.

`action` is a comma-separated list, so one card can do several things:

  retts   regenerate the explanation audio. Writes `new_explanation` first if the agent supplied
          one. The staged file is keyed on the NOTE ID, never on the source sentence: two words
          mined from one sentence would collide on a single audio file and read each other's
          explanations out loud. Tango then stores it under its own key.
  route   move the card between the main and deferred decks. A deck move and only a deck move —
          nothing here suspends a card or tags it not-worth-learning. The diff decides SEQUENCING, never WORTH.
  none    the instruction needed no change to the card (or the agent couldn't act on it safely).
          With `none` the instruction is left in place unless --clear-anyway is passed — an
          instruction you didn't act on is not an instruction you've honoured.
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from _config import deck_deferred, deck_main, load_config  # noqa: E402
from _media import media_dir  # noqa: E402
from _style import refuse_if_bad_explanations, refuse_if_missing_english  # noqa: E402
from _env import load_skill_env, require_healthy_gemini_key  # noqa: E402
from _tango import APPLY_HINT, Batch, SnapshotMissing, by_id, load_snapshot, select  # noqa: E402
from generate_media_bank import gemini_tts, model_tag  # noqa: E402

VALID = {"retts", "route", "none"}


async def retts_one(entry, workdir, sem):
    """Render the explanation to a note-id-keyed file. Returns the staged path, or None.
    The name also carries a hash of the text, so a re-run after a failed apply reuses the
    file instead of paying for the TTS again, and a rewritten text is re-voiced."""
    text = entry.get("new_explanation", "").strip() or entry.get("explanation", "").strip()
    if not text:
        print(f"  ⚠ {entry['word']} — retts asked for but there's no explanation text to speak",
              file=sys.stderr)
        return None
    digest = hashlib.sha1(text.encode("utf-8")).hexdigest()[:8]
    local = workdir / f"sm_explain_{entry['noteId']}_{digest}.mp3"
    try:
        if not local.exists():
            await gemini_tts(text, local, sem)
        return local
    except Exception as e:  # noqa: BLE001
        print(f"  ⚠ {entry['word']} — TTS failed: {e}", file=sys.stderr)
        return None


def apply_one(batch, entry, note, cfg, audio_path):
    actions = {a.strip() for a in entry["action"].split(",") if a.strip()}
    f, did = {}, []

    if "retts" in actions:
        if entry.get("new_explanation", "").strip():
            f["explanation"] = entry["new_explanation"].strip()
            f["english"] = entry["new_english"].strip()
            did.append("explanation rewritten")
        if audio_path:
            f["explanation_audio_key"] = audio_path
            did.append("explanation audio regenerated")
            batch.set_tags(note, add=[model_tag()],
                           remove=[t for t in note.get("tags", []) if t.startswith("tts::") and t != model_tag()])

    if f:
        batch.update(note, entry["word"], **f)

    if "route" in actions and entry.get("route"):
        deck = deck_deferred(cfg) if entry["route"] == "deferred" else deck_main(cfg)
        if note["card"].get("deck") != deck:
            batch.move([note["id"]], deck, label=f"route {entry['word']}")
        did.append(f"→ {deck}")

    return did, actions


def clear_instruction(batch, entry, note, actions, clear_anyway, tts_failed):
    """Blank the field so a one-shot note can't re-fire. Standing preferences survive.
    Rides in the same update_note as the fix, so the note is never cleared without it."""
    if entry.get("looks_standing"):
        return "kept (standing preference)"
    if tts_failed:
        return "kept (retts failed — re-run to retry)"
    if "none" in actions and not clear_anyway:
        return "kept (no action taken — pass --clear-anyway to drop it)"
    batch.update(note, entry["word"], ai_instructions="")
    return "cleared"


async def main_async(args):
    cfg = load_config()
    draft = json.loads(Path(args.draft).read_text())
    entries = draft["entries"]
    if args.only:
        want = {x.strip() for x in args.only.split(",")}
        entries = [e for e in entries if e["noteId"] in want]

    blank = [e["word"] for e in entries if not e.get("action", "").strip()]
    if blank:
        sys.exit(f"These entries have no `action` — the agent must decide what the instruction is "
                 f"asking for first:\n  {', '.join(blank)}")
    bad = [f'{e["word"]}: {a}' for e in entries
           for a in e["action"].split(",") if a.strip() and a.strip() not in VALID]
    if bad:
        sys.exit(f"Unknown action(s): {', '.join(bad)}\nValid: {', '.join(sorted(VALID))}")

    # House-style gate on whatever text retts would speak — a rewrite that doesn't open
    # by naming the word, OR an existing explanation that never did, would re-record the
    # exact defect the note is complaining about. Empty text keeps its own per-entry
    # warn in retts_one (it means "no text to speak", not a style violation). Runs for
    # --dry-run too, so the plan is honest.
    refuse_if_bad_explanations(
        [(e["word"], e.get("new_explanation", "").strip() or e.get("explanation", ""))
         for e in entries if "retts" in e["action"]],
        "instructions_apply.py (retts)", allow_empty=True, allow_long=True)
    # A rewritten explanation needs its English rewritten too (the old one no longer matches).
    refuse_if_missing_english(
        [(e["word"], e.get("new_explanation", ""), e.get("new_english", "")) for e in entries],
        "instructions_apply.py (new_explanation)")

    # Every update_note carries the note's version, so it must come from a snapshot pulled
    # after the last applied batch (Tango's optimistic lock refuses a stale one). The dry
    # run builds the same batch without saving it, so it reads the snapshot too.
    try:
        load_snapshot(max_age_hours=None if args.dry_run else 12, full=True)
    except SnapshotMissing as e:
        sys.exit(str(e))
    live = {e["noteId"]: by_id(e["noteId"]) for e in entries}
    gone = [e["word"] for e in entries if live[e["noteId"]] is None]
    if gone:
        print(f"Not in the snapshot (deleted since the scan?), skipped: {', '.join(gone)}", file=sys.stderr)
        entries = [e for e in entries if live[e["noteId"]] is not None]

    audio = {}
    needs = [e for e in entries if "retts" in e["action"]]
    if needs:
        load_skill_env()
        if not args.dry_run:
            # Hard pre-flight: a retts on a missing/ephemeral key would silently strand
            # the card without audio — the exact defect retts exists to fix.
            require_healthy_gemini_key()
        workdir = media_dir("instructions")
        sem = asyncio.Semaphore(3)  # Gemini free tier is 10 RPM.
        if not args.dry_run:
            audio = dict(zip((e["noteId"] for e in needs),
                             await asyncio.gather(*(retts_one(e, workdir, sem) for e in needs))))

    print(f"{'DRY RUN — no TTS, no batch saved, nothing written' if args.dry_run else 'Instructions mode'}\n")
    batch = Batch(f"instructions-{Path(args.draft).stem}")
    cleared = set()
    for e in entries:
        note = live[e["noteId"]]
        did, actions = apply_one(batch, e, note, cfg, audio.get(e["noteId"]))
        if args.dry_run and "retts" in actions:
            did.append("explanation audio would be regenerated")
        tts_failed = not args.dry_run and "retts" in actions and not audio.get(e["noteId"])
        state = clear_instruction(batch, e, note, actions, args.clear_anyway, tts_failed)
        if state == "cleared":
            cleared.add(e["noteId"])
        print(f'  {e["word"]}')
        print(f'    said : {e["ai_instructions"]}')
        print(f'    did  : {"; ".join(did) or "nothing"}')
        print(f'    note : {state}')
        print()

    if args.dry_run:
        return
    path = batch.save()
    left = [n for n in select(has_ai_instructions=True) if n["id"] not in cleared]
    print(f"{len(entries)} card(s) handled ✓   "
          f"{len(left)} instruction(s) still outstanding in the collection once this batch is applied.")
    if path:
        print(f"\nBatch: {path}")
        print(f"NOTHING IS WRITTEN YET. Next: {APPLY_HINT.format(batch=path)}, then take a fresh snapshot.")


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--draft", required=True, help="instructions.draft.json with `action` filled")
    ap.add_argument("--only", help="Comma-separated Tango note ids — apply a subset")
    ap.add_argument("--dry-run", action="store_true", help="Print the plan; no TTS, no batch")
    ap.add_argument("--clear-anyway", action="store_true",
                    help="Clear the instruction even on entries actioned `none`")
    asyncio.run(main_async(ap.parse_args()))


if __name__ == "__main__":
    main()
