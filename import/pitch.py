"""Build the pitch dictionary and resolve structured pitch accent for every note.

Outputs (in --out):
  pitch_dict.jsonl  rows for the `pitch_dict` table (Kanjium)
  note_pitch.json   {anki_note_id: {"pitch_json": {...} | null, "pitch_html": str}}

Resolution order per note (plan §4):
  1. the note's existing `pitch_accent` field (Yomitan graph SVG / "pitch" diagram SVG / overline spans)
  2. kanjium exact (normalised word, reading)
  3. kana-only words: kanjium keyed by the kana itself
  4. null — never a word-only match (it assigns the wrong reading's accent)
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from common import is_kana, iter_notes, kata_to_hira, open_copy, split_morae, strip_html, write_jsonl  # noqa: E402

DATA = Path(__file__).parent / "data"

# ---------------------------------------------------------------- dictionaries


def load_kanjium() -> dict[tuple[str, str], list[int]]:
    out: dict[tuple[str, str], list[int]] = defaultdict(list)
    for line in open(DATA / "kanjium_data.tsv", encoding="utf-8"):
        parts = line.rstrip("\n").split("\t")
        if len(parts) < 3:
            continue
        word, reading, accents = parts[0], kata_to_hira(parts[1]), parts[2]
        for pos in accents.split(","):
            m = re.search(r"(\d{1,2})$", pos)
            if m and int(m.group(1)) not in out[(word, reading)]:
                out[(word, reading)].append(int(m.group(1)))
    return out


# ---------------------------------------------------------------- existing-field parsers

SVG_RE = re.compile(r"<svg\b.*?</svg>", re.S | re.I)
CIRCLE_RE = re.compile(r"<circle\b([^>]*)>", re.I)
TEXT_RE = re.compile(r"<text\b([^>]*)>(.*?)</text>", re.S | re.I)
ATTR = lambda name: re.compile(rf'\s{name}\s*=\s*"([^"]*)"', re.I)  # noqa: E731
A_CX, A_CY, A_R, A_X = ATTR("cx"), ATTR("cy"), ATTR("r"), ATTR("x")
TRANSLATE_RE = re.compile(r'translate\(\s*([\d.]+)\s*,\s*([\d.]+)\s*\)')


def _attr(rx, s):
    m = rx.search(s)
    return float(m.group(1)) if m else None


def _accent_from_levels(levels: list[bool], n: int) -> int:
    """levels: high/low per mora, plus one trailing entry for the particle."""
    for i in range(min(n, len(levels) - 1)):
        if levels[i] and not levels[i + 1]:
            return i + 1
    return 0


def parse_diagram_svg(svg: str):
    """'pitch' diagram: <text> per mora, circles at two heights, last circle = particle."""
    points: dict[float, float] = {}
    for attrs in CIRCLE_RE.findall(svg):
        cx, cy = _attr(A_CX, attrs), _attr(A_CY, attrs)
        if cx is not None and cy is not None:
            points.setdefault(cx, cy)
    texts = sorted(((_attr(A_X, a) or 0.0, strip_html(t)) for a, t in TEXT_RE.findall(svg)), key=lambda x: x[0])
    if len(points) < 2:
        return None
    xs = sorted(points)
    hi = min(points.values())
    levels = [points[x] == hi for x in xs]
    n = len(xs) - 1
    return {"accent": _accent_from_levels(levels, n), "n": n, "kana": "".join(t for _, t in texts)}


def parse_graph_svg(svg: str):
    """Yomitan graph: r=15 circles per mora at cy 25 (high) / 75 (low); particle = translated triangle."""
    points: dict[float, float] = {}
    for attrs in CIRCLE_RE.findall(svg):
        if _attr(A_R, attrs) == 15:
            points.setdefault(_attr(A_CX, attrs), _attr(A_CY, attrs))
    tri = TRANSLATE_RE.search(svg)
    if not points or not tri:
        return None
    xs = sorted(points)
    levels = [points[x] <= 25 for x in xs] + [float(tri.group(2)) <= 25]
    n = len(xs)
    return {"accent": _accent_from_levels(levels, n), "n": n, "kana": ""}


MORA_GROUP_RE = re.compile(r'<span style="display:inline-block;position:relative;[^"]*">(.*?)</span></span>', re.S)


def parse_span_overline(h: str):
    groups = MORA_GROUP_RE.findall(h)
    if not groups:
        return None
    kana, accent = [], 0
    for i, g in enumerate(groups):
        kana.append(strip_html(g))
        if "border-right-style" in g and not accent:
            accent = i + 1
    return {"accent": accent, "n": len(groups), "kana": "".join(kana)}


def parse_existing(field: str) -> list[dict]:
    found = []
    for svg in SVG_RE.findall(field):
        p = parse_diagram_svg(svg) if "<text" in svg.lower() else parse_graph_svg(svg)
        if p:
            found.append(p)
    if not found and "border-top-style" in field:
        p = parse_span_overline(field)
        if p:
            found.append(p)
    return found


# ---------------------------------------------------------------- normalisation

SUFFIX_RE = re.compile(r"\s*[(（]\s*\d+\s*[)）]\s*$")


def norm_word(s: str) -> str:
    return SUFFIX_RE.sub("", strip_html(s)).strip()


def norm_reading(s: str) -> str:
    r = strip_html(s)
    r = re.split(r"[、,/／・;；\s]+", r)[0] if r else r
    return r.strip()


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--collection", required=True)
    ap.add_argument("--out", default=str(Path(__file__).parent / "out"))
    args = ap.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    kanjium = load_kanjium()
    rows = [{"word": w, "reading": r, "accents_json": json.dumps(a), "source": "kanjium"} for (w, r), a in kanjium.items()]
    write_jsonl(out / "pitch_dict.jsonl", rows)

    col = open_copy(args.collection)
    result: dict[int, dict] = {}
    stats: Counter = Counter()
    for nid, _mod, f, _tags in iter_notes(col):
        word, reading = norm_word(f["word_form"]), norm_reading(f["reading"])
        if not reading and is_kana(word):
            reading = word
        hira = kata_to_hira(reading)
        field = f["pitch_accent"]
        pitch, pitch_html = None, ""

        if field.strip():
            parsed = parse_existing(field)
            # Keep only diagrams that describe the note's own reading; Yomitan sometimes exported
            # another reading's diagram (e.g. 畑 drawn as はた for はたけ) — those fall through to the dicts.
            want = split_morae(hira) if hira else []
            usable = [p for p in parsed if (kata_to_hira(p["kana"]) == hira if p["kana"] else p["n"] == len(want)) and want]
            if parsed and not usable:
                stats["anki_other_reading"] += 1
            if usable:
                accents = []
                for p in usable:
                    if p["accent"] not in accents and 0 <= p["accent"] <= p["n"]:
                        accents.append(p["accent"])
                pitch = {"reading": reading, "morae": split_morae(reading), "accents": accents, "source": "anki"}
            else:
                pitch_html = field
                if not parsed:
                    stats["anki_unparsed"] += 1

        if pitch is None and reading and not re.search(r"[一-鿿]", reading):
            morae = split_morae(reading)
            hit = None
            if (word, hira) in kanjium:
                hit = ("kanjium", kanjium[(word, hira)])
            elif is_kana(word) and ((word, "") in kanjium or (kata_to_hira(word), "") in kanjium):
                hit = ("kanjium", kanjium.get((word, "")) or kanjium[(kata_to_hira(word), "")])
            if hit:
                accents = [a for a in hit[1] if 0 <= a <= len(morae)]
                if accents:
                    pitch = {"reading": reading, "morae": morae, "accents": accents, "source": hit[0]}

        stats[pitch["source"] if pitch else ("unparsed_html" if pitch_html else "none")] += 1
        result[nid] = {"pitch_json": pitch, "pitch_html": pitch_html}
    col.close()

    (out / "note_pitch.json").write_text(json.dumps(result, ensure_ascii=False))
    total = len(result)
    print(f"pitch_dict rows: {len(rows)}")
    print(f"notes: {total}")
    for k, v in stats.most_common():
        print(f"  {k}: {v} ({100 * v / total:.1f}%)")


if __name__ == "__main__":
    main()
