#!/usr/bin/env bash
# usage: cut-media.sh <video.mp4> <start_s> <end_s> <out_base> [frame_s]
#   -> <out_base>.mp3 (the line's audio, mono 128k, 0.1 s fades) and <out_base>.webp (a 640 px frame at frame_s, default mid-clip)
set -euo pipefail
V="$1"; S="$2"; E="$3"; O="$4"
D=$(awk -v s="$S" -v e="$E" 'BEGIN{printf "%.3f", e-s}')
F="${5:-$(awk -v s="$S" -v d="$D" 'BEGIN{printf "%.3f", s+d/2}')}"
FO=$(awk -v d="$D" 'BEGIN{x=d-0.12; if(x<0)x=0; printf "%.3f", x}')
ffmpeg -nostdin -y -loglevel error -ss "$S" -t "$D" -i "$V" -vn -ac 1 -ar 44100 -b:a 128k \
  -af "afade=t=in:d=0.05,afade=t=out:st=$FO:d=0.12" "$O.mp3"
ffmpeg -nostdin -y -loglevel error -ss "$F" -i "$V" -frames:v 1 -vf "scale=640:-2" -c:v libwebp -quality 78 "$O.webp"
