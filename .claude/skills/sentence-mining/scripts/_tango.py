"""Tango backend: the local snapshot (reads) and batch files (writes).

Cards live in Tango, reached through its MCP server. The mining scripts never talk to it:
they read one local file and write another, and `tango.py` (or the agent's `tango` MCP
server plus `tango.py`) moves those files:

  READ   python3 scripts/tango.py snapshot         -> snapshot.json
         scripts: load_snapshot() / select() / by_id()

  WRITE  scripts: Batch(...).create_note() / .update() / .forget() / ... .save()
         python3 scripts/tango.py apply <batch>    -> <name>.results.json

Why files and not one call per card: every tool call can need an approval and every result
lands in the agent's context. One snapshot and one batch per run keeps a 40-card run at a
couple of calls. See references/tango.md.
"""
from __future__ import annotations

import base64
import json
import os
import re
import sys
import time
from pathlib import Path

try:
    from _config import load_config, work_dir
except ImportError:  # when imported as a package
    from ._config import load_config, work_dir

FIELDS = (
    "word_form", "reading", "sentence", "explanation", "english",
    "sentence_audio_key", "explanation_audio_key", "picture_key", "picture_text",
    "source_url", "frequency", "ai_instructions", "previous_versions", "tags",
)
MEDIA_FIELDS = ("sentence_audio_key", "explanation_audio_key", "picture_key")
CONTENT_TYPES = {
    ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".ogg": "audio/ogg",
    ".webm": "audio/webm", ".wav": "audio/wav", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif", ".avif": "image/avif",
}
# One batch file must stay under Tango's 64 MB cap; base64 adds a third.
MAX_BATCH_MEDIA_BYTES = 40 * 1024 * 1024
APPLY_HINT = "python3 scripts/tango.py apply {batch} (or apply_batch by hand: references/tango.md)"


class SnapshotMissing(RuntimeError):
    pass


def tango_dir() -> Path:
    """<work_dir>/tango. SM_TANGO_DIR overrides it, so a test against a local Tango can't touch the real snapshot."""
    d = Path(os.environ.get("SM_TANGO_DIR") or work_dir() / "tango")
    d.mkdir(parents=True, exist_ok=True)
    return d


def snapshot_path() -> Path:
    return tango_dir() / "snapshot.json"


_cache: dict | None = None


def load_snapshot(max_age_hours: float | None = None, full: bool = False) -> dict:
    """The last pulled snapshot. `full=True` refuses a lean one (no explanation/english/
    previous_versions). `max_age_hours` refuses an older one: anything that WRITES
    based on a note's version must read a snapshot taken after the last batch."""
    global _cache
    p = snapshot_path()
    if not p.exists():
        raise SnapshotMissing(
            f"No Tango snapshot at {p}. Run: python3 scripts/tango.py snapshot (or call the export_snapshot "
            f"tool, then: python3 scripts/tango.py pull '<download_url>'). See references/tango.md.")
    if _cache is None or _cache.get("_path_mtime") != p.stat().st_mtime:
        with open(p, encoding="utf-8") as f:
            _cache = json.load(f)
        _cache["_path_mtime"] = p.stat().st_mtime
    snap = _cache
    if full and snap.get("lean"):
        raise SnapshotMissing("The snapshot is lean (no explanation/english/previous_versions); "
                              "take a full one: python3 scripts/tango.py snapshot")
    if max_age_hours is not None:
        age_h = snapshot_age_hours(snap)
        if age_h > max_age_hours:
            raise SnapshotMissing(f"The snapshot is {age_h:.1f}h old (limit {max_age_hours}h); take a fresh one: python3 scripts/tango.py snapshot")
    return snap


def snapshot_age_hours(snap: dict) -> float:
    exported = snap.get("exported_at", "")
    try:
        t = time.mktime(time.strptime(exported[:19], "%Y-%m-%dT%H:%M:%S")) - time.timezone
    except ValueError:
        return float("inf")
    return (time.time() - t) / 3600


def notes(**kw) -> list[dict]:
    return load_snapshot(**kw)["notes"]


def by_id(note_id: str, **kw) -> dict | None:
    snap = load_snapshot(**kw)
    idx = snap.get("_by_id")
    if idx is None:
        idx = snap["_by_id"] = {n["id"]: n for n in snap["notes"]}
    return idx.get(note_id)


def select(*, deck: str | None = None, decks: list[str] | None = None, tag: str | None = None,
           flag: int | None = None, has_ai_instructions: bool | None = None, word: str | None = None,
           word_prefix: str | None = None, ids: list[str] | None = None, card_type: str | None = None,
           new_unsuspended: bool = False, **kw) -> list[dict]:
    """Snapshot filter: deck/decks (exact names), tag, flag (0-7), has_ai_instructions, exact or prefix word_form,
    ids, card type (new/learning/review/relearning), new_unsuspended (is:new -is:suspended -is:buried)."""
    want = set(ids) if ids is not None else None
    deck_set = set(decks or []) | ({deck} if deck else set())
    out = []
    for n in notes(**kw):
        c = n["card"]
        if want is not None and n["id"] not in want:
            continue
        if deck_set and c.get("deck") not in deck_set:
            continue
        if tag is not None and tag not in n.get("tags", []):
            continue
        if flag is not None and c.get("flag", 0) != flag:
            continue
        if has_ai_instructions is not None and bool((n.get("ai_instructions") or "").strip()) != has_ai_instructions:
            continue
        if word is not None and n.get("word_form") != word:
            continue
        if word_prefix is not None and not (n.get("word_form") or "").startswith(word_prefix):
            continue
        if card_type is not None and c.get("type") != card_type:
            continue
        if new_unsuspended and c.get("queue") != "new":
            continue
        out.append(n)
    return out


def mining_decks() -> list[str]:
    cfg = load_config()
    return [d for d in (cfg.get("decks") or {}).values() if d]


# ---------- writes ----------

def content_type_for(path: Path) -> str:
    ct = CONTENT_TYPES.get(path.suffix.lower())
    if not ct:
        raise ValueError(f"{path}: no Tango content type for {path.suffix!r}; use one of {sorted(CONTENT_TYPES)}")
    return ct


class Batch:
    """Ops for one apply_batch call, plus the media they need, saved as one JSON file.

    Several field changes to the same note collapse into ONE update_note (with that note's
    version from the snapshot): a second update_note on the same note in one batch would fail
    Tango's optimistic lock, because the first one bumps the version.
    """

    def __init__(self, name: str):
        self.name = re.sub(r"[^A-Za-z0-9._-]+", "-", name).strip("-") or "batch"
        self.ops: list[dict] = []
        self.media: dict[str, Path] = {}
        self._media_by_path: dict[str, str] = {}
        self._updates: dict[str, dict] = {}
        self.labels: list[str] = []  # one human label per op, kept beside the file

    def __len__(self):
        return len(self.ops)

    def _add(self, op: str, args: dict, label: str) -> str:
        self.ops.append({"op": op, "args": args})
        self.labels.append(label)
        return f"${len(self.ops) - 1}"

    def add_media(self, path: Path | str) -> str:
        """Attach a local file; returns the "@name" to put in a *_key field. Audio is
        sniffed first (see _media.fix_audio_container) so the extension matches the bytes."""
        from _media import fix_audio_container  # local import: _media pulls ffmpeg helpers
        p = fix_audio_container(Path(path).expanduser().resolve())
        key = str(p)
        if key not in self._media_by_path:
            name = f"m{len(self.media)}"
            content_type_for(p)
            self.media[name] = p
            self._media_by_path[key] = name
        return "@" + self._media_by_path[key]

    def _media_args(self, fields: dict) -> dict:
        out = {}
        for k, v in fields.items():
            if k not in FIELDS:
                raise ValueError(f"unknown Tango field {k!r}; fields are {FIELDS}")
            # A media field takes a local file (uploaded inline), an existing media/ key, or None (clears).
            if k in MEDIA_FIELDS and v is not None and not (isinstance(v, str) and v.startswith(("media/", "@"))):
                v = self.add_media(v)
            out[k] = v
        return out

    def create_note(self, label: str = "", *, deck: str | None = None, queue_next: bool = False,
                    allow_duplicate: bool = False, **fields) -> str:
        """Returns "$N", usable in later ops of this batch (forget, reposition, set_flag...)."""
        args = self._media_args(fields)
        if deck:
            args["deck"] = deck
        if queue_next:
            args["queue_next"] = True
        if allow_duplicate:
            args["allow_duplicate"] = True
        return self._add("create_note", args, label or f"create {fields.get('word_form', '')}")

    def update(self, note: dict, label: str = "", **fields) -> None:
        """Change fields on a snapshot note. Media fields accept a local path."""
        args = self._media_args(fields)
        nid = note["id"]
        if nid in self._updates:
            self._updates[nid].update(args)
            return
        op_args = {"id": nid, "version": note["version"], **args}
        self._updates[nid] = op_args
        self.ops.append({"op": "update_note", "args": op_args})
        self.labels.append(label or f"update {note.get('word_form', '')}")

    def set_tags(self, note: dict, add: list[str] = (), remove: list[str] = (), label: str = "") -> None:
        current = self._updates.get(note["id"], {}).get("tags", note.get("tags", []))
        tags = [t for t in current if t not in set(remove)]
        tags += [t for t in add if t not in tags]
        if tags != list(note.get("tags", [])) or note["id"] in self._updates:
            self.update(note, label or f"tags {note.get('word_form', '')}", tags=tags)

    def _cards(self, op: str, ids: list[str], label: str, **extra) -> None:
        if not ids:
            return
        for i in range(0, len(ids), 200):  # Tango's selector cap
            self._add(op, {"note_ids": list(ids[i:i + 200]), **extra}, label)

    def forget(self, note_ids, reset_counts=False, label="forget"):
        self._cards("forget_cards", list(note_ids), label, reset_counts=reset_counts)

    def set_due(self, note_ids, days: int, label="set_due"):
        self._cards("set_due", list(note_ids), label, days=days)

    def reposition(self, note_ids, position="front", label="reposition"):
        ids = list(note_ids)
        if position == "front" and len(ids) > 200:
            # Each chunk goes before everything already there, so send the LAST chunk first
            # to keep the given order across chunks.
            for i in reversed(range(0, len(ids), 200)):
                self._add("reposition_new_cards", {"note_ids": ids[i:i + 200], "position": "front"}, label)
            return
        self._cards("reposition_new_cards", ids, label, position=position)

    def move(self, note_ids, deck: str, label="move"):
        self._cards("move_cards", list(note_ids), label, deck=deck)

    def suspend(self, note_ids, label="suspend"):
        self._cards("suspend_cards", list(note_ids), label)

    def unsuspend(self, note_ids, label="unsuspend"):
        self._cards("unsuspend_cards", list(note_ids), label)

    def set_flag(self, note_ids, flag: int, label="set_flag"):
        self._cards("set_flag", list(note_ids), label, flag=flag)

    def delete(self, note_id: str, label="delete"):
        self._add("delete_note", {"id": note_id}, label)

    def media_bytes(self) -> int:
        return sum(p.stat().st_size for p in self.media.values())

    def save(self, out_dir: Path | str | None = None) -> Path:
        """Write <name>.batch.json (+ <name>.batch.labels.json). Prints the next steps."""
        if not self.ops:
            print(f"batch {self.name}: nothing to apply", file=sys.stderr)
            return None
        if self.media_bytes() > MAX_BATCH_MEDIA_BYTES:
            raise ValueError(f"batch {self.name}: {self.media_bytes()} bytes of media; split it (limit {MAX_BATCH_MEDIA_BYTES})")
        out = Path(out_dir or tango_dir() / "batches")
        out.mkdir(parents=True, exist_ok=True)
        path = out / f"{self.name}.batch.json"
        media = {
            name: {"content_type": content_type_for(p), "data_base64": base64.b64encode(p.read_bytes()).decode()}
            for name, p in self.media.items()
        }
        path.write_text(json.dumps({"media": media, "ops": self.ops}, ensure_ascii=False))
        path.with_suffix(".labels.json").write_text(json.dumps(self.labels, ensure_ascii=False, indent=0))
        counts: dict[str, int] = {}
        for o in self.ops:
            counts[o["op"]] = counts.get(o["op"], 0) + 1
        summary = ", ".join(f"{v} {k}" for k, v in counts.items())
        print(f"batch saved: {path}  ({summary}; {len(media)} media, {path.stat().st_size / 1e6:.1f} MB)", file=sys.stderr)
        print(f"  next: {APPLY_HINT.format(batch=path)}", file=sys.stderr)
        return path


def load_results(batch_path: Path | str) -> list[dict]:
    """Per-op results written by `tango.py results`, in op order: {i, op, ok, result|error}."""
    p = Path(batch_path)
    rp = p.with_name(p.name.replace(".batch.json", ".results.json"))
    if not rp.exists():
        raise FileNotFoundError(f"{rp} missing: apply the batch first (tango.py apply, or tango.py results after apply_batch)")
    return json.loads(rp.read_text())["results"]
