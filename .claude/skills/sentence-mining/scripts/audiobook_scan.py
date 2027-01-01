#!/usr/bin/env python3
"""audiobook_scan.py — audiobook mode, step 1.

Cards made by an external audiobook tool (tagged `audiobook`) arrive in Tango already
carrying a sentence and its audiobook audio, but they are NOT house standard: the explanation
opens cold on the definition instead of naming the word, and there's no explanation
TTS. Worse, nothing checks them against the learner's known words,
so a word learned years ago and a sentence far above i+1 land in the main deck next to genuinely useful cards.

This script does the *diagnosis*. Two jobs:

  --groups   Discovery. Buckets audiobook cards by book and reports how many in each
             still need work. The agent uses this to ask which batch to run: the
             mode never guesses which book was meant.

  --book B / --all / --added-days N / --note-ids a,b
             Scan. For every audiobook card selected (from the local Tango snapshot), emit an audiobook-draft JSON with:

               defects[]  what's off-standard (drives the fixes in audiobook_apply)
               route      main | rescue | deferred   (the auto-routing decision)
               i_level    unknowns in the sentence, counting the target word itself

Routing reuses analyze.py's known-word diff verbatim, so "known" means what it means
everywhere else in the skill: some card carrying that lemma has an interval >=
config.known_words.interval_threshold.

There is deliberately NO `retire` route here. The diff decides SEQUENCING (see it later),
never WORTH: the learner mined these words on purpose while reading, so an already-known
lemma goes to `deferred`, not to a suspend. The diff is also wrong sometimes: a needless
deferral is easy to undo, a needless suspend is a chosen word vanishing silently.

  main     -> clean i+1: the target is the only thing the learner doesn't know.
  rescue   -> the sentence has unknowns BEYOND the target, so it's above i+1. Send the word
              back through the cascade for an easier sentence; keep the card either way.
  deferred -> above i+1 with no easier sentence anywhere, or the lemma already matured on
              another card. Later, not never.

This script deliberately decides nothing about the explanation TEXT. The agent writes those
inline in house style, because that needs Japanese fluency a script doesn't have.
"""
import argparse
import json
import os
import sys
import time
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from _config import load_config, deck_main, deck_deferred  # noqa: E402
from _tango import SnapshotMissing, select  # noqa: E402
import analyze  # noqa: E402
from analyze import (  # noqa: E402  — the SAME known-word diff video mode uses
    extract_kanji_stem,
    get_known_intervals,
    is_card_worthy,
    is_content_word,
    is_proper_noun,
    kata_to_hira,
    load_mature_kanji_stems,
    strip_furigana,
    strip_html,
    strip_speaker_labels,
    tokenize,
)

AUDIOBOOK_TAG = "audiobook"  # set by the external tool, not by us
# Tags that say nothing about which book a card came from, so they'd be noise as groups.
BORING_TAGS = {AUDIOBOOK_TAG, "claude-sentence-mining", "claude-sentence-bank",
               "leech", "marked", *(f"i{n}" for n in range(1, 10)), "i?"}

# There is deliberately NO "this card is done" tag. A card is done when its FIELDS say so —
# house-style explanation, explanation audio, sentence actually containing the word — which is exactly what scan_note() already computes. A processed-marker tag would be a second
# source of truth that can drift from the first (an external tool may rewrite tags when it syncs). Re-running the scan over already-finished cards is
# free: they come back with zero defects and apply skips them.


from _style import KANJI as _KANJI, leads_with_word, norm_word as _norm_word  # noqa: E402


def word_in_sentence(word: str, sentence: str) -> bool:
    """Is the card's word actually IN its own sentence? The audiobook tool sometimes clips
    the line so the mined word falls off. An exact substring check alone
    is too strict — the sentence often carries an INFLECTED form (悔しい appears as
    悔しそうに) — so also accept the word minus its final kana (the inflection stem), and
    fall back to the word's kanji appearing in order (same tolerance as leads_with_word).
    This flags gross clipping for a human look; it doesn't need to be a perfect parser."""
    s = sentence.replace(" ", "").replace("　", "")
    if not word or word in s:
        return True
    if len(word) >= 3 and word[:-1] in s:
        return True
    kanji = _KANJI.findall(word)
    if not kanji:
        return False
    pos = -1
    for k in kanji:
        pos = s.find(k, pos + 1)
        if pos < 0:
            return False
    return True


def added_ms(note_id: str) -> int:
    """Creation time (epoch ms) of a Tango note: the first 10 chars of its ULID id.
    Used by --added-days."""
    alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
    ms = 0
    for ch in note_id[:10].upper():
        ms = ms * 32 + alphabet.index(ch)
    return ms


def needs_work(note) -> bool:
    """Cheap field check, no known-word scan, so the --groups quiz is fast."""
    word = _norm_word(note.get("word_form") or "")
    return bool(
        not (note.get("explanation_audio_key") or "").strip()
        or not leads_with_word(note.get("explanation") or "", word)
        or not word_in_sentence(word, strip_html(note.get("sentence") or ""))
    )


def scan_note(note, intervals, norm_intervals, mature_stems):
    word = _norm_word(note.get("word_form") or "")
    sentence = strip_html(note.get("sentence") or "")
    explanation = note.get("explanation") or ""

    # ---- defects: how does this card differ from what the skill would have built? ----
    defects = []
    if not word_in_sentence(word, sentence):
        # The tool clipped the line and the card's word isn't in its own sentence
        # (the start of the line was cut off, say). Don't write an
        # explanation against a sentence that doesn't contain the word — send the
        # card through replace mode for a real sentence instead.
        defects.append("word_not_in_sentence")
    if not explanation.strip():
        defects.append("explanation_missing")
    elif not leads_with_word(explanation, word):
        defects.append("explanation_not_house_style")
    if not (note.get("explanation_audio_key") or "").strip():
        defects.append("explanation_audio_missing")
    if not (note.get("sentence_audio_key") or "").strip():
        defects.append("sentence_audio_missing")

    # ---- known-word diff (identical logic to analyze.py) ----
    def is_known(lemma, normalized):
        if intervals.get(lemma, 0) >= analyze.KNOWN_INTERVAL_THRESHOLD:
            return True
        if normalized and norm_intervals.get(normalized, 0) >= analyze.KNOWN_INTERVAL_THRESHOLD:
            return True
        stem = extract_kanji_stem(lemma)
        return bool(stem) and stem in mature_stems

    # Deliberately does NOT use the mature-kanji-stem heuristic that is_known() applies.
    # That heuristic is tuned for the opposite job — skipping possible unknowns inside a
    # sentence, where a false "known" only costs a missed candidate. Here a false "known"
    # buries a card the learner wants, and it fires constantly: 突っ伏す shares the stem
    # 突 with 突然, so a single mature kanji would bury the whole word. That is only
    # justified by an exact lemma (or spelling-variant) match on a matured card.
    target_known = any(
        is_content_word(pos)
        and (intervals.get(lemma, 0) >= analyze.KNOWN_INTERVAL_THRESHOLD
             or (normalized and norm_intervals.get(normalized, 0) >= analyze.KNOWN_INTERVAL_THRESHOLD))
        for _s, lemma, normalized, _r, pos in tokenize(word)
    )

    # Tokenize with any leading subtitle speaker label stripped — it is a name tag,
    # not vocabulary, and it was being charged against the sentence's i-level. The card
    # keeps the sentence verbatim; only the DIFF sees the stripped text.
    unknowns, seen = [], set()
    for surface, lemma, normalized, reading, pos in tokenize(strip_speaker_labels(sentence)):
        if not is_content_word(pos) or not is_card_worthy(lemma) or lemma in seen:
            continue
        if is_proper_noun(pos):
            continue  # a name is context, not a word to learn — don't charge it as load
        if is_known(lemma, normalized):
            continue
        seen.add(lemma)
        unknowns.append({"lemma": lemma, "surface": surface,
                         "reading_hira": kata_to_hira(reading)})

    # The target is itself an unknown — that's the point of the card. Anything ELSE
    # unknown in the sentence is extra load stacked on top of it.
    extras = [u for u in unknowns if u["lemma"] not in word and u["surface"] not in word]
    i_level = f"i{min(len(extras) + 1, 9)}"

    # NOTHING here retires or suspends a card. A card the learner deliberately made is worth
    # learning, and the skill has no business overruling that. The known-word diff is a hint about SEQUENCING
    # (learn it later), never a verdict on worth. Suspending on a diff result also hides the
    # card, so when the diff is wrong — and sometimes it is —
    # nobody would see it to disagree. Worst case here, a card goes to deferred and gets
    # pulled back.
    if extras:
        # Above i+1. Don't exile it to `deferred` yet — the word is still worth learning,
        # it's the audiobook's SENTENCE that's too dense (novel prose usually is). Hand it
        # to replace mode, which pulls an easier sentence for the same word from the
        # cascade and re-ranks by this same i+1 diff. Deferring is the
        # fallback for when even those corpora have nothing simpler.
        route, why = "rescue", (f"{len(extras)} unknown beyond the target: "
                                + "、".join(u["surface"] for u in extras[:6]))
    elif target_known:
        route, why = "deferred", (f"lemma already matured elsewhere (≥ {analyze.KNOWN_INTERVAL_THRESHOLD}d)"
                                  " — sequence it later, don't drop it")
    else:
        route, why = "main", "clean i+1"

    return {
        "noteId": note["id"],
        "deck": note["card"].get("deck"),
        "word": word,
        "reading": strip_html(note.get("reading") or ""),
        "sentence": sentence,
        "explanation_old": strip_html(explanation),
        "tags": note.get("tags", []),
        "defects": defects,
        "extras": extras,
        "i_level": i_level,
        "route": route,
        "route_reason": why,
        "ai_instructions": (note.get("ai_instructions") or "").strip(),
        "explanation": "",  # <- the agent fills this in, in house style
        "english": "",      # <- and its English version (references/english.md)
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--groups", action="store_true",
                    help="Bucket audiobook cards by book and print JSON (for the quiz)")
    ap.add_argument("--book", help="Scan the audiobook cards carrying this book tag")
    ap.add_argument("--all", action="store_true", help="Scan every audiobook card")
    ap.add_argument("--added-days", type=float, metavar="N",
                    help="Only cards created in the last N days ; combines with --book/--all")
    ap.add_argument("--note-ids", help="Comma-separated Tango note ids (scan exactly these)")
    ap.add_argument("--out", help="Write the audiobook-draft JSON here")
    ap.add_argument("--refresh-known", action="store_true",
                    help="Rescan known words instead of using the cache")
    args = ap.parse_args()

    cfg = load_config()

    try:
        if args.note_ids:
            notes = select(ids=[x.strip() for x in args.note_ids.split(",") if x.strip()], full=True)
        else:
            notes = select(tag=AUDIOBOOK_TAG, full=True)
    except SnapshotMissing as e:
        sys.exit(str(e))

    if args.groups:
        by_book = defaultdict(lambda: {"total": 0, "needs_work": 0})
        for n in notes:
            books = [t for t in n.get("tags", [])
                     if t not in BORING_TAGS and not t.startswith("tts::")] or ["(untagged)"]
            for b in books:
                by_book[b]["total"] += 1
                by_book[b]["needs_work"] += needs_work(n)

        groups = [
            {"book": b, "args": f"--book {b}" if b != "(untagged)" else "--all",
             "total": v["total"], "needs_work": v["needs_work"]}
            for b, v in sorted(by_book.items(), key=lambda kv: -kv[1]["needs_work"])
        ]
        print(json.dumps({
            "total": len(notes),
            "needs_work": sum(needs_work(n) for n in notes),
            "all_args": "--all",
            "groups": groups,
        }, ensure_ascii=False, indent=2))
        return

    if not (args.book or args.all or args.note_ids):
        ap.error("pick the cards: --book B, --all or --note-ids (or --groups to discover which books are minable)")
    if args.book:
        notes = [n for n in notes if args.book in n.get("tags", [])]
    if args.added_days is not None:
        cutoff = (time.time() - args.added_days * 86400) * 1000
        notes = [n for n in notes if added_ms(n["id"]) >= cutoff]
    selection = " ".join(a for a in (
        f"book={args.book}" if args.book else "", "all" if args.all else "",
        f"added<={args.added_days}d" if args.added_days is not None else "",
        f"ids={args.note_ids}" if args.note_ids else "") if a)
    if not notes:
        print(f"No audiobook notes match: {selection}", file=sys.stderr)
        sys.exit(1)

    # get_known_intervals returns BOTH maps: lemma->interval and normalized->interval
    # (the latter makes the diff variant-aware, e.g. こもる counts as known when 籠る is).
    intervals, norm_intervals = get_known_intervals(cfg, force_refresh=args.refresh_known)
    mature_stems = load_mature_kanji_stems(intervals)

    entries = [scan_note(n, intervals, norm_intervals, mature_stems) for n in notes]

    for e in entries:
        if e["ai_instructions"]:
            print(f"⚠ {e['word']} — ai_instructions: {e['ai_instructions']}", file=sys.stderr)

    out = Path(args.out) if args.out else Path(cfg["work_dir"]) / "audiobook.draft.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps({
        "source": "audiobook",
        "selection": selection,
        "decks": {"main": deck_main(cfg), "deferred": deck_deferred(cfg)},
        "entries": entries,
    }, ensure_ascii=False, indent=2))

    counts, clean = defaultdict(int), 0
    for e in entries:
        counts[e["route"]] += 1
        clean += not e["defects"]
    print(f"Scanned {len(entries)} audiobook card(s): {selection}")
    print(f"  route  → main: {counts['main']}   rescue: {counts['rescue']}   "
          f"deferred: {counts['deferred']}")
    print(f"  {len(entries) - clean} need fixing, {clean} already house standard")
    print(f"\nDraft: {out}")
    if counts["rescue"]:
        # i+2 keeps the book's own sentence (audiobook-mode.md); only denser ones are worth swapping.
        ids = [e["noteId"] for e in entries if e["route"] == "rescue" and e["i_level"] not in ("i1", "i2")]
        print(f"\n{counts['rescue']} above i+1, of which {len(ids)} at i+3 or harder.")
        if ids:
            print("Get those an easier sentence first:")
            print(f"  python3 scripts/replace_search.py --note-ids {','.join(ids)} --output <work>/rescue.json")
            print("  (then replace_apply.py with --keep-misses, and leave them out of audiobook_apply.py)")
    print("\nThen: the agent fills each entry's `explanation` (house style) → audiobook_apply.py")


if __name__ == "__main__":
    main()
