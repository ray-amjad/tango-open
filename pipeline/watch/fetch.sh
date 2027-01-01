#!/usr/bin/env bash
# usage: fetch.sh <youtube_id> [workdir]   -> <workdir>/<id>/{video.mp4,thumb.jpg,meta.json,audio.mp3}
# Plain yt-dlp on your own computer. Having the right to download a video, and keeping to YouTube's terms, is up to you.
set -euo pipefail
ID="$1"; W="${2:-$(cd "$(dirname "$0")" && pwd)/work}/$ID"; mkdir -p "$W"
command -v yt-dlp >/dev/null || { echo "yt-dlp is not installed (RUNBOOK.md, Setup)" >&2; exit 1; }
yt-dlp --js-runtimes node --no-playlist \
  -f 'bv*[height<=720][vcodec^=avc1]+ba[acodec^=mp4a]/b[height<=720][vcodec^=avc1][acodec^=mp4a]/bv*[height<=720]+ba/b[height<=720]' \
  --merge-output-format mp4 --write-thumbnail --convert-thumbnails jpg \
  --write-info-json -o "$W/src.%(ext)s" "https://www.youtube.com/watch?v=$ID"

# Re-encode only if not H.264/AAC; always remux with faststart.
V=$(ffprobe -v error -select_streams v:0 -show_entries stream=codec_name -of csv=p=0 "$W/src.mp4")
A=$(ffprobe -v error -select_streams a:0 -show_entries stream=codec_name -of csv=p=0 "$W/src.mp4")
if [ "$V" = h264 ] && [ "$A" = aac ]; then
  ffmpeg -nostdin -y -loglevel error -i "$W/src.mp4" -c copy -movflags +faststart "$W/video.mp4"
else
  ffmpeg -nostdin -y -loglevel error -i "$W/src.mp4" -vf "scale=-2:'min(720,ih)'" -c:v libx264 -preset veryfast -crf 23 -pix_fmt yuv420p -c:a aac -b:a 128k -movflags +faststart "$W/video.mp4"
fi
rm -f "$W/src.mp4"
ffmpeg -nostdin -y -loglevel error -i "$W/src.jpg" -vf "scale='min(1280,iw)':-2" "$W/thumb.jpg"
# Mono 16 kHz audio for transcription.
ffmpeg -nostdin -y -loglevel error -i "$W/video.mp4" -vn -ac 1 -ar 16000 -b:a 64k "$W/audio.mp3"
jq '{youtube_id:.id,title,channel,duration_s:.duration,upload_date,height,vcodec,acodec}' "$W/src.info.json" > "$W/meta.json"
cat "$W/meta.json"
