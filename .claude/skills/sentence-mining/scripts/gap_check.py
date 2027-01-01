#!/usr/bin/env python3
"""Topic mode, step 2 — which words from a brainstormed pool does the collection lack?

    "I rent a flat in Japan, work from home and cook a lot.
     What words am I missing?"

The agent brainstorms a pool of candidate words for the learner's topics; this script
decides which of them are real gaps, against the local Tango snapshot (references/tango.md).
An exact-match check alone is badly wrong here: a large share of the words it calls missing
are not:

  - a spelling variant already there       折角 for せっかく, 奢る for おごる, タメ口 for ため口
  - a phrase built on a known word         都合が悪い (has 都合), 割り勘にする (has 割り勘)
  - a transparent compound of known parts  画面共有 (has 画面 + 共有)

So each missing word gets flags, and the agent decides:

  reading=<words>   a card with the same reading exists  → almost always cut (same word)
  base=<word>       it's <known word> + する/がある/に行く… → cut; a collocation, not a word
  parts=<a+b>       every content part is already known → cut if the meaning is transparent,
                    KEEP if the whole means more than the parts (散らかり放題, 預け荷物)

A reading clash between two different words is a false alarm (定時 vs 提示, 朝型 vs 朝方),
which is why the flags are advice and not an automatic cut.

Input: a TSV, one word per line: `word<TAB>english<TAB>theme` (theme optional).
Output JSON:
    {"have":    [{word, english, theme}],
     "missing": [{word, english, theme, flags: [..]}]}
"""
import argparse
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _config import load_config
from _tango import SnapshotMissing, select

TAG = re.compile(r"<[^>]+>|\[[^\]]*\]|\s")
# Endings that turn a known word into a collocation rather than a new word.
PHRASE_TAIL = re.compile(
    r"(する|にする|がある|がない|が悪い|がいい|を焼く|を取る|を入れる|を立てる|が入る|に行く"
    r"|に来る|をかける|を預ける|を動かす|てもらう|れない)$"
)
CONTENT_POS = ("名詞", "動詞", "形容詞")


def hira(s: str) -> str:
    return "".join(chr(ord(c) - 0x60) if "ァ" <= c <= "ヶ" else c for c in s)


def collection():
    """Every word, and every word by reading, across the whole Tango snapshot (every deck:
    a card that already exists in any deck is not a gap)."""
    words, by_reading = set(), {}
    for n in select():
        w = TAG.sub("", n.get("word_form") or "")
        r = hira(TAG.sub("", n.get("reading") or ""))
        if w:
            words.add(w)
            if r:
                by_reading.setdefault(r, set()).add(w)
    return words, by_reading


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--pool", required=True, help="TSV: word<TAB>english<TAB>theme")
    ap.add_argument("--output", required=True)
    args = ap.parse_args()

    from sudachipy import dictionary, tokenizer
    tok = dictionary.Dictionary().create()
    mode = tokenizer.Tokenizer.SplitMode.C

    load_config()
    try:
        words, by_reading = collection()
    except SnapshotMissing as e:
        sys.exit(str(e))

    have, missing, seen = [], [], set()
    for line in open(args.pool, encoding="utf-8"):
        cols = line.rstrip("\n").split("\t")
        if not cols[0] or cols[0] in seen:
            continue
        seen.add(cols[0])
        row = {"word": cols[0], "english": cols[1] if len(cols) > 1 else "",
               "theme": cols[2] if len(cols) > 2 else ""}
        w = row["word"]
        if w in words:
            have.append(row)
            continue
        flags = []
        morphs = tok.tokenize(w, mode)
        clash = by_reading.get(hira("".join(m.reading_form() for m in morphs)), set()) - {w}
        if clash:
            flags.append("reading=" + "/".join(sorted(clash)[:3]))
        base = PHRASE_TAIL.sub("", w)
        if base != w and base in words:
            flags.append("base=" + base)
        if len(morphs) > 1:
            heads = [m.dictionary_form() for m in morphs if m.part_of_speech()[0] in CONTENT_POS]
            if heads and all(h in words for h in heads):
                flags.append("parts=" + "+".join(heads))
        row["flags"] = flags
        missing.append(row)

    with open(args.output, "w", encoding="utf-8") as fh:
        json.dump({"have": have, "missing": missing}, fh, ensure_ascii=False, indent=1)
    flagged = sum(bool(r["flags"]) for r in missing)
    print(f"pool {len(seen)} · have {len(have)} · missing {len(missing)} "
          f"({flagged} flagged, {len(missing) - flagged} clean)", file=sys.stderr)
    for r in missing:
        if r["flags"]:
            print(f"  ? {r['word']} ({r['english']}) {' '.join(r['flags'])}", file=sys.stderr)


if __name__ == "__main__":
    main()
