#!/usr/bin/env bash
# usage: verify-cards.sh <package-dir>
# Transcribes every card clip again and prints its length, what the clip says and the card's sentence, so you can see a
# clipped start or end. Output: work/<id>/card-check.txt (in $WATCH_WORK when set). Each clip is a tiny paid job.
set -euo pipefail
P="$(cd "$1" && pwd)"; ID="$(basename "$P")"
D="$(cd "$(dirname "$0")" && pwd)"; OUT="${WATCH_WORK:-$D/work}/$ID/card-check"; mkdir -p "$OUT"
jq -r '.cards[] | [.audio_file, (.sentence | gsub("<[^>]+>"; ""))] | @tsv' "$P/package.json" > "$OUT/list.tsv"
cut -f1 "$OUT/list.tsv" | xargs -P 6 -I{} sh -c '
  f="$1"; o="$2/${f%.mp3}.txt"
  if [ -s "$o" ] && [ "$o" -nt "$3/media/$f" ]; then exit 0; fi
  node "$4/transcribe.mjs" --text "$3/media/$f" > "$o.new" && mv "$o.new" "$o" || { rm -f "$o.new" "$o"; exit 1; }
' _ {} "$OUT" "$P" "$D" || echo "some clips could not be transcribed: run this again" >&2
while IFS=$'\t' read -r f s; do
  d=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$P/media/$f")
  printf '%s %5.1fs\n  heard: %s\n  card:  %s\n' "$f" "$d" "$(cat "$OUT/${f%.mp3}.txt" 2>/dev/null || echo '(not transcribed)')" "$s"
done < "$OUT/list.tsv" | tee "$OUT/../card-check.txt"
