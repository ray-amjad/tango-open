#!/usr/bin/env python3
"""AUDIO MODE — generate explanation TTS just in time, not in bulk.

Every other media script in this skill makes audio for cards it is creating. This one
walks the collection you already have and fills the gap on cards that have an
explanation but no explanation audio.

WHY IT IS NOT A BULK BACKFILL. Audio is the expensive part of a card (about 99% of
the cost) and it is the part most likely to be obsoleted by a better TTS model. So
the default selects only cards you are about to SEE — soonest due first — and stops
at a dollar budget. You buy audio at the rate you actually study.

WHY IT STAMPS THE MODEL. Every note it touches gets a `tts::<model>` tag. Without that
tag a future regeneration cannot tell a card made by this model from one made three
models ago. `--stale` is the other half: it selects cards that HAVE audio but were
NOT made by the current model, so a model upgrade becomes one command.

  # the normal top-up: what you will see in the next week, capped at $5
  python3 scripts/audio_fill.py --due-in 7 --budget-usd 5

  # see the plan and the price, call nothing
  python3 scripts/audio_fill.py --due-in 7 --dry-run

  # a specific batch
  python3 scripts/audio_fill.py --tag my-batch

Reads the local Tango snapshot and writes nothing: the audio and the model tags go into
ONE Tango batch file (more if the audio passes the batch size cap), applied with
`tango.py apply` (references/tango.md).

  # after a better model lands: re-render what the old one made
  python3 scripts/audio_fill.py --stale --budget-usd 20
"""
import argparse
import asyncio
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import wave
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _env import load_skill_env, gemini_client
from _speed import tempo_args  # noqa: E402
from _config import deck_main, load_config
from _media import media_dir
from _tango import MAX_BATCH_MEDIA_BYTES, Batch, SnapshotMissing, load_snapshot, notes
from generate_media_bank import GEMINI_MODEL, GEMINI_VOICE, model_tag

# Tango's deck options are not in the snapshot, so --due-in uses a fresh deck's setting unless
# --new-per-day says otherwise.
DEFAULT_NEW_PER_DAY = 10
UNSCHEDULED = 10**9

# USD per 1M tokens, Gemini 3.8 Flash TTS from 2027-01-01, paid tier. Check
# https://ai.google.dev/gemini-api/docs/pricing and change these when the price or model changes.
PRICE_IN_PER_M = 1.00
PRICE_OUT_PER_M = 18.00

# Measured over 100 cards: 116 chars -> 61.5 text tok in,
# 607 audio tok out. Used only to PRICE a batch before running it; the figures
# printed at the end come from each response's usage_metadata, not from these.
TOK_IN_PER_CHAR = 0.53
TOK_OUT_PER_CHAR = 5.23


def price_of(chars: int) -> float:
    return (chars * TOK_IN_PER_CHAR / 1e6 * PRICE_IN_PER_M
            + chars * TOK_OUT_PER_CHAR / 1e6 * PRICE_OUT_PER_M)


def strip_html(s: str) -> str:
    s = re.sub(r"<br\s*/?>", " ", s)
    s = re.sub(r"<[^>]+>", "", s)
    return s.replace("&nbsp;", " ").strip()


async def tts_once(text: str, out_path: Path, semaphore):
    """TTS `text` to mp3 at `out_path`. Returns (in_tokens, out_tokens, seconds)."""
    from google import genai
    from google.genai import types
    from google.genai import errors as genai_errors

    client = gemini_client()  # v1beta: see _env.gemini_client
    async with semaphore:
        for attempt in range(5):
            try:
                resp = await client.aio.models.generate_content(
                    model=GEMINI_MODEL,
                    contents=text,
                    config=types.GenerateContentConfig(
                        response_modalities=["AUDIO"],
                        speech_config=types.SpeechConfig(
                            voice_config=types.VoiceConfig(
                                prebuilt_voice_config=types.PrebuiltVoiceConfig(
                                    voice_name=GEMINI_VOICE
                                )
                            )
                        ),
                    ),
                )
                # A blocked/empty response carries no audio part. Retry rather than
                # crash the whole gather.
                cand = (resp.candidates or [None])[0]
                parts = getattr(getattr(cand, "content", None), "parts", None)
                if not parts or getattr(getattr(parts[0], "inline_data", None), "data", None) is None:
                    if attempt < 4:
                        await asyncio.sleep(3 * (attempt + 1))
                        continue
                    raise RuntimeError("Gemini TTS returned no audio after retries")
                break
            except genai_errors.ClientError as e:
                if getattr(e, "code", None) == 429 and attempt < 4:
                    await asyncio.sleep(10 * (attempt + 1))
                    continue
                raise

    pcm = resp.candidates[0].content.parts[0].inline_data.data
    wav_path = out_path.with_suffix(out_path.suffix + ".tmp.wav")
    if pcm[:4] == b"RIFF":  # 3.8+: already a WAV with a header
        with open(str(wav_path), "wb") as fh:
            fh.write(pcm)
    else:  # older models: headerless 24kHz s16le mono PCM
        with wave.open(str(wav_path), "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(24000)
            wf.writeframes(pcm)
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-i", str(wav_path), *tempo_args(text, str(wav_path)),
         "-codec:a", "libmp3lame", "-q:a", "4", str(out_path)],
        check=True,
    )
    wav_path.unlink()

    u = resp.usage_metadata
    return (u.prompt_token_count or 0, u.candidates_token_count or 0,
            len(pcm) / 2 / 24000)


async def do_one(job, workdir, semaphore, results, lock, total):
    """TTS one job into the run's staging dir. Writes nothing to Tango."""
    try:
        out = Path(workdir) / job["filename"]
        if out.exists():
            # Staged by an earlier run whose batch was never applied. The filename is a
            # digest of note + text + model, so it is the same audio: don't pay twice.
            tin = tout = 0
            secs = out.stat().st_size / 16000  # rough; only for the summary line
            reused = True
        else:
            tin, tout, secs = await tts_once(job["text"], out, semaphore)
            reused = False
        async with lock:
            results.append({"noteId": job["noteId"], "word": job["word"], "ok": True,
                            "in_tokens": tin, "out_tokens": tout, "audio_secs": secs,
                            "chars": len(job["text"]), "file": str(out), "reused": reused})
            n = len(results)
        print(f"  [{n}/{total}] {job['word']}  {secs:.1f}s  "
              f"{'reused staged file' if reused else f'{tout} audio tok'}", flush=True)
    except Exception as e:
        async with lock:
            results.append({"noteId": job["noteId"], "word": job["word"], "ok": False,
                            "error": f"{type(e).__name__}: {e}"})
        print(f"  !! {job['word']}: {type(e).__name__}: {e}", file=sys.stderr, flush=True)


def build_batches(jobs, results):
    """One update_note per voiced card: the audio key AND the model tag together.

    Because both ride in one op, a card can never end up tagged with a model whose audio
    did not land (the old two-step write had to stamp the tag last to get that). Older
    tts:: tags are dropped in the same op, so a re-render cannot leave the note claiming
    two models. Batches split at the media cap; normally there is one."""
    ok = {r["noteId"]: r for r in results if r["ok"]}
    stamp = time.strftime("%Y%m%d-%H%M")
    batches, batch = [], None
    for j in jobs:  # job order = soonest due first
        r = ok.get(j["noteId"])
        if not r:
            continue
        size = Path(r["file"]).stat().st_size
        if batch is None or batch.media_bytes() + size > MAX_BATCH_MEDIA_BYTES:
            batch = Batch(f"audio-fill-{stamp}-{len(batches) + 1}")
            batches.append(batch)
        batch.update(j["note"], j["word"], explanation_audio_key=Path(r["file"]))
        batch.set_tags(j["note"], add=[model_tag()], remove=j["old_tts_tags"])
    return [b.save() for b in batches]


async def run(jobs, concurrency, report_path):
    semaphore = asyncio.Semaphore(concurrency)
    lock = asyncio.Lock()
    results = []
    started = time.time()
    # Persistent, not a tempdir: if the batch is never applied, the next run reuses the audio.
    workdir = media_dir("audio-fill")
    await asyncio.gather(*(do_one(j, workdir, semaphore, results, lock, len(jobs))
                           for j in jobs))
    elapsed = time.time() - started

    ok = [r for r in results if r["ok"]]
    bad = [r for r in results if not r["ok"]]
    tin = sum(r["in_tokens"] for r in ok)
    tout = sum(r["out_tokens"] for r in ok)
    cost_in, cost_out = tin / 1e6 * PRICE_IN_PER_M, tout / 1e6 * PRICE_OUT_PER_M
    cost = cost_in + cost_out
    paid = [r for r in ok if not r["reused"]]

    print()
    print(f"done: {len(ok)} voiced ({len(ok) - len(paid)} reused from staging), "
          f"{len(bad)} failed, {elapsed/60:.1f} min")
    print(f"  text in    {tin:>9,} tok   ${cost_in:.4f}")
    print(f"  audio out  {tout:>9,} tok   ${cost_out:.4f}")
    print(f"  TOTAL                      ${cost:.4f}")
    if paid:
        secs = sum(r["audio_secs"] for r in paid)
        print(f"  per card                   ${cost/len(paid):.5f}")
        print(f"  audio: {secs/60:.1f} min total, {secs/len(paid):.1f}s mean")
    if bad:
        print("\n  failed notes are left out of the batch — re-run the same "
              "selection to retry only them.")

    paths = [p for p in build_batches(jobs, results) if p]
    if paths:
        print(f"\n{len(ok)} card(s) to update, tagged {model_tag()}, in {len(paths)} batch file(s):")
        for p in paths:
            print(f"  {p}")
        print("NOTHING IS WRITTEN YET. Apply each batch with python3 scripts/tango.py apply <batch> "
              "(references/tango.md), then take a fresh snapshot.")

    if report_path:
        Path(report_path).write_text(json.dumps({
            "model": GEMINI_MODEL, "voice": GEMINI_VOICE, "tag": model_tag(),
            "voiced": len(ok), "failed": len(bad), "batches": [str(p) for p in paths],
            "in_tokens": tin, "out_tokens": tout, "cost_usd": round(cost, 6),
            "cost_per_card_usd": round(cost / len(paid), 6) if paid else None,
            "elapsed_sec": round(elapsed, 1), "results": results,
        }, ensure_ascii=False, indent=1), encoding="utf-8")
        print(f"\nreport -> {report_path}")
    return 1 if bad else 0


def today_day(snap, override):
    """Today as a Tango day number (days since collection creation), for --due-in.

    --today-day if given, else the snapshot's own `today_day`. Returns (day, how)."""
    if override is not None:
        return override, "--today-day"
    if snap.get("today_day") is not None:
        return int(snap["today_day"]), "snapshot today_day"
    sys.exit("--due-in: this snapshot has no today_day; take a fresh one or pass --today-day N")


def select(args, cfg):
    """Resolve the selection flags into an ordered, priced job list."""
    tag = model_tag()
    # Writers need a recent snapshot (update_note carries the note's version); a dry run doesn't.
    snap = load_snapshot(max_age_hours=None if args.dry_run else 12, full=True)
    pool = notes(full=True)

    parts = []
    if args.note_ids:
        want = {x.strip() for x in args.note_ids.split(",") if x.strip()}
        pool = [n for n in pool if n["id"] in want]
        parts.append(f"{len(want)} note id(s)")
    if args.tag:
        pool = [n for n in pool if args.tag in n.get("tags", [])]
        parts.append(f"tag {args.tag}")
    if args.deck:
        pool = [n for n in pool if n["card"].get("deck") == args.deck]
        parts.append(f"deck {args.deck}")
    where = " AND ".join(parts) or "whole collection"
    if args.stale:
        # Has audio, but not from this model. Untagged counts as stale: audio made
        # before the tag scheme existed has unknown provenance.
        pool = [n for n in pool if tag not in n.get("tags", [])]
        where = f"({where}) without {tag}"

    if args.due_in is not None:
        # "What will I actually see in the next N days" is TWO populations, and
        # missing the second one is the easy mistake: reviews coming due, AND the
        # new cards the deck will hand out at new/day a day.
        today, how = today_day(snap, args.today_day)
        horizon = today + args.due_in
        rev = [n for n in pool
               if n["card"].get("queue") == "learning"
               or (n["card"].get("queue") == "review" and n["card"].get("due_day") is not None
                   and n["card"]["due_day"] <= horizon)]

        main_deck = deck_main(cfg)
        per_day = args.new_per_day
        budget = per_day * max(args.due_in, 1)
        # new_position is the order Tango hands new cards out.
        new_cards = sorted((n for n in pool if n["card"].get("deck") == main_deck
                            and n["card"].get("queue") == "new"),
                           key=lambda n: n["card"].get("new_position") or 0)
        upcoming = new_cards[:budget]
        seen, picked = set(), []
        for n in rev + upcoming:
            if n["id"] not in seen:
                seen.add(n["id"])
                picked.append(n)
        pool = picked
        where = (f"({where}) AND [due_day<={horizon} (today={today}, {how}; {len(rev)} notes) "
                 f"OR next {budget} new cards ({len(upcoming)} notes), new/day={per_day}]")

    if not pool:
        print(f"no notes match: {where}", file=sys.stderr)
        return [], where, {}

    jobs, skip = [], {"has_audio": 0, "no_explanation": 0}
    for n in pool:
        has_audio = bool((n.get("explanation_audio_key") or "").strip())
        if has_audio and not args.stale:
            skip["has_audio"] += 1
            continue
        if not has_audio and args.stale:
            # --stale means "re-render", not "fill". A gap is the default mode's job.
            skip["no_audio"] = skip.get("no_audio", 0) + 1
            continue
        text = strip_html(n.get("explanation") or "")
        if not text:
            skip["no_explanation"] += 1
            continue
        digest = hashlib.sha1(f"{n['id']}:{text}:{GEMINI_MODEL}".encode()).hexdigest()[:10]
        c = n["card"]
        jobs.append({
            "noteId": n["id"], "note": n,
            "word": strip_html(n.get("word_form") or "") or "?",
            "text": text,
            "old_tts_tags": [t for t in n.get("tags", []) if t.startswith("tts::") and t != tag],
            "filename": f"sm_explain_{digest}.mp3",
            # Soonest due first: that is the whole point of the mode. Only review cards
            # have a due day; anything without a schedule sorts last.
            "due": c["due_day"] if c.get("type") in ("review", "relearning")
                   and c.get("due_day") is not None else UNSCHEDULED,
        })
    jobs.sort(key=lambda j: j["due"])
    return jobs, where, skip


def main():
    ap = argparse.ArgumentParser(
        formatter_class=argparse.RawDescriptionHelpFormatter, description=__doc__)
    ap.add_argument("--tag", help="Only notes carrying this tag.")
    ap.add_argument("--deck", help="Only cards in this Tango deck.")
    ap.add_argument("--note-ids", help="Comma-separated Tango note ids. Default: the whole collection.")
    ap.add_argument("--due-in", type=int, metavar="N",
                    help="Cards you will SEE within N days: reviews coming due, plus the next (new/day x N) new cards. THE JUST-IN-TIME SELECTOR.")
    ap.add_argument("--today-day", type=int, metavar="N",
                    help="Today's Tango day number for --due-in (default: derived from the snapshot).")
    ap.add_argument("--new-per-day", type=int, default=DEFAULT_NEW_PER_DAY,
                    help=f"Main deck new cards per day for --due-in (default {DEFAULT_NEW_PER_DAY}).")
    ap.add_argument("--stale", action="store_true",
                    help="Re-render cards whose audio did NOT come from the current model.")
    ap.add_argument("--limit", type=int, default=0, help="Cap the batch (0 = no cap).")
    ap.add_argument("--budget-usd", type=float, default=0.0,
                    help="Stop adding cards once the ESTIMATE passes this. 0 = no cap.")
    ap.add_argument("--concurrency", type=int, default=6,
                    help="Parallel TTS calls. Use 3 on the free tier (10 RPM cap).")
    ap.add_argument("--dry-run", action="store_true",
                    help="Show the plan and the price. No TTS, no batch saved.")
    ap.add_argument("--report", help="Write a JSON cost report here.")
    args = ap.parse_args()

    load_skill_env()
    cfg = load_config()
    try:
        jobs, where, skip = select(args, cfg)
    except SnapshotMissing as e:
        sys.exit(str(e))
    print(f"selection: {where}")
    if skip:
        print("  skipped: " + ", ".join(f"{v} {k}" for k, v in skip.items() if v))
    print(f"  eligible: {len(jobs)}")
    if not jobs:
        return 0

    total_all = price_of(sum(len(j["text"]) for j in jobs))
    print(f"  full cost if you did them all: ${total_all:.2f}")

    if args.limit:
        jobs = jobs[:args.limit]
    if args.budget_usd:
        kept, spend = [], 0.0
        for j in jobs:
            c = price_of(len(j["text"]))
            if spend + c > args.budget_usd:
                break
            kept.append(j)
            spend += c
        if len(kept) < len(jobs):
            print(f"  budget ${args.budget_usd:.2f} -> taking {len(kept)} of {len(jobs)}")
        jobs = kept
    if not jobs:
        print("  budget too small for even one card", file=sys.stderr)
        return 1

    chars = sum(len(j["text"]) for j in jobs)
    print(f"\nto generate: {len(jobs)} cards, {chars:,} chars")
    print(f"estimated:   ${price_of(chars):.2f}   (the real figure prints at the end)")
    scheduled = [j for j in jobs if j["due"] < UNSCHEDULED]
    print(f"scheduled cards in this batch: {len(scheduled)} "
          f"(the rest have no review date yet)")

    if args.dry_run:
        print()
        for j in jobs[:20]:
            when = f"day {j['due']}" if j["due"] < UNSCHEDULED else "unscheduled"
            print(f"  {j['word']}  ({len(j['text'])} chars, due {when})")
        if len(jobs) > 20:
            print(f"  ... and {len(jobs)-20} more")
        print("\nDRY RUN — no TTS, no batch saved, nothing written.")
        return 0

    print(f"\nmodel {GEMINI_MODEL}, voice {GEMINI_VOICE}, concurrency {args.concurrency}\n")
    return asyncio.run(run(jobs, args.concurrency, args.report))


if __name__ == "__main__":
    sys.exit(main())
