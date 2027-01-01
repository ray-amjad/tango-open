#!/usr/bin/env python3
"""SOURCE stage for instructions mode: find every card the learner left a note on.

`ai_instructions` is the field the learner types into while reviewing in Tango — a free-text note to
the next AI pass on that specific card ("the explanation is too hard", "the audio is wrong").

The other scans only see notes on the cards they were asked about (flagged cards, one
audiobook batch). This script sweeps the whole collection, regardless of how the card
was made, whether it's flagged, or what deck it's in.

It decides NOTHING. It reports each card's instruction alongside enough of its current state
(explanation, explanation audio, tags) for the agent to work out what the instruction is
asking for, then hands over to instructions_apply.py — which is also the thing
that CLEARS the instruction, so a one-shot note can't re-fire on the next run.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import analyze  # noqa: E402
from _config import load_config  # noqa: E402
from _tango import SnapshotMissing, notes, select  # noqa: E402

# A standing preference is meant to survive; a one-shot instruction is meant to be consumed.
# We can't tell them apart mechanically, so flag the likely standing ones for the agent to leave.
STANDING_HINTS = ("always", "from now on", "in future", "every time", "never ")


def looks_standing(text: str) -> bool:
    return any(h in text.lower() for h in STANDING_HINTS)


def diagnose(note: dict) -> list[str]:
    """Objective, checkable facts about the card — NOT a reading of the instruction.

    The agent reads the instruction; this just saves it a look at the card to find out whether
    it actually is missing an explanation or its audio.
    """
    facts = []
    if not (note.get("explanation") or "").strip():
        facts.append("explanation_empty")
    if not (note.get("explanation_audio_key") or "").strip():
        facts.append("explanation_audio_missing")

    word = analyze.strip_html(note.get("word_form") or "").strip()
    exp = analyze.strip_html(note.get("explanation") or "").strip()
    # The house style: every explanation opens by naming the word. The TTS is the whole point —
    # an explanation that dives into the definition cold never says the headword out loud.
    if exp and word and word not in exp[: len(word) + 8]:
        facts.append("explanation_not_house_style")
    return facts


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--note-ids", help="Comma-separated Tango note ids to look at (default: every "
                                       "note with a non-empty ai_instructions)")
    ap.add_argument("--output", help="Draft path (default: <work_dir>/instructions.draft.json)")
    args = ap.parse_args()

    cfg = load_config()
    try:
        if args.note_ids:
            hits = select(ids=[x.strip() for x in args.note_ids.split(",") if x.strip()],
                          has_ai_instructions=True, full=True)
        else:
            hits = select(has_ai_instructions=True, full=True)
    except SnapshotMissing as e:
        sys.exit(str(e))
    if not hits:
        print("No cards carry an ai_instruction. ✓  (from the local Tango snapshot)")
        return

    # Shared explanation audio: one of the two cards plays the other's explanation. Tango gives
    # every upload its own media key, but imported cards can still share one.
    audio_users: dict[str, list[str]] = {}
    for n in notes():
        key = (n.get("explanation_audio_key") or "").strip()
        if key:
            audio_users.setdefault(key, []).append(analyze.strip_html(n.get("word_form") or "").strip())

    entries = []
    for n in hits:
        instruction = analyze.strip_html(n["ai_instructions"]).replace("&nbsp;", " ").replace("\xa0", " ").strip()
        facts = diagnose(n)

        ea = (n.get("explanation_audio_key") or "").strip()
        shared = [w for w in audio_users.get(ea, []) if w] if ea else []
        if len(shared) > 1:
            facts.append(f"explanation_audio_shared_with:{'、'.join(shared)}")

        entries.append({
            "noteId": n["id"],
            "deck": n["card"].get("deck"),
            "word": analyze.strip_html(n.get("word_form") or "").strip(),
            "sentence": analyze.strip_html(n.get("sentence") or "").strip(),
            "explanation": analyze.strip_html(n.get("explanation") or "").strip(),
            "explanation_audio_key": ea,
            "tags": n.get("tags", []),
            "ai_instructions": instruction,
            "looks_standing": looks_standing(instruction),
            "facts": facts,
            # the agent fills these in:
            "action": "",          # retts | route | none
            "new_explanation": "",  # only when the instruction asks for a rewrite
            "new_english": "",      # required whenever new_explanation is set (_style gate)
            "route": "",           # main | deferred — only when the instruction asks for a move
        })

    out = Path(args.output or Path(cfg["work_dir"]) / "instructions.draft.json")
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps({"source": "instructions", "entries": entries},
                              ensure_ascii=False, indent=2))

    print(f"{len(entries)} card(s) carry an ai_instruction:\n")
    for e in entries:
        standing = "  [reads as a STANDING preference — honour it, but do NOT clear it]" \
            if e["looks_standing"] else ""
        print(f'  {e["word"]}  ({e["noteId"]}){standing}')
        print(f'    says  : {e["ai_instructions"]}')
        print(f'    facts : {", ".join(e["facts"]) or "none — nothing objectively wrong"}')
        print(f'    sent  : {e["sentence"][:60]}')
        print()
    print(f"Draft: {out}\n")
    print("Now: read each instruction, decide what it's asking for, fill `action` "
          "(+ `new_explanation` / `route`), then run instructions_apply.py — which applies "
          "the change AND clears the instruction so it can't re-fire.")


if __name__ == "__main__":
    main()
