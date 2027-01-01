"""Shared helpers for the Anki → tango import pipeline.

Every script opens a *copy* of the collection (never the live file) via `open_copy`.
"""

from __future__ import annotations

import html
import json
import os
import re
import shutil
import tempfile
import unicodedata
import urllib.parse
from pathlib import Path
from typing import Iterator

# Which Anki note type to import and which of its fields is which: import/config.json (see config.example.json).
CONFIG_FILE = Path(os.environ.get("TANGO_IMPORT_CONFIG") or Path(__file__).parent / "config.json")
if not CONFIG_FILE.exists():
    raise SystemExit(f"{CONFIG_FILE} is missing: copy import/config.example.json and fill it in (import/README.md)")
CONFIG = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
FIELDS = [
    "word_form", "reading", "sentence", "sentence_audio", "picture", "explanation",
    "explanation_audio", "definition", "pitch_accent", "frequency_yomitan", "frequency_addon",
    "source_url", "previous_versions", "ai_instructions",
]
TIMEZONE = CONFIG.get("timezone", "Asia/Tokyo")
# FSRS-6 defaults (ts-fsrs default_w), for a deck whose Anki options have no FSRS-6 parameters.
DEFAULT_FSRS = [0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614,
                0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542]
ROLLOVER_HOUR = 4


def open_copy(collection_path: str):
    """Copy collection.anki2 (+ wal/shm if present) to a temp dir and open it."""
    from anki.collection import Collection

    src = Path(collection_path).expanduser().resolve()
    tmp = Path(tempfile.mkdtemp(prefix="tango-import-"))
    dst = tmp / "collection.anki2"
    shutil.copy2(src, dst)
    for suffix in ("-wal", "-shm"):
        side = Path(str(src) + suffix)
        if side.exists():
            shutil.copy2(side, Path(str(dst) + suffix))
    return Collection(str(dst))


def notetype_id(col) -> int:
    nt = col.models.by_name(CONFIG["note_type"])
    if not nt:
        raise SystemExit(f"No note type {CONFIG['note_type']!r} in this collection. It has: {[n.name for n in col.models.all_names_and_ids()]}")
    return nt["id"]


def media_dir_for(collection_path: str) -> Path:
    return Path(collection_path).expanduser().resolve().parent / "collection.media"


def iter_notes(col) -> Iterator[tuple[int, int, dict[str, str], str]]:
    """Yields (note_id, mod_secs, fields_by_name, tags_string) for the sentence-mining note type."""
    nt = col.models.get(notetype_id(col))
    names = [f["name"] for f in nt["flds"]]
    missing = [v for v in CONFIG["fields"].values() if v and v not in names]
    if missing:
        raise SystemExit(f"import/config.json names fields the note type does not have: {missing}. It has: {names}")
    theirs = {ours: CONFIG["fields"].get(ours) for ours in FIELDS}
    for nid, mod, flds, tags in col.db.execute(
        "select id, mod, flds, tags from notes where mid = ? order by id", nt["id"]
    ):
        values = dict(zip(names, flds.split("\x1f")))
        yield nid, mod, {ours: values[name] if name else "" for ours, name in theirs.items()}, tags


def write_jsonl(path: Path, rows) -> int:
    n = 0
    with open(path, "w", encoding="utf-8") as f:
        for row in rows:
            f.write(json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n")
            n += 1
    return n


# ---------------------------------------------------------------- media references

SOUND_RE = re.compile(r"\[sound:([^\]]+)\]")
# src= / href= attribute values, any quoting
ATTR_RE = re.compile(r"""(\s(?:src|href)\s*=\s*)("([^"]*)"|'([^']*)'|([^\s>"']+))""", re.I)
# url(...) inside style attributes; quotes may be &quot; or ' or none
CSS_URL_RE = re.compile(r"""url\(\s*(&quot;|"|'|)(.*?)\1\s*\)""", re.I)
IMG_SRC_RE = re.compile(r"""<img\b[^>]*?\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))""", re.I)


def name_variants(raw: str) -> list[str]:
    """Filenames as they may appear in field HTML → candidates to look up on disk."""
    out = []
    for v in (raw, html.unescape(raw), urllib.parse.unquote(html.unescape(raw))):
        v = v.strip()
        if v and v not in out:
            out.append(v)
    return out


def is_remote(ref: str) -> bool:
    r = ref.strip().lower()
    return "://" in r or r.startswith(("data:", "javascript:", "mailto:", "//"))


class MediaResolver:
    """Maps a reference as written in a field to the real filename in collection.media.

    macOS lookups are case- and normalisation-insensitive, so Anki finds files whose on-disk
    name is NFD or differs in case; a plain listdir check would not. Yomitan definitions also
    reference `.png` originals that only exist as a same-stem `.webp`."""

    IMAGE_EXTS = ("webp", "png", "jpg", "jpeg", "gif", "avif")

    def __init__(self, media_dir: Path):
        self.media_dir = media_dir
        self.files = set(os.listdir(media_dir))
        self.by_nfc: dict[str, str] = {}
        self.by_lower: dict[str, str] = {}
        for f in sorted(self.files):
            n = unicodedata.normalize("NFC", f)
            self.by_nfc.setdefault(n, f)
            self.by_lower.setdefault(n.lower(), f)

    def _lookup(self, name: str) -> str | None:
        if name in self.files:
            return name
        n = unicodedata.normalize("NFC", name)
        return self.by_nfc.get(n) or self.by_lower.get(n.lower())

    def resolve(self, raw: str) -> str | None:
        """Return the on-disk filename referenced by `raw`, or None."""
        if is_remote(raw):
            return None
        for v in name_variants(raw):
            hit = self._lookup(v)
            if hit:
                return hit
        for v in name_variants(raw):
            stem, _, ext = v.rpartition(".")
            if stem and ext.lower() in self.IMAGE_EXTS:
                for alt in self.IMAGE_EXTS:
                    hit = self._lookup(f"{stem}.{alt}")
                    if hit:
                        return hit
        return None


def refs_in_field(value: str) -> list[str]:
    """Every raw media-like reference in a field (sound tags, src/href attrs, css url())."""
    refs = SOUND_RE.findall(value)
    for m in ATTR_RE.finditer(value):
        refs.append(next(g for g in m.groups()[2:] if g is not None))
    refs += [m.group(2) for m in CSS_URL_RE.finditer(value)]
    return [r for r in refs if r and r != "#"]


def rewrite_html_refs(value: str, resolve_key) -> tuple[str, list[str]]:
    """Rewrite local src/href/url() refs to /m/<key>. `resolve_key(raw)` → key or None.

    Returns (new_html, unresolved_local_refs)."""
    unresolved: list[str] = []

    def attr_sub(m: re.Match) -> str:
        raw = next(g for g in m.groups()[2:] if g is not None)
        if not raw or is_remote(raw) or raw == "#":
            return m.group(0)
        key = resolve_key(raw)
        if key is None:
            if not raw.startswith("#"):
                unresolved.append(raw)
            return m.group(0)
        return f'{m.group(1)}"/m/{key}"'

    def css_sub(m: re.Match) -> str:
        quote, raw = m.group(1), m.group(2)
        if not raw or is_remote(raw):
            return m.group(0)
        key = resolve_key(raw)
        if key is None:
            unresolved.append(raw)
            return m.group(0)
        return f"url({quote}/m/{key}{quote})"

    def sound_sub(m: re.Match) -> str:
        key = resolve_key(m.group(1))
        if key is None:
            unresolved.append(m.group(1))
            return m.group(0)
        return f"[sound:{key}]"

    value = ATTR_RE.sub(attr_sub, value)
    value = CSS_URL_RE.sub(css_sub, value)
    value = SOUND_RE.sub(sound_sub, value)
    return value, unresolved


# ---------------------------------------------------------------- sanitising

SAFE_TAGS = {
    "span", "br", "li", "i", "div", "ul", "ol", "img", "a", "table", "tbody", "thead", "tr", "th", "td",
    "hr", "ruby", "rt", "rp", "b", "strong", "p", "em", "u", "sup", "sub", "small", "mark", "s",
    "svg", "path", "circle", "text", "g", "line", "rect", "polyline", "polygon", "tspan",
}
SAFE_ATTRS = {
    "*": {"style", "class", "lang", "title"},
    "img": {"src", "alt", "width", "height"},
    "a": {"href", "target"},
    "svg": {"viewBox", "xmlns", "width", "height", "focusable"},
    "text": {"x", "y"},
    "tspan": {"x", "y", "dx", "dy"},
    "path": {"d", "transform"},
    "circle": {"r", "cx", "cy", "stroke", "stroke-width", "fill"},
    "line": {"x1", "y1", "x2", "y2", "stroke", "stroke-width"},
    "rect": {"x", "y", "width", "height", "rx", "ry", "fill", "stroke"},
    "polyline": {"points", "fill", "stroke", "stroke-width"},
    "polygon": {"points", "fill", "stroke", "stroke-width"},
    "g": {"transform", "fill", "stroke"},
}


# Removed together with their content by nh3 (clean_content_tags) or by the HTML parser's own rules.
CONTENT_TAGS = {"script", "style", "iframe", "object", "embed", "template", "noscript", "textarea", "title",
                "xmp", "noembed", "noframes", "plaintext", "math", "select", "option"}
TAG_TOKEN_RE = re.compile(r"</?([A-Za-z][\w:-]*)(?:\s[^<>]*)?/?>")


def _drop_unknown_tag_tokens(value: str) -> str:
    """Yomitan glosses contain pseudo-tags like `<in>midsummer` or `<to fly>`. A browser shows the text after
    them; nh3 would drop it (the unclosed unknown element swallows it). Remove just the tag token."""

    def sub(m: re.Match) -> str:
        name = m.group(1).lower()
        return m.group(0) if name in SAFE_TAGS or name in CONTENT_TAGS else ""

    return TAG_TOKEN_RE.sub(sub, value)


def sanitize(value: str) -> str:
    import nh3

    if not value or "<" not in value:
        return value
    return nh3.clean(
        _drop_unknown_tag_tokens(value),
        tags=SAFE_TAGS,
        attributes=SAFE_ATTRS,
        generic_attribute_prefixes={"data-"},
        url_schemes={"http", "https"},
        link_rel="noopener noreferrer",
        clean_content_tags=CONTENT_TAGS,
        strip_comments=True,
    )


# ---------------------------------------------------------------- kana helpers

SMALL_KANA = set("ゃゅょぁぃぅぇぉゎャュョァィゥェォヮ")


def kata_to_hira(s: str) -> str:
    return "".join(chr(ord(c) - 0x60) if "ァ" <= c <= "ヶ" else c for c in s)


def split_morae(kana: str) -> list[str]:
    morae: list[str] = []
    for ch in kana:
        if ch in SMALL_KANA and morae:
            morae[-1] += ch
        else:
            morae.append(ch)
    return morae


KANA_RE = re.compile(r"^[ぁ-ゖァ-ヺー・ゝゞヽヾ]+$")


def is_kana(s: str) -> bool:
    return bool(KANA_RE.match(s))


TAG_RE = re.compile(r"<[^>]+>")


def strip_html(s: str) -> str:
    return html.unescape(TAG_RE.sub("", s or "")).replace("\xa0", " ").strip()
