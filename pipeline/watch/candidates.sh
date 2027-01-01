#!/usr/bin/env bash
# usage: candidates.sh [days=3]   -> work/candidates/{ids.tsv,meta.tsv,*.vtt,ai.tsv} and work/candidates/scores.json (score.mjs)
# 1. New uploads of the channels in channels.json (shape: channels.example.json), minus the ids in done.txt (uploads.mjs).
# 2. Metadata and YouTube captions (ja / ja-orig auto subs) with yt-dlp, no media. Captions are ONLY for this cheap
#    pre-score; the package transcript is always a transcription of the audio.
# 3. Drops: > 45 min, < 3 min, live/upcoming, and any video YouTube labels as AI ("altered or fully generated").
set -euo pipefail
D="$(cd "$(dirname "$0")" && pwd)"; C="$D/work/candidates"
command -v yt-dlp >/dev/null || { echo "yt-dlp is not installed (RUNBOOK.md, Setup)" >&2; exit 1; }
rm -rf "${C:?}"; mkdir -p "$C"
node "$D/uploads.mjs" "${1:-3}" > "$C/ids.tsv"
[ -s "$C/ids.tsv" ] || exit 0
cut -f1 "$C/ids.tsv" | sed 's#^#https://www.youtube.com/watch?v=#' > "$C/urls.txt"
yt-dlp --js-runtimes node --skip-download --ignore-errors --write-subs --write-auto-subs --sub-langs "ja,ja-orig" --sub-format vtt \
  --match-filter "duration <= 2700 & duration >= 180 & !is_live & live_status != is_upcoming" \
  --print-to-file "%(id)s	%(duration)s	%(channel)s	%(title)s" "$C/meta.tsv" \
  -o "$C/%(id)s.%(ext)s" -a "$C/urls.txt" >/dev/null 2>"$C/yt-dlp.err" || true
[ -s "$C/meta.tsv" ] || { echo "no video fits, or yt-dlp failed: see $C/yt-dlp.err" >&2; exit 1; }
: > "$C/ai.tsv"
for id in $(cut -f1 "$C/meta.tsv"); do
  n=$(curl -s --max-time 30 -H "Accept-Language: en" "https://www.youtube.com/watch?v=$id" | grep -c "altered or fully generated" || true)
  printf '%s\t%s\n' "$id" "$n" >> "$C/ai.tsv"
done
node "$D/score.mjs" "$C"
