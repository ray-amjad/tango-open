#!/usr/bin/env bash
# usage: build.sh <source_youtube_id>  -> i1-check of content/<id>.json, ../watch/build.mjs (kind summary), validate.mjs
# Package: $SUMMARY_PACKAGES (default packages/ here)/<id>/{package.json,video.mp4,thumb.jpg,media/}
set -euo pipefail
D="$(cd "$(dirname "$0")" && pwd)"; WATCH="$D/../watch"; ID="$1"
export WATCH_WORK="${SUMMARY_WORK:-$D/work}" WATCH_PACKAGES="${SUMMARY_PACKAGES:-$D/packages}" WATCH_CONTENT="$D/content"
"$WATCH/i1-check.sh" "$D/content/$ID.json" | grep -E '^(==|!!)|sentences,' || true
node "$WATCH/build.mjs" "$ID"
node "$WATCH/validate.mjs" "$WATCH_PACKAGES/$ID"
