#!/bin/bash
# Copies the player page and the built-in video into the Android app.
set -e
cd "$(dirname "$0")"; W=android/app/src/main/assets/www; mkdir -p $W
cp index.html graph.css graph.js manifest.webmanifest michroma.woff2 icon-192.png apple-touch-icon.png ../screensaver.mp4 $W/
