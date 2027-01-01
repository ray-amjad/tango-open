"""Make a local audio file's extension match its bytes before it goes to Tango.

Why: mobile players (and Tango's own checks) trust the extension, so a payload that doesn't match it is
silently unplayable on a phone even though a desktop player decodes by content and never notices. It happens in
practice: MP3 bytes in a RIFF/WAVE container named .wav, or an M4A/AAC download saved as .mp3."""
from __future__ import annotations

import re
import shutil
import subprocess
import sys
from pathlib import Path


def sniff_audio_container(path: Path) -> str | None:
    """The file's ACTUAL audio container from its bytes: 'wav-pcm', 'mp3', 'm4a', 'ogg', 'flac', 'webm', or None."""
    try:
        with open(path, "rb") as f:
            head = f.read(64)
    except OSError:
        return None
    if head[:4] == b"RIFF" and head[8:12] == b"WAVE":
        idx = head.find(b"fmt ")
        if idx != -1 and len(head) >= idx + 10:
            fmt_tag = int.from_bytes(head[idx + 8:idx + 10], "little")
            return "wav-pcm" if fmt_tag in (1, 3) else "mp3"  # else e.g. 0x55 = MP3-in-RIFF
        return "wav-pcm"
    if head[4:8] == b"ftyp":
        return "m4a"
    if head[:3] == b"ID3":
        return "mp3"
    for i in range(min(8, len(head) - 1)):
        if head[i] == 0xFF and (head[i + 1] & 0xE0) == 0xE0:  # MPEG frame sync
            return "mp3"
    if head[:4] == b"OggS":
        return "ogg"
    if head[:4] == b"fLaC":
        return "flac"
    if head[:4] == b"\x1a\x45\xdf\xa3":
        return "webm"
    return None


# Containers that only need a rename (the bytes are already valid for the corrected extension).
_RENAME_ONLY = {"wav-pcm": "wav", "mp3": "mp3"}


def fix_audio_container(path: Path) -> Path:
    """Return a path whose extension matches the bytes. .wav/.mp3 only; anything else is returned unchanged.
    A mismatched wav<->mp3 is copied under the right extension; m4a/ogg/flac/webm bytes are transcoded to mp3."""
    path = Path(path)
    suffix = path.suffix.lower().lstrip(".")
    if suffix not in ("wav", "mp3"):
        return path
    actual = sniff_audio_container(path)
    if not actual or _RENAME_ONLY.get(actual) == suffix:
        return path
    if actual in _RENAME_ONLY:
        fixed = path.with_suffix(f".{_RENAME_ONLY[actual]}")
        shutil.copyfile(path, fixed)
        print(f"  ! media mismatch: {path.name} is actually {actual}; sending {fixed.name}", file=sys.stderr)
        return fixed
    fixed = path.with_name(path.stem + ".fixed.mp3")
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(path), "-codec:a", "libmp3lame", "-q:a", "4", str(fixed)], check=True)
    print(f"  ! media mismatch: {path.name} is actually {actual}; transcoded to {fixed.name}", file=sys.stderr)
    return fixed


def media_dir(run: str) -> Path:
    """Where a run's staged media lives until its batch is applied: <work_dir>/media/<run>/.
    Persistent on purpose (not a tempdir): the batch file is built from these paths, and a
    failed apply should be re-runnable without paying for the TTS again."""
    from _config import work_dir
    d = work_dir() / "media" / (re.sub(r"[^A-Za-z0-9._-]+", "-", run) or "run")
    d.mkdir(parents=True, exist_ok=True)
    return d


def keep(path: Path | str) -> str:
    """A staged file, extension-checked, as the absolute path a draft's *_file field holds."""
    return str(fix_audio_container(Path(path)).resolve())
