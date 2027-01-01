#!/usr/bin/env python3
"""leech_scan.py — leech mode, step 1 (SOURCE + diagnosis).

Reads the local Tango snapshot (references/tango.md); pull a full one first. Nothing
is written here.

Tango tags a card `leech` at the deck's leech threshold and NEVER
removes it, so `tag:leech` answers "did this card give me trouble at some point", not
"is this card a problem now". In a mature collection most tagged cards can have recovered
long ago, and rehabilitating all of them would reset cards carrying months of scheduling.

So this script splits the tag two ways on CURRENT interval:

  struggling  interval < config.leech.struggling_interval (default 21d) — work on these
  recovered   interval >= that — the tag is a scar, not a diagnosis. Strip it and leave
              the scheduling completely alone. Tango re-tags on further lapses, so the
              tag goes back to being a live signal instead of a permanent mark.

For every struggling card it emits `defects[]` — what's off about the card — and then
pulls a fresh sentence through the SAME cascade replace mode uses (`_sources.py`).
The defects drive the REPORT and the twin branch; they do not gate the swap: plenty of
struggling cards have a perfectly good sentence, and re-running the scheduler over
unchanged material just fails again.
The old sentence is archived to `previous_versions` by the apply step, so a swap costs
nothing that isn't recoverable.

RARE WORDS ARE NOT RE-MINED. A struggling leech whose frequency rank is worse than
`config.leech.rare_rank_cutoff` (20,000) is deferred instead of being given a new
sentence — checked BEFORE the cascade, so a rare word costs no API call either. Fighting
a word that barely appears is the expensive kind of failure. Deferred, never deleted: rare means "later", not "not worth learning".

Two defects do NOT lead to a swap:

  interference_twin   a second card in the collection tests the same word. A new
                      sentence cannot fix two cards competing with each other, so the
                      pair is emitted as a merge PROPOSAL (healthier card survives,
                      weaker one goes through the apply step's delete gate).
  word_not_in_sentence / word_only_in_compound  are swapped like anything else, but
                      they're called out because they mean the card has been actively
                      mis-teaching: a card for 穏当 whose sentence only has 不穏当
                      teaches the word that means its OPPOSITE.

Modes:
  --summary   launch check. Cheap: counts from the snapshot, no known-word scan.
  (default)   full diagnosis + cascade → leech-draft JSON for the agent to fill
              explanations into, then leech_apply.py.
"""
import argparse
import json
import os
import re
import sys
import time
from collections import Counter
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import _sources                     # noqa: E402 — THE sentence engine (shared)
from _tango import FIELDS, SnapshotMissing, select  # noqa: E402
from _config import (  # noqa: E402
    load_config, deck_main, deck_deferred, leech_interval, leech_rare_cutoff,
)
from _env import load_skill_env     # noqa: E402
from _style import leads_with_word, norm_word  # noqa: E402
from analyze import (               # noqa: E402 — the same known-word diff everything uses
    KNOWN_INTERVAL_THRESHOLD,
    extract_kanji_stem,
    get_known_intervals,
    load_jpdb_priority,
    is_card_worthy,
    is_content_word,
    is_proper_noun,
    load_mature_kanji_stems,
    strip_html,
    strip_speaker_labels,
    tokenize,
)
from audiobook_scan import word_in_sentence  # noqa: E402 — one clipping check, not two

LEECH_TAG = "leech"
SHORT_SENTENCE = 15  # below this a sentence is a fragment, not a context


def mining_decks(cfg):
    return [deck_main(cfg), deck_deferred(cfg)]


def split_by_health(cfg, max_interval, full=True, min_lapses=0):
    """Return (struggling, recovered, out_of_scope_count) as lists of snapshot notes.

    In scope = tagged leech AND inside this skill's own decks. A leech sitting in an
    unrelated deck is someone else's problem and must not be swept into a run.

    Health is the card's CURRENT interval, not its lapse count: a card with 10 lapses
    and a 338-day interval has recovered, whatever its history says. `full=False` lets
    the launch check count from a lean snapshot (a video run's)."""
    tagged = select(tag=LEECH_TAG, full=full)
    decks = set(mining_decks(cfg))
    notes = [n for n in tagged if n["card"].get("deck") in decks]
    ivl = lambda n: n["card"].get("interval_days") or 0  # noqa: E731
    struggling = [n for n in notes if ivl(n) < max_interval]
    recovered = [n for n in notes if ivl(n) >= max_interval]
    if min_lapses:
        # --min-lapses: the leech tag only lands at the deck's threshold,
        # so a card forgotten 4 times on a 3-day interval is just as stuck but invisible
        # here. Untagged cards with that many lapses join STRUGGLING only (a recovered
        # untagged card has no tag to strip, so it is simply left alone).
        seen = {n["id"] for n in notes}
        struggling += [n for n in select(full=full)
                       if n["id"] not in seen and n["card"].get("deck") in decks
                       and n["card"].get("queue") != "suspended"
                       and (n["card"].get("lapses") or 0) >= min_lapses and ivl(n) < max_interval]
    return struggling, recovered, len(tagged) - len(notes)


def find_twins(bare_word, self_note_id, cfg):
    """Other notes in the mining decks whose word field normalizes to the same word.

    A duplicate counter (common in imported cards) means the pair is spelled differently in
    the field — 主張 and 「主張 (2)」 — so a prefix match plus a normalized compare is
    what actually finds them. Returns [] for the overwhelmingly common single-card case."""
    out = []
    for n in select(word_prefix=bare_word, decks=mining_decks(cfg), full=True):
        if n["id"] == self_note_id:
            continue
        val = n.get("word_form", "")
        if norm_word(strip_html(val)) != bare_word:
            continue  # 主張する matched the prefix but isn't the same card's word
        c = n["card"]
        out.append({
            "note_id": n["id"],
            "word": strip_html(val),
            "sentence": strip_html(n.get("sentence", "")),
            "interval": c.get("interval_days") or 0,
            "lapses": c.get("lapses", 0),
            "reps": c.get("reps", 0),
        })
    return out


def survivor_of(a, b):
    """Which of two competing cards should live. Higher current interval wins — it's the
    card that's actually working — then fewer lapses, then the sentence closest to the
    cascade's own sweet spot. Returned as (winner, loser, reason) so the apply step can
    print the reasoning and the learner can flip it."""
    def key(c):
        length_penalty = abs(_sources.jp_len(c.get("sentence", "")) - _sources.LEN_SWEET)
        return (c.get("interval", 0), -c.get("lapses", 0), -length_penalty)

    win, lose = (a, b) if key(a) >= key(b) else (b, a)
    return win, lose, (f"interval {win['interval']}d vs {lose['interval']}d, "
                       f"lapses {win['lapses']} vs {lose['lapses']}")


def diagnose(note, known, twins):
    """defects[] for one struggling leech. Descriptive only — see the module docstring
    for why the swap is unconditional."""
    intervals, norm_intervals, mature_stems, threshold = known
    g = lambda k: strip_html(note.get(k) or "")  # noqa: E731

    word = norm_word(g("word_form"))
    sentence = g("sentence")
    defects = []

    if not word_in_sentence(word, sentence):
        defects.append("word_not_in_sentence")
    elif _sources.looks_misleading(sentence, word):
        # Every occurrence is glued into a compound / reads as a name / is a blocklisted
        # idiom. This is the 穏当 → 不穏当 case: the card teaches the wrong word.
        defects.append("word_only_in_compound")
    if _sources.jp_len(sentence) < SHORT_SENTENCE:
        defects.append("sentence_short")
    if not note.get("picture_key"):
        defects.append("picture_blank")
    if not g("explanation").strip():
        defects.append("explanation_missing")
    elif not leads_with_word(g("explanation"), word):
        defects.append("explanation_not_house_style")
    if not note.get("sentence_audio_key"):
        defects.append("sentence_audio_missing")
    if twins:
        defects.append(f"interference_twin(x{len(twins) + 1})")

    def is_known(lemma, normalized):
        if intervals.get(lemma, 0) >= threshold:
            return True
        if normalized and norm_intervals.get(normalized, 0) >= threshold:
            return True
        stem = extract_kanji_stem(lemma)
        return bool(stem) and stem in mature_stems

    seen, extras = set(), []
    for surface, lemma, normalized, _reading, pos in tokenize(strip_speaker_labels(sentence)):
        if not is_content_word(pos) or not is_card_worthy(lemma) or lemma in seen:
            continue
        if is_proper_noun(pos) or is_known(lemma, normalized):
            continue
        seen.add(lemma)
        if lemma not in word and surface not in word:
            extras.append(surface)
    if extras:
        defects.append(f"above_i+1({len(extras)}:{'、'.join(extras[:4])})")

    # The lemma has matured on some OTHER card while this one keeps failing. Not a
    # verdict on worth — the same "sequencing, never worth" rule the rest of the skill
    # follows — but it's the strongest hint that the card itself is what's broken.
    if any(is_content_word(pos)
           and (intervals.get(lemma, 0) >= threshold
                or (normalized and norm_intervals.get(normalized, 0) >= threshold))
           for _s, lemma, normalized, _r, pos in tokenize(word)):
        defects.append("target_already_known")

    return word, sentence, defects


def summary(cfg, max_interval):
    struggling, recovered, out_of_scope = split_by_health(cfg, max_interval, full=False)
    print(json.dumps({
        "total": len(struggling) + len(recovered),
        "struggling": len(struggling),
        "recovered": len(recovered),
        "threshold_days": max_interval,
        "out_of_scope": out_of_scope,
        "scope": f"tag:{LEECH_TAG} in {' / '.join(mining_decks(cfg))}",
    }, ensure_ascii=False, indent=2))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--summary", action="store_true",
                    help="Launch check: counts only, no known-word scan, no cascade")
    ap.add_argument("--max-interval", type=int, default=None,
                    help="Struggling/recovered cut in days (default config.leech."
                         "struggling_interval, else the known-word threshold)")
    ap.add_argument("--out", help="Write the leech-draft JSON here")
    ap.add_argument("--min-lapses", type=int, default=0,
                    help="Also treat UNTAGGED cards with at least this many lapses (and a "
                         "struggling interval) as leeches. 0 = tagged cards only")
    ap.add_argument("--limit", type=int, help="Only scan the N worst (lowest interval) cards")
    ap.add_argument("--no-search", action="store_true",
                    help="Diagnose only — skip the cascade (no API calls, no proposals)")
    ap.add_argument("--top", type=int, default=3, help="Runner-ups to keep per word")
    ap.add_argument("--refresh-known", action="store_true",
                    help="Rescan the known-word set instead of using the cache")
    args = ap.parse_args()

    cfg = load_config()
    max_interval = args.max_interval or leech_interval(cfg)

    try:
        if args.summary:
            summary(cfg, max_interval)
            return
        struggling, recovered, out_of_scope = split_by_health(cfg, max_interval, min_lapses=args.min_lapses)
    except SnapshotMissing as e:
        sys.exit(str(e))

    load_skill_env()
    if out_of_scope:
        print(f"({out_of_scope} card(s) tagged {LEECH_TAG} outside this skill's decks "
              f"— left alone)", file=sys.stderr)
    struggling.sort(key=lambda n: (n["card"].get("interval_days") or 0, -n["card"].get("lapses", 0)))
    if args.limit:
        struggling = struggling[:args.limit]

    rec_out = sorted(({
        "note_id": n["id"],
        "word": strip_html(n.get("word_form", "")),
        "interval": n["card"].get("interval_days") or 0,
        "lapses": n["card"].get("lapses", 0),
    } for n in recovered), key=lambda r: -r["interval"])

    print(f"{len(struggling)} struggling (interval < {max_interval}d), "
          f"{len(rec_out)} recovered (tag will be stripped)", file=sys.stderr)
    if not struggling:
        entries, twins, misses, skipped = [], [], [], []
    else:
        intervals, norm_intervals = get_known_intervals(cfg, force_refresh=args.refresh_known)
        known = (intervals, norm_intervals, load_mature_kanji_stems(intervals),
                 cfg["known_words"].get("interval_threshold", KNOWN_INTERVAL_THRESHOLD))

        sources = None
        if not args.no_search:
            sources = _sources.Sources.load(cfg, refresh_known=False)

        rare_cutoff = leech_rare_cutoff(cfg)
        priority = load_jpdb_priority(cfg.get("jpdb_priority_csv")) if rare_cutoff else {}
        if rare_cutoff and not priority:
            print("  ⚠ rare_rank_cutoff is set but no JPDB priority list loaded — "
                  "the rare-word skip is OFF for this run", file=sys.stderr)
            rare_cutoff = 0  # with no list every word would look rarer than the cutoff
        entries, twins, misses, skipped, searched = [], [], [], [], 0
        for note in struggling:
            card = note["card"]
            twin_cards = find_twins(norm_word(strip_html(note.get("word_form", ""))), note["id"], cfg)
            word, sentence, defects = diagnose(note, known, twin_cards)
            base = {
                "note_id": note["id"],
                "word": word,
                "reading": strip_html(note.get("reading", "")),
                "old_sentence": sentence,
                "old_fields_snapshot": {k: note.get(k) for k in FIELDS},
                "old_tags": note.get("tags", []),
                "ai_instructions": strip_html(note.get("ai_instructions") or "").strip(),
                "lapses": card.get("lapses", 0),
                "interval": card.get("interval_days") or 0,
                "reps": card.get("reps", 0),
                "defects": defects,
            }
            if base["ai_instructions"]:
                print(f"  ⚠ {word} — ai_instructions: {base['ai_instructions']}", file=sys.stderr)

            if twin_cards:
                # No swap. A fresh sentence can't fix two cards competing for the same
                # word — emit the pair for the merge gate instead.
                mine = {"note_id": note["id"], "word": word, "sentence": sentence,
                        "interval": card.get("interval_days") or 0, "lapses": card.get("lapses", 0),
                        "reps": card.get("reps", 0)}
                win, lose, why = survivor_of(mine, twin_cards[0])
                twins.append({"word": word, "cards": [mine] + twin_cards,
                              "proposed_survivor": win["note_id"],
                              "proposed_delete": lose["note_id"],
                              "reason": why, "defects": defects})
                print(f"  ⇄ {word} — interference twin; proposing to keep "
                      f"nid:{win['note_id']} ({why})", file=sys.stderr)
                continue

            # Rare words are deferred, not re-mined. Fighting a word that barely appears
            # is the expensive kind of failure. Skipping happens
            # BEFORE the cascade, so a rare word costs no API call either.
            rank = priority.get(word, 10 ** 9)
            base["jpdb_rank"] = None if rank >= 10 ** 9 else rank
            if rare_cutoff and rank > rare_cutoff:
                base["disposition"] = "defer_rare"
                base["skip_reason"] = (f"JPDB rank {base['jpdb_rank'] or 'absent'} > "
                                       f"{rare_cutoff}")
                skipped.append(base)
                print(f"  ⤵ {word} — rare ({base['skip_reason']}); deferring, no swap",
                      file=sys.stderr)
                continue

            if args.no_search:
                entries.append(base)
                continue

            if searched:
                time.sleep(_sources.REQUEST_DELAY)  # space the corpus requests
            searched += 1
            picks = _sources.best_for_word(word, sources, reading=base.get("reading"),
                                           exclude_sentence=sentence, top=args.top)
            if not picks:
                base["forms_tried"] = _sources.query_forms(word, base.get("reading"))
                misses.append(base)
                print(f"  ✗ {word} — no usable replacement in any tier "
                      f"— tried {', '.join(base['forms_tried'])}", file=sys.stderr)
                continue
            best_pick = picks[0]
            entry = dict(base)
            entry.update({k: best_pick[k] for k in (
                "new_sentence", "sentence_with_furigana", "translation", "image_url",
                "sound_url", "title", "hit_id", "source", "source_url", "i_level",
                "extra_unknowns", "bare_token", "query_form")})
            entry["word_form_differs"] = best_pick.get("query_form", word) != word
            entry["explanation"] = ""     # <- the agent fills this in, in house style
            entry["english"] = ""         # <- and its English version (references/english.md)
            entry["runner_ups"] = picks[1:]
            entries.append(entry)
            src = f" «{best_pick['source']}»"
            print(f"  ✓ {word} [{best_pick['i_level']}]{src} "
                  f"{best_pick['new_sentence'][:44]}", file=sys.stderr)

    out = Path(args.out).expanduser() if args.out else Path(cfg["work_dir"]) / "leech.draft.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps({
        "source": "leech",
        "threshold_days": max_interval,
        "decks": {"main": deck_main(cfg), "deferred": deck_deferred(cfg)},
        "recovered": rec_out,
        "entries": entries,
        "skipped": skipped,
        "twins": twins,
        "misses": misses,
    }, ensure_ascii=False, indent=2), encoding="utf-8")

    defect_counts = Counter()
    for e in entries + misses + twins + skipped:
        for d in e.get("defects", []):
            defect_counts[re.sub(r"\(.*", "", d)] += 1
    print(f"\nScanned {len(struggling)} struggling leech(es)")
    print(f"  defects: {dict(defect_counts.most_common())}")
    print(f"  proposals: {len(entries)}   skipped: {len(skipped)}   "
          f"twins: {len(twins)}   misses: {len(misses)}")
    print(f"  recovered (de-tag only): {len(rec_out)}")
    print(f"\nDraft: {out}")
    print("\nNext: the agent fills each entry's `explanation` (house style — LEAD WITH THE "
          "WORD), then leech_apply.py --dry-run for the gate.")


if __name__ == "__main__":
    main()
