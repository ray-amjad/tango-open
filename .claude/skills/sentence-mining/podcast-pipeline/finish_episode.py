#!/usr/bin/env python3
"""MEDIA + WRITE + bookkeeping for podcast episodes.

Wraps generate_media_podcast.py so a mining agent runs two commands per episode and spends
the rest of its turn on the only stage that needs judgement (CURATE and EXPLAIN). It also
records the outcome in state.json and deletes the episode audio.

An episode is not done when the media is cut. Three steps, each recorded in state.json:

    finish_episode.py --episode 1 --curated <slug>-1.curated.json   # -> staged
    finish_episode.py --episode 1 --zero-cards     # nothing survived CURATE -> done, 0 cards
    finish_episode.py --batch [--name NAME] [--queue back]          # every staged -> batched
    python3 ../scripts/tango.py apply <batch.json>                  # (references/tango.md)
    finish_episode.py --applied <batch.json>                        # batched -> done

--batch combines every staged episode into as few batch files as the 40 MB media cap allows.
Run it from one process (the orchestrator), not from the mining agents.

The audio is deleted once the cards are confirmed in Tango: a back catalogue is gigabytes.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "scripts"))
from episodes import add_show_arg, get_show, load_state, save_state, state_lock


def update(show, ep, **fields):
    """Record fields on one episode, under the cross-process lock. A field set to None is
    removed."""
    with state_lock(show):
        state = load_state(show)
        _apply(state["episodes"][ep], fields)
        save_state(show, state)


def _apply(entry, fields):
    for f, v in fields.items():
        if v is None and f != "cards":
            entry.pop(f, None)
        else:
            entry[f] = v.strip() if isinstance(v, str) and f == "note" else v


def cleanup(show, ep):
    """Drop the audio, the raw transcript and the staged clips (the batch file carries
    them inline, and Tango holds them once applied). The candidates + draft JSON
    stay: they are small, and they are the only record of what was dropped at CURATE."""
    for name in (f"ep{ep}.mp3", f"ep{ep}.transcript.json"):
        (show.dir / name).unlink(missing_ok=True)
    from _media import media_dir
    shutil.rmtree(media_dir(show.source_id(ep)), ignore_errors=True)


def cmd_stage(show, args):
    ep = args.episode
    entry = load_state(show)["episodes"].get(ep)
    if not entry:
        sys.exit(f"episode {ep} not in {show.state_path}")
    if not args.zero_cards and not args.curated:
        sys.exit("--curated is required unless --zero-cards is passed")
    n = 0
    if not args.zero_cards:
        with open(args.curated, encoding="utf-8") as f:
            n = len(json.load(f).get("candidates", []))
    if n == 0:
        update(show, ep, status="done", cards=0, note="no candidate survived CURATE")
        if not args.keep_audio:
            cleanup(show, ep)
        print(f"episode {ep}: 0 cards, marked done")
        return

    audio = show.dir / f"ep{ep}.mp3"
    if not audio.exists():
        sys.exit(f"{audio} missing — re-run source_episode.py for episode {ep}")

    draft = show.dir / f"{show.source_id(ep)}.draft.json"
    cmd = [
        sys.executable, os.path.join(HERE, "generate_media_podcast.py"),
        "--audio", str(audio),
        "--candidates", args.curated,
        "--source-id", show.source_id(ep),
        "--draft-out", str(draft),
        "--episode-tag", entry["tag"],
    ]
    if show.cover:
        cmd += ["--cover", str(show.cover)]
    if not args.explanation_tts:
        cmd.append("--no-explanation-tts")
    proc = subprocess.run(cmd, capture_output=True, text=True)
    sys.stderr.write(proc.stderr)
    if proc.returncode != 0:
        update(show, ep, status="failed", cards=None, note="generate_media_podcast.py failed")
        sys.exit(f"episode {ep} failed at MEDIA")

    # Clear any note left by an earlier failed attempt, so a retried episode does
    # not read as failed forever. The audio stays until the cards are confirmed.
    update(show, ep, status="staged", cards=None, note=" ", draft=str(draft))
    print(f"episode {ep}: {n} cards staged; run finish_episode.py --batch once the run's episodes are staged")


def cmd_batch(show, args):
    from generate_media_podcast import build_batches

    # Hold the state lock for the whole build (seconds of local file work) so a
    # concurrent --episode finishing meanwhile cannot be half-recorded.
    with state_lock(show):
        state = load_state(show)
        eps = state["episodes"]
        keys = [str(k) for k in args.episodes] if args.episodes else \
            [k for k, e in eps.items() if e["status"] == "staged"]
        keys = [k for k in keys if k in eps and eps[k]["status"] == "staged" and eps[k].get("draft")]
        if not keys:
            print("no staged episodes")
            return
        res = build_batches(args.name or show.slug, [(k, eps[k]["draft"]) for k in keys], args.queue, show.tag_prefix)
        for b in res["batches"]:
            for k, ops in b["episodes"].items():
                _apply(eps[k], {"status": "batched", "batch": b["path"], "ops": ops})
        zero = []
        for k, info in res["episodes"].items():
            _apply(eps[k], {"duplicates": len(info["duplicates"])})
            if info["cards"] == 0:  # every word already in Tango: nothing to apply
                _apply(eps[k], {"status": "done", "cards": 0, "note": "all candidates already in Tango"})
                zero.append(k)
        save_state(show, state)

    for k in zero:
        if not args.keep_audio:
            cleanup(show, k)
    print(json.dumps({
        "batches": [{"path": b["path"], "episodes": len(b["episodes"]),
                     "cards": sum(len(v) for v in b["episodes"].values())} for b in res["batches"]],
        "duplicates": {k: v["duplicates"] for k, v in res["episodes"].items() if v["duplicates"]},
        "done_with_zero_cards": zero,
    }, ensure_ascii=False, indent=1))
    if res["batches"]:
        print("next: python3 scripts/tango.py apply <batch> for each, then finish_episode.py --applied <batch>")


def cmd_applied(show, args):
    from _tango import load_results

    path = str(Path(args.applied).expanduser().resolve())
    results = {r["i"]: r for r in load_results(path)}  # raises if tango.py results was not run
    finished = []
    with state_lock(show):
        state = load_state(show)
        for k, e in state["episodes"].items():
            if e["status"] != "batched" or str(Path(e.get("batch", "")).resolve()) != path:
                continue
            created = dup = 0
            errors = []
            for i in e.get("ops", []):
                r = results.get(i)
                if r and r["ok"]:
                    created += 1
                elif r and "duplicate" in str(r.get("error", "")).lower():
                    # The same word in two episodes: a normal outcome.
                    dup += 1
                else:
                    errors.append(str(r.get("error") if r else f"op {i} missing from results"))
            fields = {"cards": created, "ops": None, "duplicates": e.get("duplicates", 0) + dup}
            if errors:
                # Keep the audio and the clips so the episode can be re-run; its created
                # cards will dedupe against the next snapshot.
                fields.update(status="failed", note=f"{len(errors)} create_note failed: {errors[0][:200]}")
            else:
                fields.update(status="done", note=" ")
                finished.append(k)
            _apply(e, fields)
            print(f"episode {k}: {created} created, {dup} duplicate, {len(errors)} failed -> {fields['status']}")
        save_state(show, state)
    for k in finished:
        if not args.keep_audio:
            cleanup(show, k)
    print("pull a fresh snapshot before the next --batch, so its dedupe sees these cards")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    add_show_arg(ap)
    mode = ap.add_mutually_exclusive_group(required=True)
    mode.add_argument("--episode", help="stage one episode's media (needs --curated or --zero-cards)")
    mode.add_argument("--batch", action="store_true", help="build Tango batch file(s) from staged episodes")
    mode.add_argument("--applied", metavar="BATCH_JSON",
                      help="read an applied batch's results (tango.py results) and mark its episodes done")
    ap.add_argument("--curated")
    ap.add_argument("--zero-cards", action="store_true",
                    help="CURATE kept nothing; record the episode as done with 0 cards")
    ap.add_argument("--name", help="--batch: batch file name (default: the show's name)")
    ap.add_argument("--queue", choices=["front", "back"], default="back",
                    help="--batch: where the cards go in the new queue (podcast-mode.md: expect back)")
    ap.add_argument("--episodes", nargs="*", help="--batch: only these staged episodes")
    ap.add_argument("--explanation-tts", action="store_true",
                    help="--episode: also voice the explanations now (default: leave it to audio_fill.py)")
    ap.add_argument("--keep-audio", action="store_true")
    args = ap.parse_args()

    show = get_show(args.show)
    if args.batch:
        cmd_batch(show, args)
    elif args.applied:
        cmd_applied(show, args)
    else:
        cmd_stage(show, args)


if __name__ == "__main__":
    main()
