#!/usr/bin/env python3
"""Daily screensaver videos. Run by .github/workflows/daily-video.yml:
  screensaver/daily.py check VIDEO        say whether a video is fit to publish
  screensaver/daily.py take INBOX_REPO    publish the oldest new video in INBOX_REPO/inbox, then tidy up
What happened to each video is kept in daily-log.json, newest first."""
import datetime, hashlib, json, os, re, subprocess, sys
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
LIST, LOG = os.path.join(HERE, 'list.json'), os.path.join(HERE, 'daily-log.json')
KEEP = 195e6          # phones keep 200 MB, so stay just under it
W, H, FPS = 640, 360, 12


def probe(path):
    out = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration',
                          '-of', 'json', path], capture_output=True, text=True, timeout=60)
    try:
        d = json.loads(out.stdout); s = d['streams'][0]
        return int(s['width']), int(s['height']), float(d['format']['duration'])
    except (ValueError, KeyError, IndexError):
        return None


def longest(flags):
    best = run = 0
    for f in flags:
        run = run + 1 if f else 0
        best = max(best, run)
    return best / FPS


def check(path):
    """Reasons not to publish; an empty list means it is fine."""
    if os.path.getsize(path) > 100e6: return ['the file is over 100 MB']
    p = probe(path)
    if not p: return ['the file is not a readable video']
    w, h, dur = p
    if abs(w / h - 16 / 9) > 0.02: return [f'it is {w}x{h}, but it must be 16:9 landscape']
    if w < 1280: return [f'it is {w}x{h}, but it must be at least 1280x720']
    if not 20 <= dur <= 180: return [f'it is {dur:.0f} seconds long, but it must be 20 to 180']
    size = W * H * 3 // 2
    ff = subprocess.Popen(['ffmpeg', '-v', 'error', '-i', path, '-an', '-vf', f'fps={FPS},scale={W}:{H}:flags=area,format=yuv420p',
                           '-f', 'rawvideo', '-'], stdout=subprocess.PIPE, bufsize=size)
    top, bottom, corners, lit, umin, vmin = [], [], [], [], 255, 255
    while True:
        d = ff.stdout.read(size)
        if len(d) < size: break
        f = np.frombuffer(d, np.uint8); y = f[:W * H].reshape(H, W)
        u, v = f[W * H:W * H * 5 // 4], f[W * H * 5 // 4:]
        top.append(int((y[0] > 60).sum()) >= 4); bottom.append(int((y[-1] > 60).sum()) >= 4)
        corners.append(max(c.mean() for c in (y[:12, :12], y[:12, -12:], y[-12:, :12], y[-12:, -12:])))
        lit.append(float((y > 60).mean()))
        umin, vmin = min(umin, int(np.percentile(u, .5))), min(vmin, int(np.percentile(v, .5)))
    ff.wait()
    if len(lit) < dur * FPS * .9: return ['the video is damaged and stops early']
    bad = []
    if np.percentile(corners, 90) > 24: bad.append('the background is not black')
    if np.mean(lit) < .01: bad.append('it is almost entirely black')
    for name, flags in (('top', top), ('bottom', bottom)):
        if longest(flags) >= 1: bad.append(f'something is cut off by the {name} of the frame, first at about {flags.index(True) / FPS:.0f} seconds')
    if umin > 120 and vmin > 120: bad.append('greens, golds and teals are missing (blend clips in RGB, not YUV)')
    return bad


def load(path, empty):
    return json.load(open(path)) if os.path.exists(path) else empty


def save(path, data):
    with open(path, 'w') as f: json.dump(data, f, indent=2); f.write('\n')


def take(inbox):
    log = load(LOG, {'videos': []}); seen = {v['sha256'] for v in log['videos']}
    folder = os.path.join(inbox, 'inbox')
    names = sorted(n for n in os.listdir(folder) if n.lower().endswith('.mp4')) if os.path.isdir(folder) else []
    today, rejected = str(datetime.date.today()), 0
    for n in names:
        src = os.path.join(folder, n)
        if os.path.islink(src) or not os.path.isfile(src): continue
        sha = hashlib.sha256(open(src, 'rb').read()).hexdigest()
        if sha in seen: continue
        label = re.sub(r'[^A-Za-z0-9]+', '-', n[:-4]).strip('-').lower()[:50] or 'video'
        problems = check(os.path.abspath(src)); entry = {'name': label, 'sha256': sha, 'checked': today}
        if problems:
            print(f'Rejected {label}: ' + '; '.join(problems)); rejected += 1
            log['videos'].insert(0, {**entry, 'published': False, 'problems': problems}); continue
        name = f'daily-{label}-{sha[:6]}'
        subprocess.run([os.path.join(HERE, 'add.sh'), os.path.abspath(src), name], check=True, stdout=subprocess.DEVNULL)
        log['videos'].insert(0, {**entry, 'published': True, 'file': name + '.mp4'})
        print(f'Published {name}.mp4'); break          # one a day
    else:
        print('No new video to publish.')
    tidy(); save(LOG, log)
    if os.environ.get('GITHUB_OUTPUT'):
        with open(os.environ['GITHUB_OUTPUT'], 'a') as f: f.write(f'rejected={rejected}\n')


def tidy():
    """Drop the oldest daily videos once the list outgrows what a phone keeps. Hand-picked videos always stay."""
    l = load(LIST, {'videos': []}); vids = l['videos']; changed = False
    while sum(v['size'] for v in vids) > KEEP:
        old = [v for v in vids if v['file'].startswith('daily-')]
        if len(old) < 2: break
        vids.remove(old[-1]); os.remove(os.path.join(HERE, old[-1]['file'])); changed = True
        print('Removed ' + old[-1]['file'])
    if changed: json.dump(l, open(LIST, 'w'), indent=2)


if __name__ == '__main__':
    if len(sys.argv) == 3 and sys.argv[1] == 'check':
        problems = check(sys.argv[2]); print('\n'.join(problems) or 'OK'); sys.exit(bool(problems))
    elif len(sys.argv) == 3 and sys.argv[1] == 'take': take(sys.argv[2])
    else: sys.exit(__doc__)
