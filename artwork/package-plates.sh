#!/bin/sh
# Package the Cycles sequences created by research-plates.py. Run from site root.
set -eu
frames=${1:?Supply the frame directory}
shift
out=source/img/illustrations/kinetic
mkdir -p "$out"
if [ "$#" -eq 0 ]; then set -- gpu cloud agents tokens; fi
for film do
    test -s "$frames/$film/095.png"
    ffmpeg -hide_banner -loglevel error -y -framerate 24 -i "$frames/$film/%03d.png" \
        -an -vf hqdn3d=1.6:1.2:3:2 -c:v libx264 -preset slow -crf 21 -g 18 -pix_fmt yuv420p -movflags +faststart \
        "$out/$film.mp4"
    cwebp -quiet -q 90 "$frames/$film/000.png" -o "$out/$film.webp"
    cwebp -quiet -resize 480 264 -q 86 "$frames/$film/000.png" -o "$out/$film-small.webp"
done
