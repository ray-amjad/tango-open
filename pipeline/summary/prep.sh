#!/usr/bin/env bash
# usage: prep.sh <source_youtube_id> <your-summary.mp4> [--crop auto|none|W:H:X:Y] [--thumb-at S] [--source-lang en|ja]
#
# Turns your narrated Japanese summary of a source video into the work dir that
# ../watch/build.mjs reads, for a kind=summary 見る package (docs/MCP.md, "見る"). Then write content/<id>.json and run
# ./build.sh <id>. See README.md.
#
#  1. video.mp4: crops off the burned-in caption band (the Tango player draws its own captions from the transcript),
#     scales to 1280x720, H.264 (yuv420p) + AAC 128k, +faststart. --crop auto keeps the top 16:9 of a taller frame
#     (e.g. 1920x1240 = 1920x1080 slides + a caption band underneath); a 16:9 input is only scaled.
#  2. thumb.jpg: a frame at --thumb-at (default 12% in), 1280x720.  audio.mp3: mono 64k for transcription.
#  3. meta.json: duration, source_title + source_channel from YouTube oEmbed, source_lang (default en).
#  4. ../watch/transcribe.mjs (AssemblyAI), cues.mjs (sentence cues), stats.mjs
#     (coverage by the learner's known words: run ../watch/known.sh first).
#
# Work dirs: $SUMMARY_WORK (default work/ here, gitignored)/<id>.
set -euo pipefail
D="$(cd "$(dirname "$0")" && pwd)"; WATCH="$D/../watch"
ID="$1"; IN="$2"; shift 2
CROP=auto; THUMB_AT=""; SRC_LANG=en
while [ $# -gt 0 ]; do case "$1" in
  --crop) CROP="$2"; shift 2 ;; --thumb-at) THUMB_AT="$2"; shift 2 ;; --source-lang) SRC_LANG="$2"; shift 2 ;;
  *) echo "unknown arg $1" >&2; exit 2 ;; esac; done
W="${SUMMARY_WORK:-$D/work}/$ID"; mkdir -p "$W"

IFS=x read -r IW IH < <(ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0:s=x "$IN")
DUR=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$IN")
if [ "$CROP" = auto ]; then
  CH=$(( IW * 9 / 16 )); CH=$(( CH - CH % 2 ))
  if [ "$IH" -gt $(( CH + 8 )) ]; then CROP="$IW:$CH:0:0"; else CROP=none; fi
fi
VF="scale=1280:720:flags=lanczos,setsar=1,format=yuv420p"
[ "$CROP" != none ] && VF="crop=$CROP,$VF"
echo "input ${IW}x${IH} ${DUR}s, crop: $CROP"
if [ ! -f "$W/video.mp4" ] || [ "$IN" -nt "$W/video.mp4" ]; then
  ffmpeg -nostdin -y -loglevel error -i "$IN" -vf "$VF" -c:v libx264 -preset medium -crf 22 -profile:v high \
    -r 30 -g 120 -c:a aac -b:a 128k -ac 2 -ar 44100 -movflags +faststart "$W/video.mp4"
fi
[ -n "$THUMB_AT" ] || THUMB_AT=$(awk -v d="$DUR" 'BEGIN{printf "%.2f", d*0.12}')
ffmpeg -nostdin -y -loglevel error -ss "$THUMB_AT" -i "$W/video.mp4" -frames:v 1 -q:v 3 "$W/thumb.jpg"
[ -f "$W/audio.mp3" ] || ffmpeg -nostdin -y -loglevel error -i "$W/video.mp4" -vn -ac 1 -ar 16000 -b:a 64k "$W/audio.mp3"

OE=$(curl -sf "https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=$ID&format=json" || echo '{}')
VDUR=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$W/video.mp4")
jq -n --arg id "$ID" --argjson oe "$OE" --arg d "$VDUR" --arg sl "$SRC_LANG" --arg crop "$CROP" --arg src "$IN" \
  '{youtube_id:$id, kind:"summary", title:null, channel:"Tango summary", duration_s:($d|tonumber|.*100|round/100),
    source_lang:$sl, source_title:($oe.title // null), source_channel:($oe.author_name // null), crop:$crop, input:$src}' > "$W/meta.json"
cat "$W/meta.json"

node "$WATCH/transcribe.mjs" "$W" --lang ja
node "$WATCH/cues.mjs" "$W"
node "$WATCH/stats.mjs" "$W"
echo "next: check $W/thumb.jpg and a frame for the crop, read $W/transcript.txt + unknown.txt, write $D/content/$ID.json, then $D/build.sh $ID"
