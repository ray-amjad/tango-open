#!/usr/bin/env python3
"""Replace mode — turn a reviewed replace-draft into a Tango batch that edits the cards in place.

Nothing is written here: the script saves ONE batch file per run, applied with
`tango.py apply` (references/tango.md). Reads come from the local snapshot, which
must be a full one taken after the last applied batch (an update built from an older
one fails Tango's version lock).

For each entry (with `explanation` filled by the agent):
  - download the source's image + audio into the run's media dir;
    the batch carries them inline
  - Gemini-TTS the new explanation
  - ARCHIVE the current sentence into `previous_versions`, newest block first, so
    every prior version is recoverable
  - overwrite sentence / sentence_audio_key / picture_key / explanation /
    explanation_audio_key / english, and clear `picture_text`, which described the OLD
    sentence's source
  - clear the learner's note (`ai_instructions`): the swap answers it
  - retag the i-level (i1/i2/… reflecting how many other words are new to the learner)
  - ROUTE by the NEW sentence's i-level: move to main for a clean i+1, to deferred
    otherwise. Guarded both ways — a card living outside the mining decks is never
    yanked out of it, however --note-ids was pointed.
  - rehabilitate the card (de-leech, unsuspend, reset to NEW with reps/lapses zeroed,
    at the FRONT of its deck's new queue)
  - clear the input flag:1 (default) so the redone card just rejoins the study
    queue. --done-flag N flags it instead.

Unfixable misses (no usable replacement in any corpus) are retired instead: tagged
`not-worth-learning`, suspended, and cleared off flag:1. `--keep-misses` skips that
and lists them as explicitly UNTOUCHED, with note ids. `--confirm-delete` deletes
them instead of retiring: offer it whenever misses show up (mirrors leech mode's delete
gate), and only pass it once the learner says so.

`--dry-run` prints the old→new table (with each card's routing destination) and
touches nothing (no downloads, no TTS, no batch) — use it for the review gate.
"""
from __future__ import annotations

import argparse
import asyncio
import datetime
import json
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import analyze  # strip_html
import _sources  # _BIDI
import generate_media_bank as gmb  # reuse gemini_tts + GEMINI_* config
from _env import load_skill_env, require_healthy_gemini_key
from _config import (
    load_config, deck_main, deck_deferred, flag_ignored, flag_meaning,
)
from _media import keep, media_dir
from _style import refuse_if_bad_explanations, refuse_if_missing_english
from _tango import APPLY_HINT, Batch, SnapshotMissing, by_id, load_snapshot, select

# A writer must read a snapshot taken after the last applied batch; this bounds how
# stale one may be before the script refuses it outright.
SNAPSHOT_MAX_AGE_H = 12


def _norm(s):
    """Comparable form: strip html + spaces + trailing punctuation (for dedupe checks)."""
    return re.sub(r"[\s　。、！？…\.\!\?]+", "", _sources._BIDI.sub("", analyze.strip_html(s)))

I_TAGS = [f"i{n}" for n in range(0, 10)] + ["i?"]  # i0..i9 + i? — clear all, add one
RETIRE_TAG = "not-worth-learning"  # disposition for unfixable misses
LEECH_TAG = "leech"


# Media staging (URL download or local-file copy) and extension guessing are shared with
# the bank/new-card path — one implementation, so a fix to either applies to both.
_ext = gmb._ext_of
_stage = gmb._stage


def snapshot_note(nid):
    """The note as the snapshot has it, or None (with a line on stderr)."""
    note = by_id(str(nid), full=True, max_age_hours=SNAPSHOT_MAX_AGE_H)
    if note is None:
        print(f"  · nid:{nid} — not in the snapshot (deleted?); skipped",
              file=sys.stderr)
    return note


async def process_one(entry, workdir: Path, sem, tango_tts=False):
    nid = entry["note_id"]
    base = f"sm_replace_{nid}"

    # No image from the source: clear the old sentence's picture rather than keep a
    # screenshot of a scene the card no longer shows.
    if entry.get("image_url"):
        img = workdir / f"{base}_img.{_ext(entry['image_url'], 'jpg')}"
        _stage(entry["image_url"], img)
        entry["picture_key"] = Path(keep(img))
    else:
        entry["picture_key"] = None

    # Extension is guessed from the URL, not the bytes -- an external source can serve content that doesn't match its own
    # URL's apparent extension. keep() sniffs the real bytes and corrects the name,
    # so always use its return value.
    snd = workdir / f"{base}_audio.{_ext(entry['sound_url'], 'mp3')}"
    _stage(entry["sound_url"], snd)
    entry["sentence_audio_key"] = Path(keep(snd))

    # Explanation TTS is best-effort: a dead/expired GEMINI key must NOT block the
    # card's sentence/audio/image update. On failure clear explanation_audio_key (the
    # old audio voiced the old explanation); the TEXT still lands and the audio can be
    # regenerated later.
    if tango_tts:
        # --tango-tts: Tango voices the explanation after the batch lands (its
        # generate_explanation_audio tool, same model, voice and 6.3 morae/s). The old
        # audio voiced the old explanation, so it is cleared here either way.
        entry["explanation_audio_key"] = None
        entry["tango_tts"] = True
        return entry
    exp = workdir / f"{base}_explain.mp3"
    try:
        await gmb.gemini_tts(entry["explanation"], exp, sem)
        entry["explanation_audio_key"] = Path(keep(exp))
    except Exception as e:  # noqa: BLE001
        entry["explanation_audio_key"] = None
        entry["tts_failed"] = True
        print(f"    · {entry['word']}: explanation TTS skipped ({str(e)[:60]})", file=sys.stderr)
    return entry


def archive_block(note, today):
    """Build the previous_versions block from the card's CURRENT sentence — TEXT ONLY
    (no audio/image; those would just bloat the archive)."""
    old_text = analyze.strip_html(note.get("sentence", "")).replace("\n", " ").strip()
    return f'<div class="sm-prev" data-archived="{today}">{old_text}</div>'


def _miss_items(misses):
    """The draft's `misses` as [(word, snapshot note or None)]."""
    return [(m.get("word", ""), snapshot_note(m["note_id"]) if m.get("note_id") else None)
            for m in misses]


def retire_notes(batch, notes):
    """An unfixable miss (no usable replacement in any tier) is retired:
    tag it `not-worth-learning`, suspend it, and clear the input flag so it leaves the
    fix queue and stops being re-picked by `replace_search --flag`."""
    for n in notes:
        batch.set_tags(n, add=[RETIRE_TAG], label=f"retire {n.get('word_form', '')}")
    ids = [n["id"] for n in notes]
    batch.suspend(ids)
    batch.set_flag(ids, 0)


def rehabilitate(batch, notes, front=True):
    """A struggled-with card getting a fresh sentence should be re-learned cleanly:
    drop the leech tag, unsuspend (leeches are often auto-suspended), and reset the
    scheduling to new with the rep/lapse COUNTERS zeroed (otherwise a "rehabilitated"
    card keeps its lapse history and re-leeches far too soon).

    forget_cards puts a card at the END of its deck's new queue, behind every unseen
    new card, so `front=True` repositions it to the front, in the order given:
    without that, "rehabilitated" means "buried". Queue any deck move BEFORE this,
    since the new-queue position belongs to the deck the card sits in."""
    if not notes:
        return
    for n in notes:
        batch.set_tags(n, remove=[LEECH_TAG])
    ids = [n["id"] for n in notes]
    # forget_cards leaves a suspended card suspended, so unsuspend first.
    batch.unsuspend([n["id"] for n in notes if n["card"].get("queue") == "suspended"])
    batch.forget(ids, reset_counts=True)
    if front:
        batch.reposition(ids, "front")


def route_for(entry):
    """Where the card belongs AFTER the swap: main for a clean i+1, deferred otherwise.

    The same ROUTE table the rest of the skill uses. The point of rescuing a card is to make it study-ready; one that came back still above
    i+1 is later, not never."""
    return "main" if entry.get("i_level") == "i1" else "deferred"


def apply_route(entry, cfg, note):
    """The route actually applied: "main" / "deferred", or "kept" when the card lives
    outside the mining decks.

    Guarded in BOTH directions: only a card already sitting in the main or deferred deck
    is moved. `--note-ids` can point anywhere in the collection, and a rescue must never
    yank a card out of an unrelated deck it was deliberately filed in."""
    main, deferred = deck_main(cfg), deck_deferred(cfg)
    target = main if route_for(entry) == "main" else deferred
    if not target or note["card"].get("deck") not in {main, deferred}:
        return "kept"  # lives outside the mining decks — leave it exactly where it is
    return route_for(entry)


def apply_entry(batch, entry, note, today):
    """Queue the field + tag changes for one swap. Card ops come after, for the whole
    run at once (finish_swaps), so they keep the order the cards were processed in."""
    fields = {
        "sentence": entry["new_sentence"],
        "sentence_audio_key": entry["sentence_audio_key"],
        "picture_key": entry["picture_key"],
        "picture_text": "",
        "explanation": entry["explanation"],
        "explanation_audio_key": entry["explanation_audio_key"],
        # `english` is the English version of the NEW explanation + sentence (the old one
        # described the old sentence). Required: the gate in main() refuses an entry without it.
        "english": entry.get("english", ""),
        # Newest first. The value sent replaces the field, so build it on the full
        # snapshot's existing archive.
        "previous_versions": archive_block(note, today) + (note.get("previous_versions") or ""),
        # The sentence came from a NEW corpus, so the old source_url now misattributes it.
        # An empty `source_url` on the entry is meaningful: a tier with no browsable page
        # must CLEAR the stale link, not inherit it.
        "source_url": entry.get("source_url", ""),
    }
    # The learner's per-card note (ai_instructions, e.g. "Find a better sentence.") was read before
    # this card was curated, and the swap honours it: clear it so a one-shot note does not
    # re-fire forever (pipeline.md §2a). A STANDING preference ("always keep sentences short
    # for this card") is kept by setting "keep_note": true on the draft entry. Each cleared
    # note is printed, so the run's report can say which notes it cleared.
    cleared = (note.get("ai_instructions") or "").strip()
    if cleared and not entry.get("keep_note"):
        fields["ai_instructions"] = ""
        entry["cleared_note"] = analyze.strip_html(cleared).replace("&nbsp;", " ").strip()
    batch.update(note, f"replace {entry['word']}", **fields)
    # Retag i-level; leave the flag and the kind tag (claude-sentence-*) untouched.
    # A `source:<video-id>` tag pins the card to the OLD sentence's origin too, so a swap
    # strips any it finds and adds nothing back.
    stale_src = [t for t in note.get("tags", []) if t.startswith("source:")]
    batch.set_tags(note, add=[entry["i_level"]], remove=I_TAGS + stale_src)


def finish_swaps(batch, cfg, swapped, done_flag=0):
    """Card ops for every swapped note, after all their field updates. `swapped` is
    [(note, route)]. Moves first (see rehabilitate), then the fresh start, then the flag:
    0 = remove it (default — a redone card just rejoins the study queue), 1-7 = a
    colored flag, None = leave it untouched."""
    for route, deck in (("main", deck_main(cfg)), ("deferred", deck_deferred(cfg))):
        batch.move([n["id"] for n, r in swapped if r == route and n["card"].get("deck") != deck],
                   deck, label=f"route → {deck}")
    rehabilitate(batch, [n for n, _ in swapped])
    if done_flag is not None:
        batch.set_flag([n["id"] for n, _ in swapped], done_flag)


def print_table(entries, misses, cfg, confirm_delete=False):
    print(f"\n{'WORD':<10} {'iLvl':<4}  OLD  →  NEW")
    print("─" * 90)
    main, deferred = deck_main(cfg), deck_deferred(cfg)
    for e in entries:
        dest = main if route_for(e) == "main" else deferred
        print(f"{e['word']:<10} {e['i_level']:<4}  {analyze.strip_html(e['old_sentence'])[:32]}")
        print(f"{'':<16}→ {e['new_sentence']}   « {e.get('translation','')[:40]} » [{e.get('title','')}]")
        print(f"{'':<16}  ⇒ {dest}")
    n_main = sum(1 for e in entries if route_for(e) == "main")
    print(f"\nRouting: → {main} (i+1): {n_main}   → {deferred}: {len(entries) - n_main}")
    print("  (a card sitting outside the mining decks is left where it is)")
    if misses:
        words = [m["word"] for m in misses]
        if confirm_delete:
            print(f"\nMISSES (unfixable → will be DELETED, --confirm-delete set): "
                  f"{', '.join(words)}")
            print("  Tango soft-deletes: the note is hidden and suspended, its history kept.")
        else:
            print(f"\nMISSES (unfixable → will be tagged '{RETIRE_TAG}' + suspended): "
                  f"{', '.join(words)}")
            print("  Ask the learner: retire (default) or delete outright with --confirm-delete?")


def print_misses_kept(misses):
    """A kept miss is genuinely UNTOUCHED: same sentence, same flag, same deck. Spell that
    out, with note ids, so it can't be mistaken for "handled"."""
    print(f"\nMisses left UNTOUCHED ({len(misses)}) — still flagged, still in whatever "
          f"deck they were in, sentence unchanged:")
    for m in misses:
        word, nid = m.get("word", ""), m.get("note_id")
        tried = ", ".join(m.get("forms_tried", []))
        line = f"  · {word}" + (f"  nid:{nid}" if nid else "  (no note id in draft)")
        print(line + (f"   [tried {tried}]" if tried else ""))
    print("  Nothing was queued for these. Route/re-flag them yourself, or re-run "
          "without --keep-misses to retire them.")


def report_batch(path):
    """The script's last word: where the batch is, and that nothing has happened yet."""
    if path:
        print(f"\nBatch: {path}")
        print(f"NOTHING IS APPLIED YET. Next: {APPLY_HINT.format(batch=path)}, then take a fresh snapshot.")
    else:
        print("\nNo batch: nothing to change.")


async def main_async(args):
    cfg = load_config()
    decks = [deck_main(cfg), deck_deferred(cfg)]

    if args.rehab_flag is not None:  # de-leech + reset a whole flagged set
        if flag_ignored(cfg, args.rehab_flag) and not args.force_ignored_flag:
            sys.exit(
                f"Refusing --rehab-flag {args.rehab_flag}: config.flags"
                f"[\"{args.rehab_flag}\"] is marked ignore — "
                f"{flag_meaning(cfg, args.rehab_flag) or 'no meaning recorded'}.\n"
                f"These cards are not for mining. Pass --force-ignored-flag if you "
                f"really mean to include them."
            )
        try:
            notes = select(flag=args.rehab_flag, decks=decks, full=True,
                           max_age_hours=SNAPSHOT_MAX_AGE_H)
        except SnapshotMissing as e:
            sys.exit(str(e))
        batch = Batch(f"rehab-flag{args.rehab_flag}")
        rehabilitate(batch, notes)
        print(f"Queued rehabilitation for {len(notes)} card(s) flagged {args.rehab_flag} "
              f"(leech tag removed, unsuspended, reset to new at the front of the queue).")
        report_batch(batch.save())
        return

    data = json.loads(Path(args.draft).expanduser().read_text())
    entries = data.get("entries", [])
    misses = data.get("misses", [])

    # House-style gate — runs for --dry-run too, so offenders are caught before the
    # old→new table ever reaches the learner. Drop an unwanted entry by DELETING it from the
    # draft, never by blanking its explanation.
    refuse_if_bad_explanations(
        [(e["word"], e.get("explanation", "")) for e in entries], "replace_apply.py")
    refuse_if_missing_english(
        [(e["word"], e.get("explanation", ""), e.get("english", "")) for e in entries], "replace_apply.py")
    ready = entries

    if args.dry_run:
        print_table(ready, misses, cfg, confirm_delete=args.confirm_delete)
        if args.keep_misses:
            miss_note = "0 unfixable miss(es) would be retired"
        elif args.confirm_delete:
            miss_note = f"{len(misses)} unfixable miss(es) would be DELETED"
        else:
            miss_note = f"{len(misses)} unfixable miss(es) would be retired"
        print(f"\n[dry-run] {len(ready)} card(s) would be replaced, "
              f"{miss_note}. No batch saved.")
        return

    # Idempotency guard: skip cards whose live sentence already equals the draft's new
    # one (re-running the same draft must NOT re-archive / double-apply). This only sees
    # what the snapshot sees; a batch applied since the last pull is caught by Tango's
    # version lock instead.
    try:
        load_snapshot(full=True, max_age_hours=SNAPSHOT_MAX_AGE_H)
    except SnapshotMissing as e:
        sys.exit(str(e))
    live = {e["note_id"]: snapshot_note(e["note_id"]) for e in ready}
    ready = [e for e in ready if live[e["note_id"]]]
    already = [e for e in ready if _norm(live[e["note_id"]].get("sentence", "")) == _norm(e["new_sentence"])]
    if already:
        print(f"Skipping {len(already)} already-applied card(s): "
              f"{', '.join(e['word'] for e in already)}", file=sys.stderr)
    ready = [e for e in ready if e not in already]

    if not args.tango_tts:
        load_skill_env()
        # Hard pre-flight: refuse a missing/ephemeral key BEFORE any media is staged.
        # Best-effort TTS only covers mid-run failures, not a key that predictably dies.
        if ready:
            require_healthy_gemini_key()

    batch = Batch(Path(args.draft).stem)
    today = datetime.date.today().isoformat()
    sem = asyncio.Semaphore(gmb.TTS_CONCURRENCY)
    # Media download + TTS run concurrently (TTS gated to TTS_CONCURRENCY for the
    # Gemini RPM cap); the batch is built serially afterwards.
    results = await asyncio.gather(
        *(process_one(e, media_dir(batch.name), sem, args.tango_tts) for e in ready), return_exceptions=True)
    done, swapped, routed = [], [], {"main": [], "deferred": [], "kept": []}
    for e, r in zip(ready, results):
        if isinstance(r, Exception):
            print(f"  ✗ {e['word']} — {r}", file=sys.stderr)
            continue
        note = live[e["note_id"]]
        apply_entry(batch, e, note, today)
        route = apply_route(e, cfg, note)
        swapped.append((note, route))
        routed[route].append(e["word"])
        done.append(e)
        print(f"  ✓ {e['word']} → {e['new_sentence'][:48]}", file=sys.stderr)
        if e.get("cleared_note"):
            print(f"    cleared note: {e['cleared_note']}", file=sys.stderr)
    # Clear the input flag (default) so the redone card just rejoins the study queue.
    # (--done-flag N to flag instead.)
    finish_swaps(batch, cfg, swapped, done_flag=None if args.done_flag < 0 else args.done_flag)

    sched_note = "reset to new at the front of the queue"
    if args.done_flag < 0:
        flag_note = f"input flag left untouched, {sched_note}"
    elif args.done_flag == 0:
        flag_note = f"flag cleared, {sched_note}"
    else:
        flag_note = f"moved to flag {args.done_flag}, {sched_note}"
    print(f"\nQueued {len(done)}/{len(ready)} in-place swaps ({flag_note}).")
    print()
    if routed["main"]:
        print(f"  → {deck_main(cfg)} (i+1): {len(routed['main'])}")
        print(f"      {'、'.join(routed['main'])}")
    if routed["deferred"]:
        print(f"  → {deck_deferred(cfg)} (above i+1 — learn later, nothing dropped): "
              f"{len(routed['deferred'])}")
        print(f"      {'、'.join(routed['deferred'])}")
    if routed["kept"]:
        print(f"  → left in place (outside the mining decks): {len(routed['kept'])}")
        print(f"      {'、'.join(routed['kept'])}")

    # Retire unfixable misses: tag not-worth-learning, suspend, clear the input flag so
    # they leave the fix queue. --keep-misses leaves them on the flag for a later pass.
    if misses:
        if args.keep_misses:
            print_misses_kept(misses)
        else:
            items = _miss_items(misses)
            found = [(w, n) for w, n in items if n]
            for w, n in items:
                if not n:
                    print(f"  · {w} — no card found", file=sys.stderr)
            if args.confirm_delete:
                for _w, n in found:
                    batch.delete(n["id"], label=f"delete {n.get('word_form', '')}")
                print(f"Queued delete for {len(found)} unfixable miss(es): "
                      f"{', '.join(w for w, _ in found)}")
                print("  (Tango soft-deletes: hidden and suspended, history kept)")
            else:
                retire_notes(batch, [n for _w, n in found])
                print(f"Queued retirement for {len(found)} unfixable miss(es) "
                      f"(tagged '{RETIRE_TAG}', suspended): {', '.join(w for w, _ in found)}")
                print("  Ask the learner: delete these outright instead? "
                      "Re-run with --confirm-delete.")

    saved = batch.save()
    report_batch(saved)
    if args.tango_tts and done and saved:
        # Tango voices these after apply_batch: generate_explanation_audio, 10 note ids a call.
        ids = [e["note_id"] for e in done]
        out = Path(saved).with_name(Path(saved).name.replace(".batch.json", ".tango_tts.json"))
        out.write_text(json.dumps({"note_ids": ids}, ensure_ascii=False, indent=1))
        print(f"\n--tango-tts: after apply_batch, call the generate_explanation_audio tool "
              f"for these {len(ids)} note(s), at most 10 per call (list in {out}):")
        print("  " + ",".join(ids))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--draft", help="Replace-draft JSON with explanations filled")
    ap.add_argument("--dry-run", action="store_true",
                    help="Print old→new table; no downloads, no TTS, no batch")
    ap.add_argument("--rehab-flag", type=int, default=None,
                    help="De-leech + unsuspend + reset-to-new every card flagged N "
                         "(no field changes). Use to rehabilitate an already-replaced batch.")
    ap.add_argument("--done-flag", type=int, default=0,
                    help="What to do with each redone card's flag. Default 0 = clear the "
                         "flag so it just rejoins the study queue. 1-7 = set that colored "
                         "flag instead. Negative = leave the input flag untouched. Input is flag:1.")
    ap.add_argument("--keep-misses", action="store_true",
                    help="Leave unfixable misses UNTOUCHED (same sentence, flag and deck) "
                         "and list them with their note ids. Default retires them: "
                         f"tag '{RETIRE_TAG}', suspend, clear the flag.")
    ap.add_argument("--confirm-delete", action="store_true",
                    help="Delete unfixable misses instead of retiring them. "
                         "Offer this whenever misses show up (mirrors leech mode's "
                         "delete gate) — only pass it once the learner says so. Tango soft-deletes "
                         "(hidden + suspended, history kept).")
    ap.add_argument("--tango-tts", action="store_true",
                    help="Make no explanation audio here (no Gemini key, google-genai or ffmpeg "
                         "needed for it): clear the old audio and list the note ids for Tango's "
                         "generate_explanation_audio tool, to call after the batch is applied (the server "
                         "needs its own Gemini key).")
    ap.add_argument("--force-ignored-flag", action="store_true",
                    help="Proceed even when --rehab-flag N names a flag config.flags "
                         "marks `ignore` (cards that are a record, not a mining queue).")
    args = ap.parse_args()
    if not args.draft and args.rehab_flag is None:
        ap.error("pass --draft <file> (optionally --dry-run) or --rehab-flag N")
    asyncio.run(main_async(args))


if __name__ == "__main__":
    main()
