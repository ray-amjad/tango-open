#!/usr/bin/env bash
# Sudachi (the tokenizer behind the word cards) and its core dictionary into lib/sudachi/ (gitignored): two pinned
# wheels from PyPI, checked against their sha256 and unpacked without pip. ~80 MB down, ~200 MB on disk. Python 3.10+.
# To move to a newer dictionary: change the lines below, run `python3 words-dict.py <jmdict json>`, then
# `node words-score.mjs --save` (the answer key's score) and `pnpm test` at the repo root.
set -euo pipefail
cd "$(dirname "$0")"
DEST=lib/sudachi
python3 -c 'import sys; sys.exit(sys.version_info < (3, 10))' || { echo "python3 3.10 or newer is needed" >&2; exit 1; }
F=https://files.pythonhosted.org/packages
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) LIB="$F/1d/2d/b2c2511b3627032e81ef1626d6bce4506efacc7b698ca0e70cf6b4345e86/sudachipy-0.7.0-cp310-abi3-manylinux_2_28_x86_64.whl dfc90631aa2276d2165e1995bc94b56c9f5bc27b875f43fb7d67e4a3b7346d4f" ;;
  Linux-aarch64) LIB="$F/9f/12/5455c3e4afea272c1ef0995c489dc9c2a6ead2a6d980822a53ae879a2042/sudachipy-0.7.0-cp310-abi3-manylinux_2_28_aarch64.whl 68be139f5d7f053eba16fd3f792e4ef0c6bfed81a1b63e68b4544c7159296034" ;;
  Darwin-*) LIB="$F/44/aa/47edbec02618803ac8ef8f1561b233760bbd266fb040ba9d4d577a5f1773/sudachipy-0.7.0-cp310-abi3-macosx_10_12_universal2.whl 6be34e856c99498e990904f7155e1a102f675cf5edfdaf7a396f26d71ce4b333" ;;
  *) echo "no pinned Sudachi for $(uname -sm): use Linux, macOS or WSL" >&2; exit 1 ;;
esac
WHEELS=(
  "$LIB"
  "$F/3d/6a/9dddc36e33ff7f86e394315a77b90d0f41bfd161e011d77a8397662d53e0/sudachidict_core-20261015-py3-none-any.whl 6d7774b518e64c88a0578975d569590b3dae3b3c834f166486aa611879ee9d98"
)
sha256() { if command -v sha256sum >/dev/null; then sha256sum; else shasum -a 256; fi | cut -d' ' -f1; }
want=$(printf '%s\n' "${WHEELS[@]}" | sha256)
if [ "$(cat $DEST/.version 2>/dev/null)" = "$want" ]; then echo "sudachi is ready"; exit 0; fi
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/new"
for w in "${WHEELS[@]}"; do
  read -r url sha <<< "$w"
  curl -fsSL --retry 3 -o "$tmp/w.whl" "$url"
  [ "$(sha256 < "$tmp/w.whl")" = "$sha" ] || { echo "checksum mismatch: $url" >&2; exit 1; }
  python3 -I -m zipfile -e "$tmp/w.whl" "$tmp/new"
done
rm -rf $DEST; mkdir -p lib; mv "$tmp/new" $DEST   # only once both are whole
echo '["掃除機"]' | python3 sudachi.py > /dev/null
echo "$want" > $DEST/.version
echo "sudachi is ready"
