#!/usr/bin/env python3
"""MEDIA stage for audio-only podcast sources: like scripts/generate_media.py, but there is no
video to take a screenshot from, so every card shares the show's cover.

STAGE   (default) clip every sentence, optionally voice the explanation, and write a draft
        whose *_file fields are absolute paths in _media.media_dir(source_id).
BATCH   build_batches() turns one or more staged drafts into _tango.Batch files of
        create_note ops. finish_episode.py --batch calls it for every staged episode at once.

--no-explanation-tts    Write the explanation but no spoken audio for it, so an episode is
                        bound only by ffmpeg. audio_fill.py can voice the cards later, as they
                        come due.
"""
import argparse
import asyncio
import json
import os
import subprocess
import sys
from pathlib import Path

SKILL_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(SKILL_DIR, "scripts"))
from _config import deck_main, load_config
from _env import load_skill_env, require_healthy_gemini_key
from _media import keep, media_dir
from _style import refuse_if_bad_explanations, refuse_if_missing_english
from _tango import MAX_BATCH_MEDIA_BYTES, Batch, select
import push as push_mod

TTS_CONCURRENCY = 3


def clip_audio(audio_path, start_ms, end_ms, out_path):
    """Cut one sentence out of the episode audio.

    `-ac 1` and `aresample` are load-bearing, not size optimisations. Encoding some files
    straight through to libmp3lame trips an ffmpeg bug ("inadequate AVFrame plane padding",
    "Error encoding a frame", exit 234), depending on the bit rate and even the cut length.
    Passing the frames through a resampler reallocates them with the padding libmp3lame
    wants. Mono also halves the media for what is mostly one voice."""
    pad = 150
    start_s = max(0, (start_ms - pad)) / 1000
    duration_s = (end_ms - start_ms + 2 * pad) / 1000
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error",
         "-ss", f"{start_s:.3f}", "-i", audio_path, "-t", f"{duration_s:.3f}",
         "-vn", "-af", "aresample=async=1:first_pts=0", "-ac", "1",
         "-acodec", "libmp3lame", "-q:a", "4", out_path],
        check=True,
    )


async def gemini_tts(text, out_path, semaphore):
    # Video mode's TTS, so the model (and push.py's tts:: tag) stays in one place.
    from generate_media import gemini_tts as _tts
    await _tts(text, out_path, semaphore)


async def stage_one(audio_path, source_id, idx, candidate, workdir, semaphore, explanation_tts):
    sent_local = os.path.join(workdir, f"sm_{source_id}_{idx:03d}.mp3")
    exp_local = os.path.join(workdir, f"sm_explain_{source_id}_{idx:03d}.mp3")

    loop = asyncio.get_event_loop()
    jobs = [loop.run_in_executor(None, clip_audio, audio_path,
                                 candidate["sentence_start_ms"], candidate["sentence_end_ms"],
                                 sent_local)]
    if explanation_tts:
        jobs.append(gemini_tts(candidate["explanation"], exp_local, semaphore))
    await asyncio.gather(*jobs)

    candidate["sentenceAudio_file"] = keep(sent_local)
    candidate["explanationAudio_file"] = keep(exp_local) if explanation_tts else ""
    return candidate


async def stage_async(args):
    load_skill_env()
    explanation_tts = not args.no_explanation_tts
    if explanation_tts:
        require_healthy_gemini_key()

    with open(args.candidates, encoding="utf-8") as f:
        data = json.load(f)

    # House-style gate: refuse before any ffmpeg/TTS spend.
    refuse_if_bad_explanations(
        [(c["lemma"], c.get("explanation", "")) for c in data["candidates"]],
        "generate_media_podcast.py")
    refuse_if_missing_english(
        [(c["lemma"], c.get("explanation", ""), c.get("english", "")) for c in data["candidates"]], "generate_media_podcast.py")

    cover = str(Path(args.cover).expanduser().resolve()) if args.cover else ""
    workdir = str(media_dir(args.source_id))
    sem = asyncio.Semaphore(TTS_CONCURRENCY)
    data["candidates"] = await asyncio.gather(*[
        stage_one(args.audio, args.source_id, i, c, workdir, sem, explanation_tts)
        for i, c in enumerate(data["candidates"])
    ])
    for c in data["candidates"]:
        c["picture_file"] = cover  # build_batches swaps in the stored cover key when it can
    data["source_id"] = args.source_id
    data["extra_tags"] = [t.strip() for t in (args.episode_tag or "").split(",") if t.strip()]
    with open(args.draft_out, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
    print(f"Staged media for {len(data['candidates'])} cards in {workdir} -> {args.draft_out}",
          file=sys.stderr, flush=True)


def stored_cover_key(tag_prefix):
    """The media key of the show's cover already in Tango, if any card from the show has one.

    Every card from a show shares one picture. Batch dedupes a path within one batch, so
    without this each batch would upload the cover again. The local file is the fallback for
    the very first batch."""
    for n in select():
        if tag_prefix and n.get("picture_key") and any(t.startswith(tag_prefix) for t in n.get("tags", [])):
            return n["picture_key"]
    return None


def _new_media_bytes(batch, field_dicts):
    """Bytes these notes would add to the batch (local files it does not hold yet)."""
    seen = {str(p) for p in batch.media.values()}
    paths = {str(v.resolve()) for f in field_dicts for v in f.values() if isinstance(v, Path)}
    return sum(os.path.getsize(p) for p in paths - seen)


def build_batches(name, drafts, queue="back", tag_prefix=""):
    """One or more Batch files for a list of (episode_key, draft_path).

    Dedupes against the snapshot like push.py: a (word_form, reading) already in
    Tango, or already earlier in this run, is left out and reported. An episode
    never straddles two files, so its outcome can be read off one results file;
    a new file starts when the next episode would pass the 40 MB media cap.

    Returns {"batches": [{"path", "episodes": {key: [op index, ...]}}],
             "episodes": {key: {"cards": n, "duplicates": [lemma, ...]}}}."""
    have = {(n["word_form"], n["reading"]) for n in select()}
    cover_key = stored_cover_key(tag_prefix)
    main_deck = deck_main(load_config())

    out = {"batches": [], "episodes": {}}
    state = {"batch": None, "ops": {}, "front": []}

    def flush():
        b = state["batch"]
        if b is not None and len(b):
            if queue == "front" and state["front"]:
                b.reposition(state["front"], "front", label="queue front")
            path = b.save()
            out["batches"].append({"path": str(path), "episodes": state["ops"]})
        n = len(out["batches"]) + 1
        state.update(batch=Batch(name if n == 1 else f"{name}-{n}"), ops={}, front=[])

    flush()
    for key, draft_path in drafts:
        with open(draft_path, encoding="utf-8") as f:
            data = json.load(f)
        refuse_if_bad_explanations(
            [(c["lemma"], c.get("explanation", "")) for c in data["candidates"]], "generate_media_podcast.py")
        refuse_if_missing_english(
            [(c["lemma"], c.get("explanation", ""), c.get("english", "")) for c in data["candidates"]], "generate_media_podcast.py")

        notes, dupes = [], []
        for c in data["candidates"]:
            fields = push_mod.build_note(c, data.get("source_url", ""), push_mod.PERMANENT_TAG_VIDEO,
                                         data.get("source_id"), data.get("extra_tags"))
            k = (fields["word_form"], fields["reading"])
            if k in have:
                dupes.append(c["lemma"])
                continue
            have.add(k)
            if cover_key:
                fields["picture_key"] = cover_key  # a media/ key passes through Batch unchanged
            notes.append((c, fields))
        out["episodes"][key] = {"cards": len(notes), "duplicates": dupes}
        if not notes:
            continue

        size = _new_media_bytes(state["batch"], [f for _, f in notes])
        if len(state["batch"]) and state["batch"].media_bytes() + size > MAX_BATCH_MEDIA_BYTES:
            flush()
        b = state["batch"]
        ops = []
        for c, fields in notes:
            # push.build_note + create_note rather than push.add_to_batch: the cover
            # key has to replace the local picture path before the op is built.
            ref = b.create_note(f"{fields['word_form']} [{c.get('i_level', '')}] ep {key}",
                                deck=c.get("deck") or None, **fields)
            ops.append(int(ref[1:]))
            if (c.get("deck") or main_deck) == main_deck:
                state["front"].append(ref)
        state["ops"][key] = ops
    flush()
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--audio", required=True)
    ap.add_argument("--cover", default="", help="picture for every card (optional)")
    ap.add_argument("--candidates", required=True)
    ap.add_argument("--source-id", required=True)
    ap.add_argument("--draft-out", required=True)
    ap.add_argument("--no-explanation-tts", action="store_true",
                    help="write the explanation but generate no spoken audio for it")
    ap.add_argument("--episode-tag", default="",
                    help="comma-separated extra tags, e.g. podcast::my-show::0001-0100::ep0001")
    args = ap.parse_args()
    asyncio.run(stage_async(args))


if __name__ == "__main__":
    main()
