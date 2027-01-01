#!/usr/bin/env python3
"""Replace mode, SOURCE stage — find a BETTER example sentence for an EXISTING card.

Reads the cards from the local Tango snapshot (references/tango.md); pull a full
one first. Nothing is written here.

The search itself lives in `_sources.py` (the canonical 3-tier cascade, re-ranked by
this collection's own i+1). This script is only the replace-mode wrapper around it:

    resolve which cards to fix  →  _sources.best_for_word(word, exclude=current sentence)
                                →  write a replace-draft for the agent to curate

The one replace-specific rule: a candidate IDENTICAL to the card's current sentence is
excluded, since that's not an improvement. So a word whose only hit is already on the
card is reported as a genuine miss rather than a no-op "replacement".

Input — which cards to fix (one of):
    --flag N            every card flagged N in the mining decks (flag:1 is the usual input queue)
    --note-ids a,b,c    explicit Tango note ids (audiobook mode's rescue set comes in here)
    --words 同期,西暦   resolve the existing card for each word
    --asks              every card in the mining decks whose note (`ai_instructions`) asks for a
                        better sentence ("Find a better sentence."), due soonest first.
                        `--flag N` that finds no card falls back to this on its own.
    --limit N           at most N cards, after the order above (flag/asks: due soonest first)

Output — replace-draft JSON (proposals; no media downloaded, no explanation yet):
    {"entries": [{note_id, word, reading, old_sentence, old_fields_snapshot,
                  ai_instructions, new_sentence, translation, image_url, sound_url,
                  title, source, i_level, extra_unknowns, bare_token, query_form,
                  word_form_differs, runner_ups}],
     "misses":  [{word, note_id, forms_tried, ai_instructions}]}

`query_form` is the spelling that actually found the sentence — the cascade retries a
word field's inflected forms (爽快だ → 爽快), so a hit may come from a form the card
doesn't carry. `word_form_differs` flags exactly that case for the curate step.

The agent then fills `explanation` per entry and runs replace_apply.py.
"""
import argparse
import json
import os
import re
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import analyze                      # strip_html
import _sources                     # THE sentence engine (shared with find_sentences.py)
from _config import load_config, deck_main, deck_deferred, flag_ignored, flag_meaning
from _tango import FIELDS, SnapshotMissing, select
from _env import load_skill_env


def refuse_ignored_flag(cfg, flag, force, option):
    """Stop before touching a flag the user has marked off-limits.

    Some flags mark cards that are a record, there to be looked at and not rewritten. Name
    the recorded meaning so the refusal explains itself."""
    if flag is None or force or not flag_ignored(cfg, flag):
        return
    sys.exit(
        f"Refusing {option} {flag}: config.flags[\"{flag}\"] is marked ignore — "
        f"{flag_meaning(cfg, flag) or 'no meaning recorded'}.\n"
        f"These cards are not for mining. Pass --force-ignored-flag if you really "
        f"mean to include them."
    )


# A note that asks for a new sentence for the card. Narrow on purpose: "Sentence audio is
# bad" or "explanation is confusing" are fixed by other modes, not by a new sentence.
ASKS_RE = re.compile(
    r"(better|new|different|another|other|replace\w*|change\w*)\s+(example\s+)?sentence"
    r"|sentence\s+(is\s+)?(too\s+)?(bad|wrong|broken|cut|short|long|incomplete|a\s+fragment)"
    r"|shorter\s+(one|sentence)"
    r"|(例文|文)を?(変|替|換|探)", re.I)


def asks_for_sentence(note) -> bool:
    text = analyze.strip_html(note.get("ai_instructions") or "").replace("&nbsp;", " ")
    return bool(ASKS_RE.search(text))


def _due_order(n):
    c = n.get("card") or {}
    due = c.get("due_day")
    return (due is None, due if isinstance(due, (int, float)) else 0)


def resolve_notes(args, cfg):
    """Return [{note_id, word, reading, old_sentence, ai_instructions, old_fields_snapshot}]."""
    decks = [deck_main(cfg), deck_deferred(cfg)]

    if args.note_ids:
        ids = [x.strip() for x in args.note_ids.split(",") if x.strip()]
        found = select(ids=ids, full=True)
        missing = set(ids) - {n["id"] for n in found}
        for nid in sorted(missing):
            print(f"  ✗ {nid} — not in the snapshot (deleted? Tango ids are ULIDs)",
                  file=sys.stderr)
    elif args.flag is not None or args.asks:
        found = []
        if args.flag is not None:
            found = sorted(select(flag=args.flag, decks=decks, full=True), key=_due_order)
            if not found:
                print(f"  · no card has flag:{args.flag}; taking the cards whose note asks "
                      f"for a better sentence instead", file=sys.stderr)
        if not found:
            found = sorted([n for n in select(has_ai_instructions=True, decks=decks, full=True)
                            if asks_for_sentence(n)], key=_due_order)
    else:
        found = []
        for w in [x.strip() for x in args.words.split(",") if x.strip()]:
            hits = select(word=w, decks=decks, full=True)
            if hits:
                found.append(hits[0])
            else:
                print(f"  ✗ {w} — no existing card in mining decks "
                      f"(new word? use find_sentences.py)", file=sys.stderr)
    if args.limit < 0:
        sys.exit("--limit must be 0 (no limit) or more.")
    if args.limit and len(found) > args.limit:
        print(f"  · {len(found)} cards, taking the first {args.limit} (--limit)", file=sys.stderr)
        found = found[:args.limit]
    if not found:
        sys.exit("No target notes. Pass --flag N, --asks, --note-ids, or --words.")

    notes = []
    for n in found:
        notes.append({
            "note_id": n["id"],
            "word": n.get("word_form", ""),
            "reading": analyze.strip_html(n.get("reading", "")),
            "old_sentence": analyze.strip_html(n.get("sentence", "")),
            # Free-text field where the learner leaves per-card notes for the next AI pass
            # ("I already know this word", "use a shorter sentence", "wrong reading").
            # Surfaced on every entry so the agent reads it BEFORE curating that card.
            "ai_instructions": analyze.strip_html(n.get("ai_instructions") or "").strip(),
            "old_fields_snapshot": {k: n.get(k) for k in FIELDS},
            # Carried so the apply step can strip a `source:<id>` tag that pins the card
            # to the origin of the sentence being replaced.
            "old_tags": n.get("tags", []),
        })
    return notes


def main():
    ap = argparse.ArgumentParser()
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--flag", type=int, help="Operate on every card flagged N in mining decks")
    g.add_argument("--note-ids", help="Comma-separated Tango note ids")
    g.add_argument("--words", help="Comma-separated words (resolve their existing card)")
    g.add_argument("--asks", action="store_true",
                   help="Cards whose note asks for a better sentence (also the fallback of "
                        "--flag N when no card has that flag)")
    ap.add_argument("--limit", type=int, default=0, help="At most N cards (0 = no limit)")
    ap.add_argument("--output", required=True, help="Write replace-draft JSON here")
    ap.add_argument("--refresh-known", action="store_true",
                    help="Rescan the known-word set instead of using the cache")
    ap.add_argument("--top", type=int, default=3, help="Runner-ups to keep per word")
    ap.add_argument("--force-ignored-flag", action="store_true",
                    help="Proceed even when --flag N names a flag config.flags marks "
                         "`ignore` (cards that are a record, not a mining queue).")
    args = ap.parse_args()

    cfg = load_config()
    refuse_ignored_flag(cfg, args.flag, args.force_ignored_flag, "--flag")
    load_skill_env()
    try:
        notes = resolve_notes(args, cfg)
    except SnapshotMissing as e:
        sys.exit(str(e))
    print(f"Resolved {len(notes)} target notes", file=sys.stderr)

    sources = _sources.Sources.load(cfg, refresh_known=args.refresh_known)

    out, misses = [], []
    for i, note in enumerate(notes):
        if i:
            time.sleep(_sources.REQUEST_DELAY)  # space requests so the corpora don't 429
        word = note["word"]
        # Loud on stderr: a card carrying instructions must not be auto-curated like the
        # others — the agent has to read and honor these first (pipeline.md §CURATE).
        if note.get("ai_instructions"):
            print(f"  ⚠ {word} — ai_instructions: {note['ai_instructions']}", file=sys.stderr)

        picks = _sources.best_for_word(word, sources, reading=note.get("reading"),
                                       exclude_sentence=note["old_sentence"], top=args.top)
        if not picks:
            # Say which spellings were actually searched. A miss on a word field that
            # carries a copula is otherwise a dead end; naming the ladder turns it into a
            # one-line manual probe (the kana→kanji jump — おかど違い → お門違い — is the
            # class the tokenizer can't reach on its own).
            forms = _sources.query_forms(word)
            # Carry the note_id so replace_apply can retire the card (no usable
            # replacement in any corpus → tag not-worth-learning + suspend).
            misses.append({"word": word, "note_id": note["note_id"],
                           "forms_tried": forms,
                           "ai_instructions": note.get("ai_instructions", "")})
            print(f"  ✗ {word} — no usable replacement in any tier "
                  f"— tried {', '.join(forms)}", file=sys.stderr)
            continue

        best = picks[0]
        flag = "·bare" if best["bare_token"] else "·partial"
        src = f" «{best['source']}»"
        print(f"  ✓ {word} [{best['i_level']}{flag}]{src} {best['new_sentence'][:48]}",
              file=sys.stderr)
        entry = dict(note)
        entry.update({k: best[k] for k in (
            "new_sentence", "sentence_with_furigana", "translation", "image_url",
            "sound_url", "title", "hit_id", "source", "source_url", "i_level",
            "extra_unknowns", "bare_token", "query_form")})
        # The hit came from a DIFFERENT spelling than the card carries (おかど違いだ found
        # via おかど違い). That's a decision for the learner — the word field probably wants
        # renaming — so surface it rather than leaving it to be noticed.
        entry["word_form_differs"] = best.get("query_form", word) != word
        if entry["word_form_differs"]:
            print(f"      ↳ matched on «{best['query_form']}» — the card's word field is "
                  f"«{word}»; consider renaming it", file=sys.stderr)
        entry["explanation"] = ""        # the agent fills this inline (pipeline.md §EXPLAIN)
        entry["english"] = ""            # and its English version (references/english.md)
        entry["runner_ups"] = picks[1:]  # kept for "try a different sentence"
        out.append(entry)

    payload = {"source": "replace", "misses": misses, "entries": out}
    os.makedirs(os.path.dirname(os.path.expanduser(args.output)) or ".", exist_ok=True)
    with open(os.path.expanduser(args.output), "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    print(f"\nWrote {len(out)} proposals ({len(misses)} misses) to {args.output}",
          file=sys.stderr)
    if misses:
        print(f"  misses: {', '.join(m['word'] for m in misses)}", file=sys.stderr)


if __name__ == "__main__":
    main()
