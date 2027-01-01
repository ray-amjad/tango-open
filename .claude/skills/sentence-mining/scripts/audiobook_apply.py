#!/usr/bin/env python3
"""audiobook_apply.py — audiobook mode, step 3. Turns the draft that audiobook_scan.py
produced and the agent filled in into ONE Tango batch (references/tango.md). Nothing is
written here; `tango.py apply` applies the batch.

Per card:

  1. Gemini TTS on the agent-written, house-style explanation, staged under
     <work_dir>/media/audiobook/ and sent inline in the batch.
  2. Overwrite explanation + explanation_audio_key, and stamp the TTS model tag.
  3. Retag with the i-level.
  4. Route: deferred (above i+1 with no rescue, or the lemma already matured elsewhere)
     / leave in main.

Routing is automatic and reported after the fact. Nothing here is destructive: a deck move is a deck move, and this script NEVER suspends a card or tags
one `not-worth-learning`. Tango's review queue is the real gate. (See the comment below on
why the known-word diff only sequences these cards and never vetoes them.)
"""
import argparse
import asyncio
import hashlib
import json
import os
import sys
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from _env import load_skill_env, require_healthy_gemini_key  # noqa: E402
load_skill_env()

from _config import load_config, deck_main, deck_deferred  # noqa: E402
from _media import media_dir  # noqa: E402
from _style import refuse_if_bad_explanations, refuse_if_missing_english  # noqa: E402
from _tango import APPLY_HINT, Batch, SnapshotMissing, by_id, load_snapshot  # noqa: E402
from generate_media_bank import gemini_tts, model_tag  # noqa: E402

I_TAGS = {f"i{n}" for n in range(1, 10)} | {"i?"}

# This script never suspends a card and never tags one `not-worth-learning`. The learner
# mined these words on purpose while reading, so a card that exists is a card they want; the
# i+1 diff influences WHEN they see it (main vs deferred), never WHETHER. A deck move is easy
# to undo; a suspend on a bad diff result is a chosen word vanishing without a trace.
#
# There's also no "processed" tag. Done-ness lives in the fields (audiobook_scan.py's defect
# check), not in a marker tag that can drift, and an external tool may rewrite tags when it
# syncs.


async def tts_one(entry, workdir, sem):
    """Render the explanation. Returns the staged file, or None on failure — a card
    with no explanation audio is still worth its text fix, so we don't abort.
    A file left by an earlier run for the SAME text is reused (the name carries a hash of
    it), so a failed apply costs no second TTS bill and an edited explanation is re-voiced."""
    digest = hashlib.sha1(entry["explanation"].encode("utf-8")).hexdigest()[:8]
    local = workdir / f"audiobook_exp_{entry['noteId']}_{digest}.mp3"
    try:
        if not local.exists():
            await gemini_tts(entry["explanation"], local, sem)
        return local
    except Exception as e:  # noqa: BLE001
        print(f"  ⚠ TTS failed for {entry['word']}: {e}", file=sys.stderr)
        return None


def apply_one(batch, entry, note, cfg, audio_path):
    f = {}
    if entry.get("explanation", "").strip():
        f["explanation"] = entry["explanation"]
        f["english"] = entry["english"]
    if audio_path:
        f["explanation_audio_key"] = audio_path
    if f:
        batch.update(note, entry["word"], **f)

    # Refresh the i-level tag so cards can still be filtered by complexity. A fresh explanation
    # audio also gets the model tag (old tts:: tags dropped), so audio mode's --stale
    # can find it after the next model switch.
    remove = [t for t in note.get("tags", []) if t in I_TAGS and t != entry["i_level"]]
    add = [entry["i_level"]]
    if audio_path:
        remove += [t for t in note.get("tags", []) if t.startswith("tts::") and t != model_tag()]
        add.append(model_tag())
    batch.set_tags(note, add=add, remove=remove)

    # Route — a deck move, and only a deck move.
    if entry["route"] in ("deferred", "rescue"):
        # `rescue` reaching this script means replace mode found nothing easier, so the dense
        # sentence stands — park it in deferred rather than drilling it at i+3. Same for a
        # word whose lemma already matured elsewhere: later, not never.
        if note["card"].get("deck") != deck_deferred(cfg):
            batch.move([note["id"]], deck_deferred(cfg), label=f"defer {entry['word']}")
        return "deferred"
    return "main"


async def main_async(args):
    cfg = load_config()
    draft = json.loads(Path(args.draft).read_text())
    entries = draft["entries"]

    if args.only:
        keep = {x.strip() for x in args.only.split(",")}
        entries = [e for e in entries if e["noteId"] in keep]

    missing = [e["word"] for e in entries if not e.get("explanation", "").strip()]
    if missing and not args.allow_missing_explanations:
        print("These entries have no explanation — the agent must write them first "
              f"(or pass --allow-missing-explanations to retag/route only):\n  {', '.join(missing)}",
              file=sys.stderr)
        sys.exit(1)

    # House-style gate on the non-empty explanations — NOT waivable: a written
    # explanation that doesn't open by naming the word is the #1 defect this very
    # mode exists to fix, so writing one back would be self-defeating.
    refuse_if_bad_explanations(
        [(e["word"], e["explanation"]) for e in entries if e.get("explanation", "").strip()],
        "audiobook_apply.py")
    refuse_if_missing_english(
        [(e["word"], e.get("explanation", ""), e.get("english", "")) for e in entries], "audiobook_apply.py")

    if args.dry_run:
        for e in entries:
            print(f"{e['word']:8} {e['i_level']:3} → {e['route']:8} | {e['route_reason']}")
            print(f"         fixes: {', '.join(e['defects']) or 'none'}")
        print("\nDRY RUN — no TTS, no batch saved, nothing written.")
        return

    # Every update_note carries the note's version, so it must come from a snapshot pulled
    # after the last applied batch (Tango's optimistic lock refuses a stale one).
    try:
        load_snapshot(max_age_hours=12, full=True)
    except SnapshotMissing as e:
        sys.exit(str(e))
    live = {e["noteId"]: by_id(e["noteId"]) for e in entries}
    gone = [e["word"] for e in entries if live[e["noteId"]] is None]
    if gone:
        print(f"Not in the snapshot (deleted since the scan?), skipped: {', '.join(gone)}", file=sys.stderr)
        entries = [e for e in entries if live[e["noteId"]] is not None]

    # Hard pre-flight: refuse a missing/ephemeral GEMINI_API_KEY BEFORE any card is
    # written. Best-effort TTS below only covers genuinely mid-run failures — a key
    # that predictably dies would half-fix the whole batch (text lands, audio silently
    # doesn't).
    if any(e.get("explanation", "").strip() for e in entries):
        require_healthy_gemini_key()

    workdir = media_dir("audiobook")

    sem = asyncio.Semaphore(int(os.environ.get("SM_TTS_CONCURRENCY", "2")))
    needs_tts = [e for e in entries if e.get("explanation", "").strip()]
    audio = dict(zip(
        (e["noteId"] for e in needs_tts),
        await asyncio.gather(*(tts_one(e, workdir, sem) for e in needs_tts)),
    ))

    batch = Batch(f"audiobook-{Path(args.draft).stem}")
    results = defaultdict(list)
    for e in entries:
        results[apply_one(batch, e, live[e["noteId"]], cfg, audio.get(e["noteId"]))].append(e["word"])
    path = batch.save()

    # ---- report what the BATCH holds, never what we meant ----
    # A card whose TTS failed is still in the batch for its text
    # fix, but it is NOT done, and says so.
    incomplete = []
    for e in entries:
        written = bool(e.get("explanation", "").strip())
        had_audio = bool((live[e["noteId"]].get("explanation_audio_key") or "").strip())
        probs = [msg for cond, msg in (
            (not written, "no explanation"),
            (written and not audio.get(e["noteId"]), "NO EXPLANATION AUDIO for the new text"),
            (not written and not had_audio, "no explanation audio"),
        ) if cond]
        if probs:
            incomplete.append((e["word"], probs))

    done = len(entries) - len(incomplete)
    if incomplete:
        print(f"\nAudiobook mode: {done}/{len(entries)} card(s) will be at house standard — "
              f"{len(incomplete)} NOT done:")
        for w, probs in incomplete:
            print(f"  ⚠ {w}: {', '.join(probs)}")
        print("  Re-run this draft once the cause is fixed (staged audio is reused, not re-billed).")
    else:
        print(f"\nAudiobook mode: {len(entries)} card(s) at house standard once the batch is applied.")
    print()
    if results["main"]:
        print(f"  → {deck_main(cfg)} (i+1): {len(results['main'])}")
        print(f"      {'、'.join(results['main'])}")
    if results["deferred"]:
        print(f"  → {deck_deferred(cfg)} (above i+1, or lemma already matured — "
              f"learn later, nothing dropped): {len(results['deferred'])}")
        print(f"      {'、'.join(results['deferred'])}")
    if path:
        print(f"\nBatch: {path}")
        print(f"NOTHING IS WRITTEN YET. Next: {APPLY_HINT.format(batch=path)}, then take a fresh snapshot and "
              "re-run audiobook_scan.py on the same cards: finished ones report zero defects.")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--draft", required=True, help="audiobook.draft.json with explanations filled")
    ap.add_argument("--only", help="Comma-separated Tango note ids — apply just these")
    ap.add_argument("--dry-run", action="store_true", help="Print the plan; no TTS, no batch")
    ap.add_argument("--allow-missing-explanations", action="store_true",
                    help="Retag/route even where the agent left the explanation empty")
    asyncio.run(main_async(ap.parse_args()))


if __name__ == "__main__":
    main()
