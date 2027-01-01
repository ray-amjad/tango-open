"""Collect every media file referenced by sentence-mining notes, transcode WAV → MP3,
content-address them, and stage them for upload to R2.

Outputs (in --out):
  media.jsonl      rows for the `media` table
  media_map.json   {original filename on disk: key}
  media_missing.json  references that could not be resolved
  r2/media/<sha256>.<ext>  symlinks to the bytes to upload (rclone copy --copy-links)
"""

from __future__ import annotations

import argparse
import hashlib
import json
import mimetypes
import os
import subprocess
import sys
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from common import MediaResolver, is_remote, iter_notes, media_dir_for, open_copy, refs_in_field, write_jsonl  # noqa: E402

CACHE = Path(__file__).parent / ".cache" / "transcode"
CONTENT_TYPES = {
    "mp3": "audio/mpeg", "wav": "audio/wav", "m4a": "audio/mp4", "ogg": "audio/ogg", "opus": "audio/ogg",
    "webp": "image/webp", "jpg": "image/jpeg", "jpeg": "image/jpeg", "png": "image/png", "gif": "image/gif",
    "svg": "image/svg+xml", "avif": "image/avif", "bmp": "image/bmp", "mp4": "video/mp4", "webm": "video/webm",
}


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def transcode(src: Path) -> Path:
    """WAV → mono 96 kbps MP3, cached by the source's sha256."""
    CACHE.mkdir(parents=True, exist_ok=True)
    out = CACHE / f"{sha256_file(src)}.mp3"
    if out.exists() and out.stat().st_size > 0:
        return out
    tmp = out.with_suffix(".tmp.mp3")
    subprocess.run(
        ["ffmpeg", "-nostdin", "-loglevel", "error", "-y", "-i", str(src), "-ac", "1", "-b:a", "96k", "-map_metadata", "-1", str(tmp)],
        check=True,
    )
    tmp.rename(out)
    return out


def process(name: str, media_dir: Path) -> dict:
    src = media_dir / name
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else "bin"
    if ext == "wav":
        data_path, ext = transcode(src), "mp3"
    else:
        data_path = src
    sha = sha256_file(data_path)
    ctype = CONTENT_TYPES.get(ext) or mimetypes.guess_type(f"x.{ext}")[0] or "application/octet-stream"
    return {"name": name, "key": f"media/{sha}.{ext}", "sha256": sha, "content_type": ctype,
            "bytes": data_path.stat().st_size, "path": str(data_path)}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--collection", required=True)
    ap.add_argument("--out", default=str(Path(__file__).parent / "out"))
    ap.add_argument("--workers", type=int, default=os.cpu_count() or 8)
    args = ap.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    media_dir = media_dir_for(args.collection)
    resolver = MediaResolver(media_dir)
    col = open_copy(args.collection)

    notes_by_file: dict[str, set[int]] = defaultdict(set)
    missing: dict[str, list[int]] = defaultdict(list)
    for nid, _mod, fields, _tags in iter_notes(col):
        for value in fields.values():
            for raw in refs_in_field(value):
                if is_remote(raw):
                    # remote images are not media we own; only report the ones used as pictures/audio
                    if raw.lower().startswith("http") and ("<img" in value.lower()) and value is fields["picture"]:
                        missing[raw].append(nid)
                    continue
                name = resolver.resolve(raw)
                if name is None:
                    # href="#" / anchors / yomitan links that were never files
                    if raw.startswith(("#", "file:")) or raw.endswith("/#"):
                        continue
                    missing[raw].append(nid)
                else:
                    notes_by_file[name].add(nid)
    col.close()

    names = sorted(notes_by_file)
    print(f"referenced files: {len(names)}, missing refs: {len(missing)}", flush=True)
    t0 = time.time()
    results: list[dict] = []
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        for i, r in enumerate(pool.map(lambda n: process(n, media_dir), names), 1):
            results.append(r)
            if i % 2000 == 0:
                print(f"  {i}/{len(names)} ({time.time() - t0:.0f}s)", flush=True)

    # Several original files can hash to the same key (duplicates) → merge ref sets.
    by_key: dict[str, dict] = {}
    refs_by_key: dict[str, set[int]] = defaultdict(set)
    media_map: dict[str, str] = {}
    for r in results:
        media_map[r["name"]] = r["key"]
        refs_by_key[r["key"]] |= notes_by_file[r["name"]]
        by_key.setdefault(r["key"], r)

    stage = out / "r2" / "media"
    stage.mkdir(parents=True, exist_ok=True)
    for old in stage.iterdir():
        old.unlink()
    now_ms = int(time.time() * 1000)
    rows = []
    for key, r in sorted(by_key.items()):
        (stage / key.split("/", 1)[1]).symlink_to(r["path"])
        rows.append({"key": key, "sha256": r["sha256"], "content_type": r["content_type"], "bytes": r["bytes"],
                     "ref_count": len(refs_by_key[key]), "original_name": r["name"], "created_at": now_ms})
    write_jsonl(out / "media.jsonl", rows)
    (out / "media_map.json").write_text(json.dumps(media_map, ensure_ascii=False, indent=0))
    (out / "media_missing.json").write_text(json.dumps({k: sorted(v) for k, v in missing.items()}, ensure_ascii=False, indent=1))

    total = sum(r["bytes"] for r in rows)
    print(f"media keys: {len(rows)} (from {len(names)} files), staged {total / 1e9:.2f} GB in {time.time() - t0:.0f}s")
    print(f"missing ({len(missing)}): {list(missing)[:10]}")


if __name__ == "__main__":
    main()
