"""Export one note type's notes/cards/revlog/configs from a copy of the Anki collection
into JSONL files matching src/db/schema.ts (snake_case column names).

Requires media.py and pitch.py to have run first (reads media_map.json and note_pitch.json).

Outputs (in --out): settings, deck_configs, decks, notes, cards, reviews (.jsonl),
parity.jsonl + parity_meta.json, export_report.json
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import time
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from common import (  # noqa: E402
    IMG_SRC_RE, DEFAULT_FSRS, ROLLOVER_HOUR, SOUND_RE, TIMEZONE, MediaResolver, iter_notes, media_dir_for,
    notetype_id,
    open_copy, rewrite_html_refs, sanitize, strip_html, write_jsonl,
)

TYPE_MAP = {0: "new", 1: "learning", 2: "review", 3: "relearning"}
QUEUE_MAP = {-3: "buried", -2: "buried", -1: "suspended", 0: "new", 1: "learning", 2: "review", 3: "learning", 4: "learning"}
KIND_MAP = {0: "learn", 1: "review", 2: "relearn", 3: "review", 4: "manual", 5: "manual"}
HTML_FIELDS = ["word_form", "reading", "sentence", "explanation", "definition", "frequency_yomitan",
               "frequency_addon", "source_url", "previous_versions", "ai_instructions"]
IMG_TAG_RE = re.compile(r"<img\b[^>]*>", re.I)
FUZZ_RANGES = [(2.5, 7.0, 0.15), (7.0, 20.0, 0.1), (20.0, float("inf"), 0.05)]


def fuzz_bounds(x: float) -> tuple[int, int]:
    """Anki's fuzz range for an unfuzzed interval (rslib scheduler/states/fuzz.rs)."""
    if x < 2.5:
        return round(x), round(x)
    d = sum(f * max(0.0, min(x, e) - s) for s, e, f in FUZZ_RANGES)
    return max(2, round(x - d)), round(x + d)


def fsrs_interval(stability: float, retention: float, decay: float) -> float:
    """Unfuzzed FSRS-6 interval in days (decay = w20)."""
    factor = 0.9 ** (-1 / decay) - 1
    return stability / factor * (retention ** (-1 / decay) - 1)


class Exporter:
    def __init__(self, collection: str, out: Path):
        self.out = out
        self.col = open_copy(collection)
        self.ntid = notetype_id(self.col)
        self.media_map: dict[str, str] = json.loads((out / "media_map.json").read_text())
        self.note_pitch: dict[str, dict] = json.loads((out / "note_pitch.json").read_text())
        self.resolver = MediaResolver(media_dir_for(collection))
        self.report: Counter = Counter()
        self.unresolved: Counter = Counter()
        self.exported_at_ms = int(time.time() * 1000)

    # ------------------------------------------------------------ helpers

    def key_for(self, raw: str) -> str | None:
        name = self.resolver.resolve(raw)
        return self.media_map.get(name) if name else None

    def single_ref(self, value: str, rx, field: str) -> tuple[str | None, str]:
        """First media ref in a dedicated media field → key; returns (key, leftover_text)."""
        refs = [next((g for g in m if g), "") if isinstance(m, tuple) else m for m in rx.findall(value)]
        key = None
        for raw in refs:
            key = self.key_for(raw)
            if key:
                break
            self.unresolved[(field, raw)] += 1
        if len(refs) > 1:
            self.report[f"{field}_extra_refs"] += 1
        leftover = strip_html(IMG_TAG_RE.sub("", SOUND_RE.sub("", value)))
        return key, leftover

    def html(self, value: str, field: str) -> str:
        value, unresolved = rewrite_html_refs(value, self.key_for)
        for raw in unresolved:
            self.unresolved[(field, raw)] += 1
        return sanitize(value)

    # ------------------------------------------------------------ tables

    def deck_rows(self):
        col = self.col
        dids = col.db.list(
            "select distinct c.did from cards c join notes n on n.id = c.nid where c.ord = 0 and n.mid = ? order by c.did", self.ntid
        )
        decks, configs = [], {}
        main_first = sorted(dids, key=lambda d: -col.db.scalar("select count(*) from cards where did = ?", d))
        for pos, did in enumerate(main_first):
            deck = col.decks.get(did)
            conf = col.decks.config_dict_for_deck_id(did)
            for k in ("reviewLimit", "newLimit", "reviewLimitToday", "newLimitToday"):
                if deck.get(k) not in (None, {}, {"limit": 0, "today": 0}):
                    self.report[f"deck_override:{deck['name']}:{k}={deck.get(k)}"] += 1
            decks.append({"id": f"d_{did}", "name": deck["name"], "config_id": f"dc_{conf['id']}", "anki_deck_id": did, "position": pos})
            params = conf.get("fsrsParams6") or []
            if len(params) != 21:
                params = DEFAULT_FSRS
                self.report[f"default_fsrs_params:{conf['name']}"] += 1
            configs[conf["id"]] = {
                "id": f"dc_{conf['id']}", "name": conf["name"], "new_per_day": conf["new"]["perDay"],
                "reviews_per_day": conf["rev"]["perDay"], "learn_steps_json": json.dumps(conf["new"]["delays"]),
                "relearn_steps_json": json.dumps(conf["lapse"]["delays"]), "desired_retention": conf["desiredRetention"],
                "fsrs_params_json": json.dumps(params), "max_interval": conf["rev"]["maxIvl"],
                "leech_threshold": conf["lapse"]["leechFails"], "updated_at": conf["mod"] * 1000,
            }
        self.decks = {d["anki_deck_id"]: d for d in decks}
        self.configs = {c["id"]: c for c in configs.values()}
        self.deck_conf = {did: col.decks.config_dict_for_deck_id(did) for did in dids}
        return decks, list(configs.values())

    def settings_rows(self):
        col = self.col
        return [{"key": k, "value_json": json.dumps(v)} for k, v in {
            "crt_ms": col.crt * 1000,  # 04:00 local time on the collection's first day
            "timezone": TIMEZONE,
            "rollover_hour": col.get_config("rollover", ROLLOVER_HOUR),
            "learn_ahead_secs": col.get_config("collapseTime", 1200),
            "test_db": False,  # true shows a "Test database" banner in the app
            "anki_today": col.sched.today,
            "anki_exported_at_ms": self.exported_at_ms,
        }.items()]

    def note_rows(self):
        for nid, mod, f, tags in iter_notes(self.col):
            s_key, s_left = self.single_ref(f["sentence_audio"], SOUND_RE, "sentence_audio")
            e_key, e_left = self.single_ref(f["explanation_audio"], SOUND_RE, "explanation_audio")
            p_key, p_left = self.single_ref(f["picture"], IMG_SRC_RE, "picture")
            if s_left:
                self.report["sentence_audio_leftover_text"] += 1
            if e_left:
                self.report["explanation_audio_leftover_text"] += 1
            pitch = self.note_pitch[str(nid)]
            row = {
                "id": f"n_{nid}", "anki_note_id": nid,
                "sentence_audio_key": s_key, "explanation_audio_key": e_key,
                "picture_key": p_key, "picture_text": p_left,
                "pitch_json": json.dumps(pitch["pitch_json"], ensure_ascii=False) if pitch["pitch_json"] else None,
                "pitch_html": sanitize(pitch["pitch_html"]) if pitch["pitch_html"] else "",
                "tags_json": json.dumps(tags.split(), ensure_ascii=False),
                "version": 1, "created_at": nid, "updated_at": mod * 1000, "deleted_at": None,
            }
            for field in HTML_FIELDS:
                row[field] = self.html(f[field], field)
            yield row

    def card_state(self, c: dict) -> dict:
        """Map one Anki cards row to our schema's scheduling columns."""
        ctype, queue, due = c["type"], c["queue"], c["due"]
        conf = self.deck_conf[c["did"]]
        st = {"type": TYPE_MAP[ctype], "queue": QUEUE_MAP[queue], "due_day": None, "due_at": None,
              "new_position": None, "step": 0, "interval_days": max(c["ivl"], 0), "buried_until_day": None}
        if ctype == 0:
            st["new_position"] = due
        elif ctype == 2:
            st["due_day"] = due
        else:  # learning / relearning: due is epoch secs (intraday) or a day number (interday)
            if due > 1_000_000_000:
                st["due_at"] = due * 1000
            else:
                st["due_day"] = due
                self.report["interday_learning"] += 1
            steps = conf["new"]["delays"] if ctype == 1 else conf["lapse"]["delays"]
            remaining = c["left"] % 1000
            st["step"] = max(0, min(len(steps), len(steps) - remaining))
        if queue in (-2, -3):
            st["buried_until_day"] = self.col.sched.today + 1
        return st

    def card_rows(self):
        col = self.col
        rows = col.db.all(
            """select c.id, c.nid, c.did, c.type, c.queue, c.due, c.ivl, c.reps, c.lapses, c.left, c.flags, c.mod, c.data, c.odid
               from cards c join notes n on n.id = c.nid where c.ord = 0 and n.mid = ? order by c.id""",
            self.ntid,
        )
        last_rev = dict(col.db.all(
            """select r.cid, max(r.id) from revlog r join cards c on c.id = r.cid join notes n on n.id = c.nid
               where c.ord = 0 and n.mid = ? and r.ease > 0 group by r.cid""", self.ntid))
        self.baselines = []
        for cid, nid, did, ctype, queue, due, ivl, reps, lapses, left, flags, mod, data, odid in rows:
            if odid:
                raise SystemExit(f"card {cid} is in a filtered deck; empty filtered decks before exporting")
            c = {"type": ctype, "queue": queue, "due": due, "ivl": ivl, "left": left, "did": did}
            st = self.card_state(c)
            meta = json.loads(data) if data else {}
            s, d = meta.get("s"), meta.get("d")
            if ctype != 0 and (s is None or d is None):
                ms = col.compute_memory_state(cid)
                s, d = ms.stability, ms.difficulty
                self.report["memory_state_computed"] += 1
                if s is None or d is None:
                    # No usable revlog: Anki derives S/D from interval + ease on the fly (SM-2 → FSRS
                    # conversion). get_scheduling_states().current carries exactly that state.
                    cur = col._backend.get_scheduling_states(cid).current.normal
                    inner = getattr(cur, cur.WhichOneof("kind"))
                    inner = inner.review if cur.WhichOneof("kind") == "relearning" else inner
                    if inner.HasField("memory_state"):
                        s, d = inner.memory_state.stability, inner.memory_state.difficulty
                        self.report["memory_state_from_sm2"] += 1
                if s is None or d is None:
                    self.report["memory_state_still_missing"] += 1
            if ctype == 0:
                s = d = None
            lrt = meta.get("lrt")
            last_review_at = lrt * 1000 if lrt else last_rev.get(cid)
            row = {"id": f"c_{cid}", "anki_card_id": cid, "note_id": f"n_{nid}", "deck_id": f"d_{did}", **st,
                   "stability": s, "difficulty": d, "last_review_at": last_review_at, "reps": reps, "lapses": lapses,
                   "flag": flags & 7, "version": 1, "updated_at": mod * 1000}
            self.baselines.append({
                "id": f"rb_{cid}", "card_id": f"c_{cid}", "kind": "import_baseline", "rating": 0,
                "reviewed_at": self.exported_at_ms, "duration_ms": 0, "interval_days": row["interval_days"],
                "last_interval_days": 0, "factor": 0, "state_before_json": None,
                "state_after_json": json.dumps({k: row[k] for k in (
                    "type", "queue", "due_day", "due_at", "new_position", "step", "interval_days", "stability",
                    "difficulty", "last_review_at", "reps", "lapses", "buried_until_day")}),
                "source": "anki", "anki_revlog_id": None,
            })
            yield row

    def review_rows(self):
        for rid, cid, ease, ivl, last_ivl, factor, taken, rtype in self.col.db.execute(
            """select r.id, r.cid, r.ease, r.ivl, r.lastIvl, r.factor, r.time, r.type
               from revlog r join cards c on c.id = r.cid join notes n on n.id = c.nid
               where c.ord = 0 and n.mid = ? order by r.id""", self.ntid,
        ):
            yield {"id": f"r_{rid}", "card_id": f"c_{cid}", "kind": KIND_MAP[rtype], "rating": ease, "reviewed_at": rid,
                   "duration_ms": taken, "interval_days": ivl if ivl > 0 else 0,
                   "last_interval_days": last_ivl if last_ivl > 0 else 0, "factor": factor,
                   "state_before_json": None, "state_after_json": None, "source": "anki", "anki_revlog_id": rid}
        yield from self.baselines

    # ------------------------------------------------------------ parity fixture

    def parity(self):
        col = self.col
        now_ms = int(time.time() * 1000)
        cids = col.db.list(
            """select c.id from cards c join notes n on n.id = c.nid
               where c.ord = 0 and n.mid = ? and c.type != 0 and c.queue != -1 order by c.id""", self.ntid)
        rows, in_bounds, total_review_states = [], 0, 0
        for cid in cids:
            card = col.get_card(cid)
            conf = self.deck_conf[card.did]
            params = conf.get("fsrsParams6") or []
            retention, decay = conf["desiredRetention"], (params if len(params) == 21 else DEFAULT_FSRS)[20]
            states = col._backend.get_scheduling_states(cid)
            row = {"card_id": f"c_{cid}", "deck_id": f"d_{card.did}",
                   "current": self._state(states.current, retention, decay)}
            for name in ("again", "hard", "good", "easy"):
                st = self._state(getattr(states, name), retention, decay)
                row[name] = st
                if st["kind"] == "review" and st.get("formula_days") is not None:
                    total_review_states += 1
                    lo, hi = st["fuzz_bounds"]
                    in_bounds += lo <= st["scheduled_days"] <= hi
            rows.append(row)
        counts = {}
        for node in col.sched.deck_due_tree().children:
            if node.deck_id in self.decks:
                counts[f"d_{node.deck_id}"] = {"name": node.name, "new": node.new_count,
                                               "learn": node.learn_count, "review": node.review_count}
        meta = {
            "now_ms": now_ms, "anki_today": col.sched.today, "crt_ms": col.crt * 1000,
            "cards": len(rows), "deck_counts": counts,
            "review_states_within_fuzz_bounds": f"{in_bounds}/{total_review_states}",
            "notes": [
                "scheduled_days/scheduled_secs are Anki's real next intervals, fuzz included.",
                "Fuzz is deterministic per card (seeded from card id + reps) but could not be reproduced bit-for-bit "
                "from Python: col.fuzz_delta() matched only ~20% of states and a single per-card factor explains "
                "~79%. Use fuzz_bounds (Anki's range around formula_days) as the parity tolerance.",
                "formula_days = unfuzzed FSRS-6 interval from the post-answer stability, before Anki's "
                "hard<good<easy ordering constraints and maximum-interval clamp.",
                "The load balancer does not affect get_scheduling_states (identical results with it on/off).",
                "Out-of-bounds states (~6%) are mostly exactly 1 day outside the bounds (f32 rounding); the rest are "
                "Anki's ordering/minimum constraints: hard<good<easy, minimum 1 day, and overdue cards whose "
                "good/easy interval is pushed above the elapsed days.",
            ],
        }
        return rows, meta

    def _state(self, s, retention: float, decay: float) -> dict:
        which = s.WhichOneof("kind")
        if which != "normal":
            return {"kind": which}
        n = s.normal
        k = n.WhichOneof("kind")
        inner = getattr(n, k)
        out: dict = {"kind": k}
        if k == "relearning":
            out["review_days"] = inner.review.scheduled_days
            out["review_elapsed_days"] = inner.review.elapsed_days
            out["lapses"] = inner.review.lapses
            inner = inner.learning
        if k in ("learning", "relearning"):
            out.update(scheduled_secs=inner.scheduled_secs, elapsed_secs=inner.elapsed_secs,
                       remaining_steps=inner.remaining_steps)
        elif k == "review":
            out.update(scheduled_days=inner.scheduled_days, elapsed_days=inner.elapsed_days, lapses=inner.lapses)
        elif k == "new":
            out["position"] = inner.position
        if inner.HasField("memory_state"):
            S, D = inner.memory_state.stability, inner.memory_state.difficulty
            out.update(stability=S, difficulty=D)
            if k == "review":
                x = fsrs_interval(S, retention, decay)
                out["formula_days"] = x
                out["fuzz_bounds"] = list(fuzz_bounds(x))
        return out

    # ------------------------------------------------------------ run

    def run(self):
        out = self.out
        decks, configs = self.deck_rows()
        counts = {
            "settings": write_jsonl(out / "settings.jsonl", self.settings_rows()),
            "deck_configs": write_jsonl(out / "deck_configs.jsonl", configs),
            "decks": write_jsonl(out / "decks.jsonl", decks),
            "notes": write_jsonl(out / "notes.jsonl", self.note_rows()),
            "cards": write_jsonl(out / "cards.jsonl", self.card_rows()),
            "reviews": write_jsonl(out / "reviews.jsonl", self.review_rows()),
        }
        parity_rows, meta = self.parity()
        counts["parity"] = write_jsonl(out / "parity.jsonl", parity_rows)
        (out / "parity_meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=2))
        report = {
            "counts": counts,
            "events": dict(self.report),
            "unresolved_refs": [{"field": f, "ref": r, "count": c} for (f, r), c in self.unresolved.most_common()],
        }
        (out / "export_report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2))
        self.col.close()
        print(json.dumps({"counts": counts, "events": dict(self.report), "unresolved": len(self.unresolved),
                          "parity": meta["review_states_within_fuzz_bounds"], "deck_counts": meta["deck_counts"]},
                         ensure_ascii=False, indent=1))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--collection", required=True)
    ap.add_argument("--out", default=str(Path(__file__).parent / "out"))
    args = ap.parse_args()
    Exporter(args.collection, Path(args.out)).run()


if __name__ == "__main__":
    main()
