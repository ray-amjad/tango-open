#!/usr/bin/env python3
"""Lines of Japanese -> Sudachi morphemes, for lines.mjs (sudachi.mjs runs it; ./sudachi-setup.sh installs it).

stdin: a JSON array of strings. stdout: a JSON array with, per string, its morphemes in order at split mode C (the
longest units): {s: surface, d: dictionary form, r: reading (katakana), p: [the six part-of-speech fields]}, and for a compound
a: [[dictionary form, reading], ...], its short units (飲み会 is 飲み + 会).
"""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "lib", "sudachi"))
from sudachipy import Dictionary, SplitMode  # noqa: E402

tokenizer = Dictionary(dict="core").tokenizer()


def morpheme(m):
    out = {"s": m.surface(), "d": m.dictionary_form(), "r": m.reading_form(), "p": list(m.part_of_speech())}
    parts = m.split(SplitMode.A)
    if len(parts) > 1:
        out["a"] = [[x.dictionary_form(), x.reading_form()] for x in parts]
    return out


json.dump(
    [
        [morpheme(m) for m in tokenizer.tokenize(line, SplitMode.C)]
        for line in json.load(sys.stdin)
    ],
    sys.stdout,
    ensure_ascii=False,
)
