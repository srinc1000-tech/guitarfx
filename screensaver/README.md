# Screensaver videos

The Loboto-Tone app checks `list.json` when its hologram screensaver starts, downloads new videos over any connection and plays the newest first. No app build is needed.

To add one:

1. Look at the video first: landscape, black background, nothing cut off.
2. `git fetch` and work from the latest `main`.
3. Run `screensaver/add.sh <video file> <new-short-name>`. It shrinks the video and puts it first in `list.json`. Never reuse a name: phones keep the file they already have.
4. Commit only this folder and push to `main`.
5. After a minute or two, check https://srinc1000-tech.github.io/guitarfx/screensaver/list.json

To remove one, delete its file and its entry in `list.json`. Each phone keeps up to 400 MB, newest first, or less when it is short of space.

## Daily videos from Grok

Grok Bot puts one video a day in `inbox/` of the public repo `loboto-videos`. The workflow `daily-video.yml` runs twice a day: `daily.py` checks the next new video (shape, length, black background, nothing cut off at the top or bottom, no missing colours), then adds it with `add.sh` as `daily-<name>-<id>.mp4`. Results and reasons for rejection go in `daily-log.json`.

When the list passes 395 MB, the oldest `daily-` videos are removed. Videos added by hand always stay.

To stop it, disable the "Daily screensaver video" workflow on the repo's Actions tab.

## Making each creature stay longer

`dwell.py make IN OUT 163,320w,477,...,end` doubles the time each creature is on screen. The numbers are the frames in the middle of each blend to the next creature; `w` marks one that walks (it loops through repeated poses instead of swaying back and forth). Then run `add.sh` on the result. `s` marks a walker that never repeats a pose: it is slowed down with in-between frames.
