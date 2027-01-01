#!/usr/bin/env bash
# usage: run.sh <youtube_id> prep    -> steps 1–3: fetch, transcribe, cues, stats, unknown words (then you write content/<id>.json)
#        run.sh <youtube_id> build   -> step 4 check + step 5: i1-check, build the package, validate it
set -euo pipefail
D="$(cd "$(dirname "$0")" && pwd)"; ID="$1"; W="$D/work/$ID"
case "${2:-prep}" in
  prep)
    [ -f "$W/video.mp4" ] || "$D/fetch.sh" "$ID"
    node "$D/transcribe.mjs" "$W"
    node "$D/cues.mjs" "$W"
    node "$D/stats.mjs" "$W"
    echo "next: read $W/transcript.txt and $W/unknown.txt, then write $D/content/$ID.json" ;;
  build)
    "$D/i1-check.sh" "$ID" | grep -E '^(==|!!)|sentences,' || true
    node "$D/build.mjs" "$ID"
    node "$D/validate.mjs" "$D/packages/$ID" ;;
esac
