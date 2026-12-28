#!/usr/bin/env python3
"""Make every creature in a hologram video stay twice as long.
Each clip is lengthened by jumping back to an earlier moment with nearly the same pose and movement; a short
optical-flow morph hides the join. The blends from one creature to the next stay as they are.
  dwell.py plan IN            print the joins and how good they are
  dwell.py make IN OUT        write the longer video (visually lossless; add.sh shrinks it)"""
import subprocess, sys, json, numpy as np, cv2
W, H = 1280, 720
M = 12           # frames in a morph
K = 10           # frames to slow down before turning round, and to speed up again
RUN = 34         # frames between two jumps at least
def read(p, w, h, pix='bgr24', n=3):
    b = subprocess.run(['ffmpeg', '-v', 'error', '-i', p, '-vf', f'scale={w}:{h}:flags=area', '-pix_fmt', pix, '-f', 'rawvideo', '-'], capture_output=True).stdout
    return np.frombuffer(b, np.uint8).reshape(-1, h, w, n)
def cuts(s, hard=False):
    g = s.astype(np.float32).mean(3); d = np.abs(g[12:] - g[:-12]).mean((1, 2)); med = np.median(d)
    pk = [i + 6 for i in range(len(d)) if d[i] == d[max(0, i - 40):i + 41].max() and d[i] > med * 1.7]
    # a blend is where the middle looks like the mean of the two ends, not like either
    out = []
    for c in range(100, len(g) - 60):
        a, b, m = g[c - 8], g[c + 8], g[c]; e = np.abs(a - b).mean()
        if e > 1: out.append((np.abs((a + b) / 2 - m).mean() / e, c))
    return pk, med
def plan(s, a, b, want):
    """Frames a..b are one creature alone. Returns the frame order: [(start, end), ...] with a morph between runs."""
    f = np.stack([cv2.GaussianBlur(x, (0, 0), 1.2) for x in s[a:b]]).astype(np.float32).reshape(b - a, -1); n = b - a
    q = (f * f).sum(1); D = np.sqrt(np.maximum(q[:, None] + q[None] - 2 * f @ f.T, 0) / f.shape[1])
    # cost of showing j..j+M while turning into i..i+M
    C = np.full((n, n), 1e9)
    for j in range(M, n - M):
        for i in range(0, j - 30):
            C[j, i] = np.mean([D[j + t, i + t] for t in range(-2 if i >= 2 else 0, M + 1, 2)])
    lit = np.sqrt((f ** 2).mean()); C = C / lit
    T = n + want + 50; INF = 1e9
    # best[t][x]: cheapest way to be at frame x after t frames, having just finished a morph into x
    best = {(0, 0): (0, None)}; arr = [dict() for _ in range(T + 1)]; arr[0][0] = (0., None)
    for t in range(T):
        for x, (c, _) in list(arr[t].items()):
            for j in range(x + RUN, n - M):
                t2 = t + (j - x) + M
                if t2 >= T: break
                k = C[j, :max(0, j - 30)]
                if len(k) == 0: continue
                for i in np.argpartition(k, min(3, len(k) - 1))[:3]:
                    i = int(i)
                    if i + M > n - RUN: continue
                    c2 = c + (k[i] / .1) ** 2 + .35; y = i + M; o = arr[t2].get(y)
                    if o is None or c2 < o[0]: arr[t2][y] = (c2, (t, x, j, i))
    end = None
    for t in range(T):
        for x, (c, p) in arr[t].items():
            tot = t + n - x
            if p is None: continue
            d = tot - n - want; c = c + (d / 10) ** 2 * (.8 if d < 0 else .15)
            if end is None or c < end[0]: end = (c, t, x)
    seq = []; _, t, x = end; tail = (x, n)
    while arr[t][x][1]:
        pt, px, j, i = arr[t][x][1]; seq.append((px, j, i, float(C[j, i]))); t, x = pt, px
    return [(a + p, a + j, a + i, c) for p, j, i, c in seq[::-1]], (a + tail[0], a + n)
def swing(s, a, b, want):
    """For animals that sway or hover rather than walk: forward, gently back for a while, and forward again."""
    f = s[a:b].astype(np.float32); v = np.abs(f[1:] - f[:-1]).mean((1, 2, 3)); v = np.convolve(np.pad(v, 4, 'edge'), np.ones(9) / 9, 'valid'); n = b - a
    back = want / 2 - K * 1.0; best = None      # each turn also costs K frames of slowing down
    for e in range(int(n * .6), n - 2):
        st = e - back
        if st < 2: continue
        c = v[min(e, n - 2)] + v[int(st)]
        if best is None or c < best[0]: best = (c, e, st)
    _, e, st = best; pos = []; p = 0.; 
    while p < e - K / 2: pos.append(p); p += 1
    p = e - K / 2; pos += [p + t - t * t / (2 * K) for t in range(2 * K)]; p = e - K / 2
    while p > st + K / 2: pos.append(p); p -= 1
    p = pos[-1] - 1; pos += [p - t + t * t / (2 * K) for t in range(2 * K)]
    while p < n - .5: pos.append(p); p += 1
    return [a + min(x, n - 1) for x in pos]
def slow(a, b, want):
    """For one that walks but never repeats a pose: every frame once, with new frames in between, easing in and out of the slower pace."""
    n = b - a; lo, hi = .05, 1.
    for _ in range(40):
        v = (lo + hi) / 2; pos = []; p = 0.
        while p < n - 1:
            pos.append(p); e = min(1, min(p, n - 1 - p) / 10); p += 1 + (v - 1) * e * e * (3 - 2 * e)
        lo, hi = (v, hi) if len(pos) > n + want else (lo, v)
    return [a + x for x in pos]
if __name__ == '__main__':
    src = sys.argv[2]; s = read(src, 240, 135)
    # 163w,320,...: the middle of each blend into the next creature; w after a number: that creature walks (loops through repeated poses); s: it walks but never repeats a pose (slowed down with in-between frames). "end" names the last one.
    make = sys.argv[1] == 'make'; items = sys.argv[4 if make else 3].split(','); hard = 'hard' in sys.argv
    walk = [x.endswith('w') for x in items]; slower = [x.endswith('s') for x in items]; B = [int(x.rstrip('ws')) for x in items[:-1]]; G = 0 if hard else 7
    B = [-G] + B + [len(s) + G]; order = []          # order: ('f', frame) or ('m', j, i, w), one per output frame
    joins = []; note = []
    for k in range(len(B) - 1):
        a, b = B[k] + G, B[k + 1] - G; want = B[k + 1] - B[k] - (G if k in (0, len(B) - 2) else 0)
        if k and not hard: order += [('f', f) for f in range(B[k] - G, B[k] + G)]
        n0 = len(order); note.append(n0)
        if slower[k]:
            for p in slow(a, b, want):
                f = int(p); w = p - f; order.append(('f', f) if w < .02 or f + 1 >= b else ('m', f, f + 1, w))
            print(k, f'{(b - a) / 24:.1f}s -> {(len(order) - n0) / 24:.1f}s slow'); continue
        seq, tail = plan(s, a, b, want); worst = max([c for *_, c in seq] or [9]); tot = sum(j - x + M for x, j, i, c in seq) + tail[1] - tail[0]
        if walk[k] or (worst < .14 and tot > 1.8 * (b - a)):
            for x, j, i, c in seq:
                order += [('f', f) for f in range(x, j)]; joins.append((len(order), round(c, 2), k))
                order += [('m', j + m, i + m, (lambda w: w * w * (3 - 2 * w))((m + 1) / (M + 1))) for m in range(M)]
            order += [('f', f) for f in range(*tail)]; how = 'loop ' + ' '.join(f'{j}>{i}({c:.2f})' for x, j, i, c in seq)
        else:
            how = 'swing'
            for p in swing(s, a, b, want):
                f = int(p); w = p - f; order.append(('f', f) if w < .02 or f + 1 >= b else ('m', f, f + 1, w))
        print(k, f'{(b - a) / 24:.1f}s -> {(len(order) - n0) / 24:.1f}s', how, flush=True)
    print('total', len(order) / 24)
    if make:
        raw = sys.argv[3] + '.raw'      # full-size frames stay on disk: a minute is over 4 GB
        subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', src, '-vf', f'scale={W}:{H}:flags=lanczos', '-pix_fmt', 'bgr24', '-f', 'rawvideo', raw], check=True)
        full = np.memmap(raw, np.uint8, 'r').reshape(-1, H, W, 3); out = subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{W}x{H}', '-r', '24', '-i', '-', '-c:v', 'libx264', '-crf', '12', '-preset', 'fast', '-pix_fmt', 'yuv420p', sys.argv[3]], stdin=subprocess.PIPE)
        dis = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_MEDIUM); gx, gy = np.meshgrid(np.arange(W, dtype=np.float32), np.arange(H, dtype=np.float32))
        def flow(p, q, fine):
            if fine: return cv2.GaussianBlur(dis.calc(cv2.cvtColor(p, cv2.COLOR_BGR2GRAY), cv2.cvtColor(q, cv2.COLOR_BGR2GRAY), None), (0, 0), 2)
            z = lambda x: cv2.resize(cv2.cvtColor(x, cv2.COLOR_BGR2GRAY), (W // 2, H // 2), interpolation=cv2.INTER_AREA)
            return cv2.resize(cv2.GaussianBlur(dis.calc(z(p), z(q), None), (0, 0), 3), (W, H)) * 2
        def morph(p, q, w, fine=False):
            f, g = flow(p, q, fine), flow(q, p, fine)
            P = cv2.remap(p, gx - w * f[..., 0], gy - w * f[..., 1], cv2.INTER_LINEAR); Q = cv2.remap(q, gx - (1 - w) * g[..., 0], gy - (1 - w) * g[..., 1], cv2.INTER_LINEAR)
            return cv2.addWeighted(P, 1 - w, Q, w, 0)
        for o in order:
            f = full[o[1]] if o[0] == 'f' else morph(full[o[1]], full[o[2]], o[3], o[2] == o[1] + 1)
            out.stdin.write(cv2.cvtColor(f, cv2.COLOR_BGR2RGB).tobytes())
        out.stdin.close(); out.wait(); __import__('os').remove(raw); json.dump({'joins': joins, 'starts': note, 'order': order}, open(sys.argv[3] + '.json', 'w'))
