#!/usr/bin/env python3
"""SOURCE stage for one podcast episode: download the audio, transcribe it (AssemblyAI, through
scripts/transcribe.py), split it into sentences, then run analyze.py's i+1 known-word diff.
Writes <show dir>/<slug>-<ep>.candidates.json.

Diarization is off unless the show's config says `"diarize": true`: speaker labels are billed
on top of the transcription and say nothing on a single-host show.

Usage:
    python3 source_episode.py --episode 12 [--show my-show]
"""
import argparse
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPTS = HERE.parent / "scripts"
sys.path.insert(0, str(HERE))
from episodes import add_show_arg, get_show, load_state, open_url  # noqa: E402

SENT_END = set("。！？")
OPEN_QUOTE = set("「『（(")
CLOSE_QUOTE = set("」』）)")

# Spoken numbers. SudachiPy hands back 十二 / 何百 / 1万 as lemmas because that is what they
# are, but a number is not vocabulary and talk shows say a lot of them.
NUMERIC_LEMMA = re.compile(r"^[0-9０-９一二三四五六七八九十百千万億兆何]+$")


def run(*cmd, **kw):
    return subprocess.run([sys.executable, *map(str, cmd)], text=True, **kw)


def transcribe(audio_path, diarize):
    proc = run(SCRIPTS / "transcribe.py", audio_path, *([] if diarize else ["--no-diarization"]), capture_output=True)
    if proc.returncode != 0:
        sys.exit(f"transcribe.py failed: {proc.stderr.strip()[-2000:]}")
    data = json.loads(proc.stdout)
    if not diarize:
        for w in data.get("words", []):
            w["speaker"] = None
    return data


def split_words(words):
    """Cut after 。！？ outside quotes, and where the speaker changes."""
    chunks, cur, quote_depth = [], [], 0
    for w in words:
        if cur and w.get("speaker") != cur[-1].get("speaker"):
            chunks.append(cur)
            cur, quote_depth = [], 0
        for ch in w["text"]:
            if ch in OPEN_QUOTE:
                quote_depth += 1
            elif ch in CLOSE_QUOTE:
                quote_depth = max(0, quote_depth - 1)
        cur.append(w)
        if any(ch in SENT_END for ch in w["text"]) and quote_depth == 0:
            chunks.append(cur)
            cur = []
    if cur:
        chunks.append(cur)
    return chunks


def build_sentences(data):
    """Fill `sentences`. A chunk under 4 characters (はい。) joins the one before it, unless
    someone else said it."""
    text_of = lambda chunk: "".join(w["text"] for w in chunk).strip()  # noqa: E731
    merged = []
    for chunk in split_words(data["words"]):
        visible = re.sub(r"[\s。、！？「」『』（）\(\)]", "", text_of(chunk))
        if not visible:
            continue
        if len(visible) < 4 and merged and merged[-1][-1].get("speaker") == chunk[0].get("speaker"):
            merged[-1].extend(chunk)
        else:
            merged.append(list(chunk))
    data["sentences"] = [{"text": text_of(c), "start_ms": c[0]["start_ms"], "end_ms": c[-1]["end_ms"],
                          "speaker": c[0].get("speaker"), "words": c} for c in merged]
    return data


def prefilter(cand_path, show):
    """Drop the always-junk candidates before an agent reads the file: bare numbers, plus the
    show's own skip_lemmas and skip_substrings (the host's name, the sponsor, a recurring
    segment's title). They recur in every episode, so asking for the same judgement each time
    is unreliable and wasteful. Returns (kept, dropped)."""
    data = json.loads(cand_path.read_text(encoding="utf-8"))
    kept, dropped = [], []
    for c in data.get("candidates", []):
        lemma = c.get("lemma", "")
        if lemma in show.skip_lemmas or any(x in lemma for x in show.skip_substrings):
            dropped.append(f"{lemma} (skip list)")
        elif NUMERIC_LEMMA.match(lemma):
            dropped.append(f"{lemma} (bare number)")
        else:
            kept.append(c)
    data["candidates"] = kept
    data.setdefault("stats", {})["prefiltered"] = dropped
    cand_path.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    return len(kept), dropped


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    add_show_arg(ap)
    ap.add_argument("--episode", required=True, help="episode number in state.json")
    ap.add_argument("--refresh-known", action="store_true")
    args = ap.parse_args()

    show, ep = get_show(args.show), args.episode
    entry = load_state(show)["episodes"].get(ep)
    if not entry:
        sys.exit(f"episode {ep} not in {show.state_path}")
    source_id = show.source_id(ep)
    audio = show.dir / f"ep{ep}.mp3"
    transcript = show.dir / f"ep{ep}.transcript.json"
    manifest = show.dir / f"ep{ep}.manifest.json"

    def say(msg):
        print(f"[{source_id}] {msg}", file=sys.stderr)

    if not audio.exists():
        say("downloading audio…")
        part = audio.with_suffix(".part")
        with open_url(entry["url"]) as r, open(part, "wb") as f:
            shutil.copyfileobj(r, f)
        part.replace(audio)
    if transcript.exists():  # a re-run must not pay for the transcription again
        data = json.loads(transcript.read_text(encoding="utf-8"))
        say("reusing the saved transcript")
    else:
        say("transcribing via AssemblyAI…")
        data = build_sentences(transcribe(audio, show.diarize))
        transcript.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    say(f"{len(data['sentences'])} sentences")

    manifest.write_text(json.dumps([{"transcript": str(transcript), "source_id": source_id,
                                     "source_url": entry["url"]}]), encoding="utf-8")
    proc = run(SCRIPTS / "analyze.py", "--manifest", manifest, "--output-dir", show.dir,
               *(["--refresh-known"] if args.refresh_known else []), stdout=subprocess.DEVNULL)
    manifest.unlink()
    if proc.returncode != 0:
        sys.exit(f"analyze.py failed for episode {ep}")

    cand_path = show.dir / f"{source_id}.candidates.json"
    kept, dropped = prefilter(cand_path, show)
    if dropped:
        say(f"prefilter dropped {len(dropped)}: {', '.join(dropped)}")
    say(f"{kept} candidates")
    print(cand_path)


if __name__ == "__main__":
    main()
