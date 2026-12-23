#!/bin/bash
# Add a screensaver video: screensaver/add.sh my-video.mp4 short-name   (then commit and push)
# Shrinks it to 720p without sound and puts it first in list.json. Always use a new name: phones keep the old one.
set -e; cd "$(dirname "$0")"; out="$2.mp4"
[[ "$2" =~ ^[A-Za-z0-9_-]+$ ]] || { echo "bad name"; exit 1; }
[ ! -e "$out" ] || { echo "$out already exists"; exit 1; }
ffmpeg -v error -i "$1" -an -vf "scale=1280:720:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos,format=yuv420p" -c:v libx264 -profile:v high -preset slow -crf 25 -maxrate 1600k -bufsize 3200k -movflags +faststart "$out"
python3 - "$out" <<'PY'
import json,os,sys,datetime
f=sys.argv[1]; l=json.load(open('list.json')) if os.path.exists('list.json') else {'videos':[]}
l['videos'].insert(0,{'file':f,'size':os.path.getsize(f),'added':str(datetime.date.today())})
json.dump(l,open('list.json','w'),indent=2)
PY
cat list.json
