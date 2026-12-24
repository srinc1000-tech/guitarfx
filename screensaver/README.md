# Screensaver videos

The Loboto-Tone app checks `list.json` when its hologram screensaver starts, downloads new videos over any connection and plays the newest first. No app build is needed.

To add one:

1. Look at the video first: landscape, black background, nothing cut off.
2. `git fetch` and work from the latest `main`.
3. Run `screensaver/add.sh <video file> <new-short-name>`. It shrinks the video and puts it first in `list.json`. Never reuse a name: phones keep the file they already have.
4. Commit only this folder and push to `main`.
5. After a minute or two, check https://srinc1000-tech.github.io/guitarfx/screensaver/list.json

To remove one, delete its file and its entry in `list.json`. Each phone keeps up to 200 MB, newest first.
