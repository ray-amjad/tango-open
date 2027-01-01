#!/usr/bin/env python3
"""For each candidate: clip sentence audio, grab middle frame, generate explanation TTS.

Input: a candidates JSON file where each candidate already has an `explanation` field
       filled in by the agent.
Output: a draft.json with `sentenceAudio`, `picture`, and `explanationAudio` filenames
        added to each candidate.

Cards are processed concurrently (a pool of TTS_CONCURRENCY workers). Media is staged
in <work_dir>/media/<source_id>/ and each *_file field holds its absolute path; push.py
turns the draft into a Tango batch that carries the files inline (references/tango.md).
"""
import argparse
import asyncio
import json
import os
import subprocess
import sys
import wave
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _env import load_skill_env, require_healthy_gemini_key, gemini_client
from _media import keep, media_dir
from _style import refuse_if_bad_explanations, refuse_if_missing_english
from _speed import LEARNER_TAG, count_morae, is_learner_source, learner_clip, tempo_args  # noqa: E402

# 3.8 returns a finished WAV; older models returned raw PCM.
GEMINI_MODEL = "gemini-3.8-flash-tts"
GEMINI_VOICE = "Puck"
# Gemini TTS has a 10 RPM cap on the free tier. 3 concurrent workers each make one
# TTS call per card; spaced across ffmpeg/screenshot work that stays well under the
# cap while keeping three audio generations in flight at once.
TTS_CONCURRENCY = 3


def clip_audio(video_path, start_ms, end_ms, out_path):
    """Extract sentence audio as mp3 with a small lead-in/out pad."""
    pad = 150
    start_s = max(0, (start_ms - pad)) / 1000
    duration_s = (end_ms - start_ms + 2 * pad) / 1000
    subprocess.run(
        [
            "ffmpeg", "-y", "-loglevel", "error",
            "-ss", f"{start_s:.3f}",
            "-i", video_path,
            "-t", f"{duration_s:.3f}",
            "-vn", "-acodec", "libmp3lame", "-q:a", "4",
            out_path,
        ],
        check=True,
    )


def grab_screenshot(video_path, start_ms, end_ms, out_path):
    middle_s = ((start_ms + end_ms) / 2) / 1000
    subprocess.run(
        [
            "ffmpeg", "-y", "-loglevel", "error",
            "-ss", f"{middle_s:.3f}",
            "-i", video_path,
            "-vframes", "1",
            "-vf", "scale='min(640,iw)':-2",
            "-q:v", "3",
            out_path,
        ],
        check=True,
    )


async def gemini_tts(text, out_path, semaphore):
    """Generate Japanese explanation audio with Gemini Flash TTS. Writes mp3."""
    from google import genai
    from google.genai import types
    from google.genai import errors as genai_errors

    client = gemini_client()  # v1beta: see _env.gemini_client
    async with semaphore:
        # Retry up to 5 times on 429 (free tier is 10 RPM, easy to bump into).
        for attempt in range(5):
            try:
                resp = await client.aio.models.generate_content(
                    model=GEMINI_MODEL,
                    contents=text,
                    config=types.GenerateContentConfig(
                        response_modalities=["AUDIO"],
                        speech_config=types.SpeechConfig(
                            voice_config=types.VoiceConfig(
                                prebuilt_voice_config=types.PrebuiltVoiceConfig(voice_name=GEMINI_VOICE)
                            )
                        ),
                    ),
                )
                break
            except genai_errors.ClientError as e:
                if getattr(e, "code", None) == 429 and attempt < 4:
                    # Use server-suggested retry delay if available, else exp backoff.
                    delay = 10 * (attempt + 1)
                    await asyncio.sleep(delay)
                    continue
                raise
    pcm = resp.candidates[0].content.parts[0].inline_data.data

    # Transcode to mp3 so media size stays small.
    wav_path = out_path + ".tmp.wav"
    if pcm[:4] == b"RIFF":  # 3.8+: already a WAV with a header
        with open(wav_path, "wb") as fh:
            fh.write(pcm)
    else:  # older models: headerless 24kHz s16le mono PCM
        with wave.open(wav_path, "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(24000)
            wf.writeframes(pcm)
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-i", wav_path, *tempo_args(text, wav_path),
         "-codec:a", "libmp3lame", "-q:a", "4", out_path],
        check=True,
    )
    os.remove(wav_path)


async def process_one(video_path, source_id, idx, candidate, workdir, semaphore, learner=False):
    sent_audio = f"sm_{source_id}_{idx:03d}.mp3"
    screenshot = f"sm_{source_id}_{idx:03d}.jpg"
    explain_audio = f"sm_explain_{source_id}_{idx:03d}.mp3"

    sent_local = os.path.join(workdir, sent_audio)
    shot_local = os.path.join(workdir, screenshot)
    exp_local = os.path.join(workdir, explain_audio)

    # ffmpeg work is CPU/IO bound; run in default executor.
    loop = asyncio.get_event_loop()
    await asyncio.gather(
        loop.run_in_executor(None, clip_audio, video_path,
                             candidate["sentence_start_ms"], candidate["sentence_end_ms"], sent_local),
        loop.run_in_executor(None, grab_screenshot, video_path,
                             candidate["sentence_start_ms"], candidate["sentence_end_ms"], shot_local),
        gemini_tts(candidate["explanation"], exp_local, semaphore),
    )

    if learner:  # teaching material: one speaking speed (see _speed.py)
        await loop.run_in_executor(None, learner_clip, sent_local, "", sent_local, count_morae(candidate["sentence"]))
        candidate["extra_tags"] = list(dict.fromkeys([*(candidate.get("extra_tags") or []), LEARNER_TAG]))

    candidate["sentenceAudio_file"] = keep(sent_local)
    candidate["picture_file"] = keep(shot_local)
    candidate["explanationAudio_file"] = keep(exp_local)
    return candidate


async def main_async(args):
    load_skill_env()
    require_healthy_gemini_key()  # covers missing AND short-lived (would die mid-run)

    with open(args.candidates, encoding="utf-8") as f:
        data = json.load(f)

    # House-style gate: refuse before ANY ffmpeg/TTS spend — a bad explanation means
    # the draft needs rewriting, not media.
    refuse_if_bad_explanations(
        [(c["lemma"], c.get("explanation", "")) for c in data["candidates"]],
        "generate_media.py")
    refuse_if_missing_english(
        [(c["lemma"], c.get("explanation", ""), c.get("english", "")) for c in data["candidates"]], "generate_media.py")

    sem = asyncio.Semaphore(TTS_CONCURRENCY)
    workdir = str(media_dir(args.source_id))
    learner = args.learner_speed == "on" or (args.learner_speed == "auto" and is_learner_source(
        data.get("source_url", ""), [t for c in data["candidates"] for t in (c.get("extra_tags") or [])]))
    if learner:
        print("Learner source: sentence clips trimmed and brought up to speed", file=sys.stderr)
    tasks = [process_one(args.video, args.source_id, i, c, workdir, sem, learner)
             for i, c in enumerate(data["candidates"])]
    data["candidates"] = await asyncio.gather(*tasks)
    print(f"Staged media for {len(data['candidates'])} cards in {workdir}", file=sys.stderr)
    print(json.dumps(data, ensure_ascii=False, indent=2))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--video", required=True)
    ap.add_argument("--candidates", required=True)
    ap.add_argument("--source-id", required=True)
    ap.add_argument("--learner-speed", choices=["auto", "on", "off"], default="auto",
                    help="Even out sentence-clip speed for teaching material. auto = when config learner_sources "
                         "names the source; on = force it (a learner YouTube channel the config can't match by URL).")
    args = ap.parse_args()
    asyncio.run(main_async(args))


if __name__ == "__main__":
    main()
