#!/usr/bin/env bash
# End-to-end export of one note type from an Anki collection into import/out/.
# Usage: import/run.sh path/to/collection.anki2      (needs import/config.json, uv and ffmpeg; see import/README.md)
# The collection is always copied to a temp dir first; the live file is never written.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
COLLECTION="${1:?usage: import/run.sh path/to/collection.anki2}"
OUT="${OUT:-$HERE/out}"

if pgrep -xiq anki 2>/dev/null; then
  echo "warning: Anki is running; close it (after syncing) so the copy is consistent." >&2
fi

if [ ! -x "$HERE/.venv/bin/python" ]; then
  if command -v uv >/dev/null; then
    uv venv -q "$HERE/.venv"
    uv pip install -q --python "$HERE/.venv/bin/python" anki nh3
  else
    python3 -m venv "$HERE/.venv"
    "$HERE/.venv/bin/python" -m pip install -q anki nh3
  fi
fi
PY="$HERE/.venv/bin/python"
mkdir -p "$OUT"

echo "==> media (hash, WAV→MP3, stage for R2)"
"$PY" "$HERE/media.py" --collection "$COLLECTION" --out "$OUT"
echo "==> pitch accent"
"$PY" "$HERE/pitch.py" --collection "$COLLECTION" --out "$OUT"
echo "==> notes / cards / reviews / parity"
"$PY" "$HERE/export.py" --collection "$COLLECTION" --out "$OUT"
echo "done → $OUT"
