"""Audio speed: one explanation-audio speed, and one floor for learner-content sentence clips.

Explanation audio: set after the TTS rather than asked of it.

Gemini's reading speed drifts by about 25%, even on the same text three times running
(measured: 5.6 to 7.0 morae/s), and telling it to read briskly made it slower
(median 5.4). So every clip is measured and corrected with a pitch-preserving atempo:
measured rate / target rate. In the same test that landed every clip within 0.02 of target.

Rate = spoken morae / total clip seconds, pauses included. Morae come from SudachiPy
readings, because character counts hide how much is said: kanji compress, kana do not.
It needs no re-transcription, so it costs nothing per clip.
"""
import re
import subprocess

TARGET_MORAE_PER_SEC = 6.3   # a clear, natural reading speed
_MIN_TEMPO, _MAX_TEMPO = 0.75, 1.35   # past this, the text and audio have probably diverged
_SMALL = set("ゃゅょぁぃぅぇぉゎャュョァィゥェォヮ")


def count_morae(text: str) -> int:
    from analyze import _sudachi
    tok, mode = _sudachi()
    n = 0
    for m in tok.tokenize(re.sub(r"<[^>]+>", "", text), mode):
        if m.part_of_speech()[0] == "補助記号":
            continue
        n += sum(c not in _SMALL and c != "・" for c in m.reading_form())
    return n


def clip_seconds(path: str) -> float:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
        capture_output=True, text=True, check=True)
    return float(out.stdout.strip())


def tempo_args(text: str, wav_path) -> list:
    """ffmpeg args that bring this clip to the target rate. [] if it cannot be measured."""
    morae, secs = count_morae(text), clip_seconds(wav_path)
    if not morae or not secs:
        return []
    tempo = max(_MIN_TEMPO, min(_MAX_TEMPO, TARGET_MORAE_PER_SEC / (morae / secs)))
    return ["-filter:a", f"atempo={tempo:.4f}"]


# --- Learner-content sentence clips -------------------------------------------------------
# Teaching material is spoken at very different speeds: beginner videos crawl (under 3 written
# characters a second), advanced ones run near native pace (over 5). One consistent speed,
# about 4.5 characters a second, is 5.2 morae a second.
#
# So a learner clip has the silence at both ends trimmed, then is sped UP to the target,
# pitch kept. It is never slowed: slowed speech smears, and native pace is the goal anyway.
# Only named learner sources get this (config learner_sources); anime, drama and podcast
# clips are left exactly as recorded.
LEARNER_TARGET_MORAE_PER_SEC = 5.2
LEARNER_MAX_TEMPO = 1.5      # past this a voice stops sounding like a person
LEARNER_TAG = "speed::learner"   # stamped on a card whose sentence clip went through this
_TRIM = ("silenceremove=start_periods=1:start_threshold=-40dB:start_silence=0.1,areverse,"
         "silenceremove=start_periods=1:start_threshold=-40dB:start_silence=0.15,areverse")


def is_learner_source(source_url: str = "", tags=(), cfg: dict | None = None) -> bool:
    """True when config learner_sources names this card's source (URL substring) or one of its tags."""
    if cfg is None:
        from _config import load_config
        cfg = load_config(required=False) or {}
    ls = cfg.get("learner_sources") or {}
    url = source_url or ""
    return any(s and s in url for s in ls.get("url_contains") or []) or bool(set(tags or ()) & set(ls.get("tags") or []))


def learner_clip(src, text: str, out, morae: int | None = None) -> dict:
    """Write `out` (mp3): `src` with edge silence trimmed and, if slower than the learner
    target, sped up to it. Returns {tempo, before_s, after_s, changed}. `src` may equal `out`.
    Pass `morae` when calling from threads: the SudachiPy tokenizer is not thread-safe."""
    src, out = str(src), str(out)
    before = clip_seconds(src)
    trimmed = out + ".trim.wav"
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", src, "-af", _TRIM, trimmed], check=True)
    try:
        secs = clip_seconds(trimmed)
    except (ValueError, subprocess.CalledProcessError):
        secs = 0.0
    if morae is None:
        morae = count_morae(text)
    if secs < 0.4 or not morae:      # trimming ate the clip, or nothing to measure: keep the original
        import os
        os.remove(trimmed)
        return {"tempo": 1.0, "before_s": before, "after_s": before, "changed": False}
    tempo = max(1.0, min(LEARNER_MAX_TEMPO, LEARNER_TARGET_MORAE_PER_SEC / (morae / secs)))
    tmp = out + ".speed.mp3"
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", trimmed, *(["-filter:a", f"atempo={tempo:.4f}"] if tempo > 1.01 else []),
                    "-codec:a", "libmp3lame", "-q:a", "4", tmp], check=True)
    import os
    os.remove(trimmed)
    os.replace(tmp, out)
    after = clip_seconds(out)
    return {"tempo": round(tempo, 3), "before_s": round(before, 2), "after_s": round(after, 2),
            "changed": tempo > 1.01 or before - after > 0.25}
