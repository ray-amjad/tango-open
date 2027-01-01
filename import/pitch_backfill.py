"""Fill pitch accent for notes that have none, from sources beyond Kanjium.

Order (agreement with dictionary data on notes that have both):
  1. Wadoku (CC BY-SA, https://www.wadoku.de): dictionary, 99.3%; single-accent-phrase entries only
  2. UniDic aType (via fugashi + unidic): dictionary, 98.6%; single-token words whose reading matches
  3. OpenJTalk (pyopenjtalk): rule-based prediction, 95.7%; one accent phrase whose reading matches
Grammar patterns (〜…) and multi-phrase expressions are left alone.

  import/.venv/bin/python import/pitch_backfill.py --notes /tmp/nopitch.json --out import/out/pitch_backfill
  (notes: `wrangler d1 execute … --json` of SELECT id, word_form, reading FROM notes WHERE pitch_json IS NULL)

Writes pitch_dict.jsonl (Wadoku rows for keys Kanjium lacks, so new notes get them too) and
notes.sql (guarded UPDATEs: only notes still without pitch are touched).
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from collections import Counter, defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from common import kata_to_hira, split_morae, write_jsonl  # noqa: E402
from pitch import load_kanjium  # noqa: E402

CACHE = Path(__file__).parent / ".cache" / "pitch"
NS = "{http://www.wadoku.de/xml/entry}"


def wadoku_xml() -> Path:
    found = sorted(CACHE.glob("wadoku-xml-*/wadoku.xml"))
    if found:
        return found[-1]
    CACHE.mkdir(parents=True, exist_ok=True)
    index = subprocess.run(["curl", "-sSfL", "https://www.wadoku.de/downloads/xml-export/"], capture_output=True, text=True, check=True).stdout
    name = sorted(set(re.findall(r"wadoku-xml-\d+\.tar\.xz", index)))[-1]
    subprocess.run(["curl", "-sSfL", "-o", str(CACHE / "wadoku.tar.xz"), f"https://www.wadoku.de/downloads/xml-export/{name}"], check=True)
    subprocess.run(["tar", "xJf", "wadoku.tar.xz"], cwd=CACHE, check=True)
    return sorted(CACHE.glob("wadoku-xml-*/wadoku.xml"))[-1]


def load_wadoku() -> dict[tuple[str, str], list[int]]:
    out: dict[tuple[str, str], set[int]] = defaultdict(set)
    for line in open(wadoku_xml(), encoding="utf-8"):
        if not line.startswith("<entry"):
            continue
        e = ET.fromstring(line)
        for rd in e.iter(NS + "reading"):
            hira, hatsuon = rd.findtext(NS + "hira"), rd.findtext(NS + "hatsuon") or ""
            accents = [int(a.text) for a in rd.findall(NS + "accent") if a.text and a.text.strip().isdigit()]
            # A full-width space separates accent phrases (首を突っ込む); one number can't describe those.
            if not hira or not accents or "　" in hatsuon:
                continue
            for o in e.iter(NS + "orth"):
                if o.text:
                    out[(o.text.strip(), kata_to_hira(hira.strip()))].update(accents)
    return {k: sorted(v) for k, v in out.items()}


def norm_word(s: str) -> str:
    return re.sub(r"\s*[（(]\d+[)）]\s*$", "", re.sub(r"<[^>]*>", "", s)).strip()


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--notes", required=True)
    ap.add_argument("--out", default=str(Path(__file__).parent / "out" / "pitch_backfill"))
    args = ap.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    import fugashi
    import pyopenjtalk
    import unidic

    tagger = fugashi.Tagger("-d " + unidic.DICDIR)

    def unidic_acc(word: str, reading: str):
        toks = tagger(word)
        if len(toks) != 1:
            return None
        f = toks[0].feature
        kana = getattr(f, "kana", None)
        if not kana or kata_to_hira(kana) != reading or not f.aType or f.aType == "*":
            return None
        return sorted({int(x) for x in str(f.aType).split(",") if x.strip().isdigit()}) or None

    def openjtalk_acc(word: str, reading: str):
        try:
            njd = pyopenjtalk.run_frontend(word)
        except Exception:
            return None
        if not njd or any(n["chain_flag"] != 1 for n in njd[1:]):  # more than one accent phrase
            return None
        if kata_to_hira("".join(n["pron"] for n in njd)).replace("’", "") != reading:
            return None
        return [njd[0]["acc"]]

    wadoku = load_wadoku()
    known = set(load_kanjium())
    dict_rows = [{"word": w, "reading": r, "accents_json": json.dumps(a), "source": "wadoku"} for (w, r), a in wadoku.items() if (w, r) not in known]
    write_jsonl(out / "pitch_dict.jsonl", dict_rows)

    notes = json.load(open(args.notes))[0]["results"]
    stats: Counter = Counter()
    now = int(time.time() * 1000)
    sql = []
    for n in notes:
        word = norm_word(n["word_form"])
        reading = kata_to_hira(norm_word(n["reading"] or ""))
        if not reading and re.fullmatch(r"[぀-ヿー]+", word):
            reading = kata_to_hira(word)
        # Grammar patterns (〜ことにする), alternatives (A / B) and readings with kanji left in are skipped.
        if not reading or re.search(r"[〜～/ ]", word) or re.search(r"[一-鿿]", reading):
            stats["skipped"] += 1
            continue
        morae = split_morae(reading)
        for source, fn in (("wadoku", lambda: wadoku.get((word, reading))), ("unidic", lambda: unidic_acc(word, reading)), ("openjtalk", lambda: openjtalk_acc(word, reading))):
            accents = [a for a in (fn() or []) if 0 <= a <= len(morae)]
            if accents:
                pitch = json.dumps({"reading": reading, "morae": morae, "accents": accents, "source": source}, ensure_ascii=False)
                q = pitch.replace("'", "''")
                sql.append(
                    f"UPDATE notes SET pitch_json = '{q}', version = version + 1, updated_at = {now} "
                    f"WHERE id = '{n['id']}' AND pitch_json IS NULL AND deleted_at IS NULL;"
                )
                stats[source] += 1
                break
        else:
            stats["none"] += 1
    (out / "notes.sql").write_text("\n".join(sql) + "\n")
    print(f"pitch_dict: {len(dict_rows)} new wadoku rows; notes: {dict(stats)} of {len(notes)}")


if __name__ == "__main__":
    main()
