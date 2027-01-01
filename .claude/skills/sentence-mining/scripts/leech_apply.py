#!/usr/bin/env python3
"""leech_apply.py — leech mode, stages 4-7. Turn a reviewed leech-draft into a Tango batch.

Deliberately thin: every mechanism here already existed and was already debugged in
replace_apply.py, so this imports them rather than reimplementing them (media staging,
the explanation TTS, the previous_versions archive, rehabilitation, i+1 routing). What
is genuinely new in leech mode is the DISPOSITION of cards the cascade couldn't help,
and that's all that lives in this file.

Nothing is written here: ONE batch file per run, applied with `tango.py apply`
(references/tango.md). Reads come from a full snapshot taken after the last applied batch.

Four things go into the batch, in this order:

  1. RECOVERED — cards whose interval says they're fine now: strip the `leech` tag and
     touch NOTHING else. No forget, no deck move, no field write. The whole point is
     that a card that has recovered keeps its interval.

  2. SWAPS — new sentence + media + explanation TTS, old sentence archived, i+1 retag
     and routing, then full rehabilitation (reps and lapses zeroed, FRONT of the new
     queue).

  3. DELETES — misses (no usable sentence in any corpus) and the losing half of an
     interference twin. These are NOT suspended and NOT tagged not-worth-learning:
     a card nothing can fix is better gone than parked. Deletion needs --confirm-delete,
     which is meant to be passed only after the --dry-run table has been read by a
     human. Tango soft-deletes (hidden + suspended, history kept).

  4. TWIN SURVIVORS — the half of a merged pair that lives loses its `leech` tag too
     (its competitor is gone, which was the remedy) but keeps its scheduling. It gets no
     sentence swap: it was never diagnosed as having a bad sentence.

Every card this script touches loses the `leech` tag. That is what makes re-running it
safe — there's no ex-leech marker, so the tag itself is the queue, and Tango re-tags on
further lapses if a fix didn't hold.
"""
from __future__ import annotations

import argparse
import asyncio
import datetime
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import analyze                       # noqa: E402 — strip_html
import generate_media_bank as gmb    # noqa: E402 — TTS concurrency knob
import replace_apply as ra           # noqa: E402 — THE shared apply machinery
from _config import load_config, deck_main, deck_deferred  # noqa: E402
from _env import load_skill_env, require_healthy_gemini_key  # noqa: E402
from _media import media_dir         # noqa: E402
from _style import refuse_if_bad_explanations, refuse_if_missing_english  # noqa: E402
from _tango import Batch, SnapshotMissing, load_snapshot  # noqa: E402

LEECH_TAG = "leech"


def untag(batch, notes):
    """Drop the leech tag. Tango re-adds it on further lapses, so this is not a
    suppression — it's handing the tag back its meaning as a live signal."""
    for n in notes:
        batch.set_tags(n, remove=[LEECH_TAG], label=f"untag {n.get('word_form', '')}")


def apply_skipped(batch, skipped, cfg):
    """Struggling leeches that are NOT getting a new sentence. `skipped` is
    [(entry, snapshot note)].

    Two dispositions, both keeping the card's existing sentence:

      defer_rare      the word is rarer than config.leech.rare_rank_cutoff. Reset and
                      send to the DEFERRED deck at the BACK of the new queue (where
                      forget_cards leaves a card). Rare + failing means the card is
                      costing more than it returns today; it is not worth deleting,
                      it's worth postponing.
      keep_sentence   the current sentence is BETTER than anything the cascade offered
                      (it shows the word's usual collocation, say). Clean slate in place:
                      same deck, front of the queue.

    Both drop the leech tag."""
    main, deferred = deck_main(cfg), deck_deferred(cfg)
    defer = [n for e, n in skipped if e.get("disposition") == "defer_rare"]
    held = [n for e, n in skipped if e.get("disposition") != "defer_rare"]
    # Same guard as replace_apply.apply_route: never yank a card out of a deck it was
    # deliberately filed in outside the mining pair.
    batch.move([n["id"] for n in defer if n["card"].get("deck") == main and main != deferred],
               deferred, label=f"defer → {deferred}")
    ra.rehabilitate(batch, defer, front=False)
    ra.rehabilitate(batch, held)


def delete_targets(data, only=None):
    """[(note_id, word, why, detail)] — every note the draft proposes to delete."""
    out = []
    for m in data.get("misses", []):
        if only and m["note_id"] not in only:
            continue
        out.append((m["note_id"], m["word"], "no usable sentence in any corpus",
                    f"{m.get('lapses', 0)} lapses / {m.get('interval', 0)}d · "
                    f"tried {', '.join(m.get('forms_tried', []))} · "
                    f"«{m.get('old_sentence', '')[:44]}»"))
    for t in data.get("twins", []):
        lose_id = t["proposed_delete"]
        if only and lose_id not in only:
            continue
        lose = next((c for c in t["cards"] if c["note_id"] == lose_id), {})
        out.append((lose_id, t["word"], "loses the interference merge",
                    f"{t['reason']} · «{lose.get('sentence', '')[:44]}»"))
    return out


def print_delete_table(targets):
    print(f"\n{'─' * 92}\nDELETE GATE — {len(targets)} note(s) proposed for deletion")
    print("Tango soft-deletes: the note is hidden and suspended, its history kept.")
    print("─" * 92)
    for nid, word, why, detail in targets:
        print(f"  {word:<12} nid:{nid}  ({why})")
        print(f"  {'':<12} {detail}")
    print("─" * 92)


def print_dry_run(data, entries, cfg):
    main, deferred = deck_main(cfg), deck_deferred(cfg)
    rec = data.get("recovered", [])
    if rec:
        print(f"\nRECOVERED — {len(rec)} card(s): strip the '{LEECH_TAG}' tag, "
              f"change nothing else")
        head = ", ".join(f"{r['word']}({r['interval']}d/{r['lapses']}L)" for r in rec[:10])
        print(f"  {head}{' …' if len(rec) > 10 else ''}")
        print(f"  interval range: {min(r['interval'] for r in rec)}-"
              f"{max(r['interval'] for r in rec)}d — scheduling untouched")

    if entries:
        print(f"\nSWAPS — {len(entries)} card(s)")
        print(f"\n{'WORD':<10} {'L/ivl':<8} {'iLvl':<4}  OLD  →  NEW")
        print("─" * 92)
        for e in entries:
            dest = main if ra.route_for(e) == "main" else deferred
            print(f"{e['word']:<10} {str(e.get('lapses', 0)) + '/' + str(e.get('interval', 0)) + 'd':<8} "
                  f"{e.get('i_level', '?'):<4}  {analyze.strip_html(e['old_sentence'])[:38]}")
            print(f"{'':<25}→ {e['new_sentence']}   « {e.get('translation', '')[:34]} »")
            print(f"{'':<25}  ⇒ {dest}   defects: {', '.join(e.get('defects', [])) or '—'}")
        n_main = sum(1 for e in entries if ra.route_for(e) == "main")
        print(f"\nRouting: → {main} (i+1): {n_main}   → {deferred}: {len(entries) - n_main}")

    skipped = data.get("skipped", [])
    if skipped:
        print(f"\nNO SWAP — {len(skipped)} card(s) keep their current sentence")
        for s in skipped:
            if s.get("disposition") == "defer_rare":
                dest, why = deferred, f"rare — {s.get('skip_reason', '')}"
            else:
                dest, why = "stays put", s.get("skip_reason", "current sentence is better")
            print(f"  {s['word']:<10} {s.get('lapses', 0)}/{s.get('interval', 0)}d  "
                  f"⇒ {dest}   ({why})")
            print(f"{'':<12} «{s.get('old_sentence', '')[:60]}»")

    targets = delete_targets(data)
    if targets:
        print_delete_table(targets)
    for t in data.get("twins", []):
        keep = next((c for c in t["cards"] if c["note_id"] == t["proposed_survivor"]), {})
        print(f"\nTWIN {t['word']} — proposing to KEEP nid:{keep.get('note_id')} "
              f"({keep.get('interval', 0)}d / {keep.get('lapses', 0)} lapses)")
        print(f"    «{keep.get('sentence', '')}»")
        print("    (survivor keeps its scheduling; it just loses the leech tag)")

    print(f"\n[dry-run] {len(data.get('recovered', []))} de-tag, {len(entries)} swap, "
          f"{len(data.get('skipped', []))} no-swap, {len(targets)} delete "
          f"(needs --confirm-delete). No batch saved.")


async def main_async(args):
    cfg = load_config()
    data = json.loads(Path(args.draft).expanduser().read_text(encoding="utf-8"))
    only = {x.strip() for x in args.only.split(",") if x.strip()} if args.only else None

    entries = data.get("entries", [])
    if only:
        entries = [e for e in entries if e["note_id"] in only]

    # House-style gate — runs for --dry-run too, so offenders never reach the table.
    refuse_if_bad_explanations(
        [(e["word"], e.get("explanation", "")) for e in entries], "leech_apply.py")
    refuse_if_missing_english(
        [(e["word"], e.get("explanation", ""), e.get("english", "")) for e in entries], "leech_apply.py")

    if args.dry_run:
        print_dry_run(data, entries, cfg)
        return

    try:
        load_snapshot(full=True, max_age_hours=ra.SNAPSHOT_MAX_AGE_H)
    except SnapshotMissing as e:
        sys.exit(str(e))
    batch = Batch(Path(args.draft).stem)

    # ---- 1. recovered: de-tag only ----
    rec = [n for n in (ra.snapshot_note(r["note_id"]) for r in data.get("recovered", [])
                       if not only or r["note_id"] in only) if n]
    if rec and not args.skip_recovered:
        untag(batch, rec)
        print(f"Recovered: '{LEECH_TAG}' strip queued for {len(rec)} card(s) — "
              f"no scheduling touched.")

    # ---- 2. swaps ----
    live = {e["note_id"]: ra.snapshot_note(e["note_id"]) for e in entries}
    entries = [e for e in entries if live[e["note_id"]]]
    already = [e for e in entries
               if ra._norm(live[e["note_id"]].get("sentence", "")) == ra._norm(e["new_sentence"])]
    if already:
        print(f"Skipping {len(already)} already-applied card(s): "
              f"{', '.join(e['word'] for e in already)}", file=sys.stderr)
    entries = [e for e in entries if e not in already]

    if entries:
        load_skill_env()
        require_healthy_gemini_key()
        today = datetime.date.today().isoformat()
        sem = asyncio.Semaphore(gmb.TTS_CONCURRENCY)
        routed = {"main": [], "deferred": [], "kept": []}
        results = await asyncio.gather(
            *(ra.process_one(e, media_dir(batch.name), sem) for e in entries),
            return_exceptions=True)
        swapped = []
        for e, r in zip(entries, results):
            if isinstance(r, Exception):
                print(f"  ✗ {e['word']} — {r}", file=sys.stderr)
                continue
            note = live[e["note_id"]]
            ra.apply_entry(batch, e, note, today)
            route = ra.apply_route(e, cfg, note)
            swapped.append((note, route))
            routed[route].append(e["word"])
            print(f"  ✓ {e['word']} → {e['new_sentence'][:44]}", file=sys.stderr)
        # done_flag=None: leech cards weren't selected by a flag, so whatever flag
        # the learner put on one must survive the run.
        ra.finish_swaps(batch, cfg, swapped, done_flag=None)

        print(f"\nQueued {len(swapped)}/{len(entries)} swap(s) "
              f"(rehabilitated: reps/lapses zeroed, leech tag dropped, front of the new queue).")
        for key, label in (("main", deck_main(cfg)), ("deferred", deck_deferred(cfg)),
                           ("kept", "left in place (outside the mining decks)")):
            if routed[key]:
                print(f"  → {label}: {len(routed[key])}")
                print(f"      {'、'.join(routed[key])}")

    # ---- 2b. no-swap cards: keep the sentence, re-file ----
    skipped = [s for s in data.get("skipped", []) if not only or s["note_id"] in only]
    skipped = [(s, n) for s in skipped for n in [ra.snapshot_note(s["note_id"])] if n]
    if skipped:
        apply_skipped(batch, skipped, cfg)
        moved = [s["word"] for s, _ in skipped if s.get("disposition") == "defer_rare"]
        held = [s["word"] for s, _ in skipped if s.get("disposition") != "defer_rare"]
        if moved:
            print(f"\nDeferral queued for {len(moved)} rare word(s) → {deck_deferred(cfg)} "
                  f"(sentence kept, back of the new queue): "
                  f"{'、'.join(moved)}")
        if held:
            print(f"Existing sentence kept on {len(held)} card(s), reset to the front of "
                  f"the new queue: {'、'.join(held)}")

    # ---- 3. deletes (misses + twin losers) ----
    targets = delete_targets(data, only)
    if targets:
        if not args.confirm_delete:
            print_delete_table(targets)
            print("NOT deleted — re-run with --confirm-delete once this list is approved.")
            print("Until then these keep their leech tag and will reappear next scan.")
        else:
            for nid, word, *_ in targets:
                batch.delete(nid, label=f"delete {word}")
            print(f"\nQueued delete for {len(targets)} note(s): "
                  f"{', '.join(w for _n, w, *_ in targets)}")
            print("  (Tango soft-deletes: hidden and suspended, history kept)")

    # ---- 4. twin survivors keep their scheduling, lose the tag ----
    if args.confirm_delete:
        keep = [n for n in (ra.snapshot_note(t["proposed_survivor"]) for t in data.get("twins", [])
                            if not only or t["proposed_survivor"] in only) if n]
        if keep:
            untag(batch, keep)
            print(f"Twin survivors: '{LEECH_TAG}' strip queued for {len(keep)} card(s) "
                  f"(competitor removed; scheduling untouched).")

    ra.report_batch(batch.save())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--draft", required=True, help="leech-draft JSON with explanations filled")
    ap.add_argument("--dry-run", action="store_true",
                    help="Print the de-tag / swap / delete tables; no downloads, no TTS, no batch")
    ap.add_argument("--confirm-delete", action="store_true",
                    help="Actually delete the misses and twin losers listed by --dry-run. "
                         "Without this they are left untouched and keep their leech tag.")
    ap.add_argument("--skip-recovered", action="store_true",
                    help="Don't strip the tag from recovered cards this run")
    ap.add_argument("--only", help="Comma-separated note ids to act on")
    args = ap.parse_args()
    asyncio.run(main_async(args))


if __name__ == "__main__":
    main()
