#!/usr/bin/env python3
"""Turn a staged draft into a Tango batch file (see references/tango.md).

Nothing is written here: `tango.py apply` applies the batch. Cards whose (word_form, reading) is already in
the snapshot are left out and reported as duplicates; Tango rejects any that slip
through per op, without stopping the rest of the batch.
"""
import argparse
import json
import os
import re
import sys
from pathlib import Path

# Katakana incl. long-vowel ー and middle dot ・ — used to detect loanwords whose
# reading is just the word itself.
ALL_KATAKANA = re.compile(r"^[゠-ヿ]+$")

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _config import load_config, deck_main
from _style import refuse_if_bad_explanations, refuse_if_missing_english
from _tango import Batch, SnapshotMissing, select
from generate_media_bank import GEMINI_MODEL, model_tag


PERMANENT_TAG_VIDEO = "claude-sentence-mining"
PERMANENT_TAG_BANK = "claude-sentence-bank"


def build_note(candidate, source_url, permanent_tag, source_id=None, extra_tags=None):
    speaker = candidate.get("speaker")
    # Prepend a small speaker prefix to the sentence so the card shows who's
    # talking. Skip if no diarization data.
    sentence_text = candidate["sentence"]
    if speaker:
        sentence_text = f"<b>{speaker}:</b> {sentence_text}"

    # Tags policy: claude-* permanent tag plus the i-level (i1, i2, i3, i?…) so
    # cards can be filtered by complexity. Other contextual data (speaker, bank_id,
    # source_id, source_url, auto-mined date) lives in the draft JSON for debugging
    # only — those don't ride along into Tango.
    tags = [permanent_tag]
    i_level = candidate.get("i_level", "").strip()
    if i_level:
        tags.append(i_level)
    # `extra_tags` is the one sanctioned exception to the "no per-run context in
    # tags" rule above: podcast mode's episode tag, which shows in the browser
    # which episodes have been mined. It is opt-in per draft, so no other mode grows a tag tree.
    for t in (extra_tags or []) + list(candidate.get("extra_tags") or []):
        t = str(t).strip()
        if t and t not in tags:
            tags.append(t)

    sentence_audio_file = candidate.get("sentenceAudio_file", "")
    picture_file = candidate.get("picture_file", "")
    explanation_audio_file = candidate.get("explanationAudio_file", "")
    # Which engine voiced the explanation, so a model switch can find the old audio.
    # Every mode's explanation TTS runs through generate_media_bank's GEMINI_MODEL.
    if explanation_audio_file:
        tags.append(model_tag(GEMINI_MODEL))

    # For all-katakana loanwords (アバウト, アメリカーノ…) the reading is just the
    # word itself, so mirror it rather than leaving the field blank.
    word = candidate["lemma"]
    reading = candidate.get("reading", "")
    if ALL_KATAKANA.match(word):
        reading = word
    else:
        # SudachiPy hands readings over in katakana (ミオロス); cards carry hiragana (みおろす).
        reading = "".join(chr(ord(ch) - 0x60) if "ァ" <= ch <= "ヶ" else ch for ch in reading)

    fields = {
        "word_form": word,
        "reading": reading,
        "sentence": sentence_text,
        "explanation": candidate.get("explanation", ""),
        "english": candidate.get("english", ""),
        "source_url": source_url,
        "tags": tags,
    }
    # *_file fields hold absolute paths of staged media (see _media.keep); Batch sends them inline.
    for key, path in (("sentence_audio_key", sentence_audio_file), ("picture_key", picture_file),
                      ("explanation_audio_key", explanation_audio_file)):
        if path:
            if not Path(path).is_absolute() or not Path(path).exists():
                raise SystemExit(f"{candidate['lemma']}: {key} file {path!r} is not a staged local file; re-run the media step")
            fields[key] = Path(path)
    return fields


def add_to_batch(batch, candidate, source_url, permanent_tag, source_id=None, extra_tags=None):
    """create_note op for one candidate; returns its "$N" ref."""
    fields = build_note(candidate, source_url, permanent_tag, source_id, extra_tags)
    return batch.create_note(f"{fields['word_form']} [{candidate.get('i_level', '')}]",
                             deck=candidate.get("deck") or None, **fields)


def existing_keys():
    """(word_form, reading) pairs already in Tango, from the snapshot."""
    return {(n["word_form"], n["reading"]) for n in select()}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--draft", required=True)
    ap.add_argument("--name", default=None, help="Batch name (default: the draft's file name).")
    ap.add_argument("--queue", choices=["front", "back"], required=True,
                    help="Where the main-deck cards go in the new queue. Ask the learner (pipeline.md §QUEUE); "
                         "front adds a reposition op to the same batch.")
    args = ap.parse_args()

    with open(args.draft, encoding="utf-8") as f:
        data = json.load(f)

    permanent_tag = PERMANENT_TAG_BANK if data.get("source") == "bank-search" else PERMANENT_TAG_VIDEO

    # House-style gate: refuse the whole batch before anything is built.
    refuse_if_bad_explanations(
        [(c["lemma"], c.get("explanation", "")) for c in data["candidates"]], "push.py")
    refuse_if_missing_english(
        [(c["lemma"], c.get("explanation", ""), c.get("english", "")) for c in data["candidates"]], "push.py")

    try:
        have = existing_keys()
    except SnapshotMissing as e:
        sys.exit(str(e))

    main_deck = deck_main(load_config())
    batch = Batch(args.name or Path(args.draft).stem)
    to_front = []
    duplicates = []
    for c in data["candidates"]:
        fields = build_note(c, data.get("source_url", ""), permanent_tag, data.get("source_id"), data.get("extra_tags"))
        if (fields["word_form"], fields["reading"]) in have:
            duplicates.append(c["lemma"])
            continue
        ref = batch.create_note(f"{fields['word_form']} [{c.get('i_level', '')}]", deck=c.get("deck") or None, **fields)
        # Only the main deck is ever queued forward: deferred cards are above i+1 on purpose.
        if (c.get("deck") or main_deck) == main_deck:
            to_front.append(ref)

    if args.queue == "front":
        batch.reposition(to_front, "front", label="queue front")

    path = batch.save(Path(args.draft).expanduser().resolve().parent)
    print(json.dumps({"batch": str(path) if path else None, "cards": len(batch) - (args.queue == "front" and bool(to_front)),
                      "queued_front": len(to_front) if args.queue == "front" else 0, "duplicates": duplicates},
                     ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
