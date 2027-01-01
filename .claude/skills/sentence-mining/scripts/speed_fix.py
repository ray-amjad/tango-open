#!/usr/bin/env python3
"""Bring the sentence clips of EXISTING learner-content cards to one speaking speed.

New cards get this at creation (generate_media.py --learner-speed). This is the back-fill:
it re-cuts nothing, it reprocesses the clip each card was made from, which is still staged
on disk for any run whose media dir has not been cleared. Tango has no media download, so
a card with no local clip is reported and skipped.

  speed_fix.py --drafts '<work_dir>/*.draft.json' [--drafts ...] [--dry-run]

Each draft candidate is matched to its card by source_url + word. A card is only touched
when config learner_sources names it, it is not already tagged speed::learner, and the clip
really changes (sped up, or at least 0.25 s of silence trimmed). The card is updated in
place: same note, same scheduling, new sentence_audio_key plus the speed::learner tag.
Writes batch files (150 cards each); apply them with tango.py apply (references/tango.md).
"""
import argparse
import glob
import json
import os
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _config import load_config
from _media import media_dir
from _speed import LEARNER_TAG, count_morae, is_learner_source, learner_clip
from _tango import Batch, select

PER_BATCH = 150


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--drafts", action="append", required=True, help="glob of *.draft.json files (repeatable)")
    ap.add_argument("--name", default="speed-fix")
    ap.add_argument("--out-dir", default=None)
    ap.add_argument("--dry-run", action="store_true", help="measure and report; write no batch")
    args = ap.parse_args()
    cfg = load_config()

    by_key = {}
    for n in select():
        by_key.setdefault((n.get("source_url") or "", n.get("word_form") or ""), []).append(n)

    jobs, stats = [], {"candidates": 0, "no_card": 0, "ambiguous": 0, "not_learner": 0, "already": 0, "no_clip": 0}
    seen = set()
    for pat in args.drafts:
        for f in sorted(glob.glob(os.path.expanduser(pat))):
            d = json.load(open(f, encoding="utf-8"))
            for c in d["candidates"]:
                stats["candidates"] += 1
                hits = by_key.get((d.get("source_url") or "", c["lemma"]), [])
                if not hits:
                    stats["no_card"] += 1; continue
                if len(hits) > 1:
                    stats["ambiguous"] += 1; continue
                n = hits[0]
                if n["id"] in seen:
                    continue
                if not is_learner_source(n.get("source_url") or "", n.get("tags"), cfg):
                    stats["not_learner"] += 1; continue
                if LEARNER_TAG in n.get("tags", []):
                    stats["already"] += 1; continue
                clip = c.get("sentenceAudio_file") or ""
                if not clip or not os.path.exists(clip):
                    stats["no_clip"] += 1; continue
                seen.add(n["id"])
                jobs.append((n, clip, count_morae(c["sentence"])))  # tokenized here: Sudachi is not thread-safe

    out_dir = media_dir(args.name)

    def work(job):
        n, clip, morae = job
        out = str(out_dir / f"{n['id']}.mp3")
        try:
            return n, out, learner_clip(clip, "", out, morae)
        except Exception as e:  # one bad clip must not sink the run
            return n, out, {"error": str(e)[:120], "changed": False}

    with ThreadPoolExecutor(6) as ex:
        done = list(ex.map(work, jobs))

    changed = [(n, out, r) for n, out, r in done if r.get("changed")]
    tempos = sorted(r["tempo"] for _, _, r in changed)
    stats.update(measured=len(done), errors=sum(1 for _, _, r in done if "error" in r), to_update=len(changed),
                 unchanged=len(done) - len(changed),
                 sped_up=sum(1 for t in tempos if t > 1.01), at_cap=sum(1 for t in tempos if t >= 1.499),
                 median_tempo=tempos[len(tempos) // 2] if tempos else None,
                 seconds_saved=round(sum(r["before_s"] - r["after_s"] for _, _, r in changed), 1))
    batches = []
    if not args.dry_run:
        for i in range(0, len(changed), PER_BATCH):
            b = Batch(f"{args.name}-{i // PER_BATCH + 1:02d}")
            for n, out, r in changed[i:i + PER_BATCH]:
                b.update(n, f"speed {n.get('word_form', '')} x{r['tempo']}", sentence_audio_key=Path(out))
                b.set_tags(n, add=[LEARNER_TAG])
            p = b.save(args.out_dir)
            if p:
                batches.append(str(p))
    print(json.dumps({**stats, "batches": batches}, ensure_ascii=False))


if __name__ == "__main__":
    main()
