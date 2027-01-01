#!/usr/bin/env bash
# usage: i1-check.sh <youtube_id | path/to/content.json> -> lib/check.mjs over the narrations, the card sentences and the explanations in content/<id>.json
set -euo pipefail
D="$(cd "$(dirname "$0")" && pwd)"; C="$D/content/$1.json"; [ -f "$1" ] && C="$1"; T="$(mktemp -d)"
jq -r '(.segments // [])[].narration' "$C" > "$T/narr.txt"
jq -r '.cards[] | .sentence | gsub("<[^>]+>";"")' "$C" | sed 's/[^。？！]$/&。/' > "$T/sent.txt"
jq -r '.cards[].explanation' "$C" > "$T/expl.txt"
for f in narr sent expl; do echo "== $f"; node "$D/lib/check.mjs" "$T/$f.txt"; done
rm -rf "${T:?}"
