/* Brain Jar FX — hologram mode for a 45° Pepper's-ghost box.
 * Phone face down over the acrylic -> black screen with a rotating, audio-reactive 3D brain.
 * Phone face up -> back to the pedalboard.
 * Everything is drawn on a 2D canvas with a tiny hand-rolled 3D projection (no libraries). */
'use strict';

const Holo = (() => {
  const S = { v: 3, auto: true, mirror: false, flip: true, size: 1, spin: 0.5, react: 0.7, caption: 'Damn It Jim!', showCaption: true };
  Object.assign(S, (() => { try { return JSON.parse(localStorage.getItem('gfx.holo') || '{}'); } catch { return {}; } })());
  // a 45° reflector flips the image once, so the screen shows it inverted (vertical flip only)
  if (S.v !== 3) { S.v = 3; S.flip = true; S.mirror = false; try { localStorage.setItem('gfx.holo', JSON.stringify(S)); } catch {} }
  const save = () => { try { localStorage.setItem('gfx.holo', JSON.stringify(S)); } catch {} };

  let wrap, canvas, ctx2d, running = false, raf = 0, last = 0, angle = 0;
  let analyser = null, tbuf = null, fbuf = null;
  let level = 0, bass = 0, high = 0, prevLevel = 0, pulseCooldown = 0;
  let showing = false, preview = false, faceDown = false;

  // ------------------------------------------------------------------ brain point cloud
  // cortex (two hemispheres with folds), cerebellum, brain stem
  const P = []; // {x,y,z,r:region 0 cortex 1 cerebellum 2 stem, ph}
  (function build() {
    let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const N = 3200;
    for (let i = 0; i < N; i++) {
      // even-ish sphere sampling
      const u = rnd() * 2 - 1, th = rnd() * Math.PI * 2, s = Math.sqrt(1 - u * u);
      let x = s * Math.cos(th), y = u, z = s * Math.sin(th);
      // gyri / sulci: wrinkled radius
      const fold = Math.sin(11 * x + 4 * Math.sin(7 * z)) * Math.sin(9 * y + 3 * Math.cos(8 * z)) + 0.5 * Math.sin(17 * z + 5 * y);
      const r = 1 + 0.055 * fold;
      x *= 0.74 * r; y *= 0.62 * r; z *= 1.0 * r;
      // flatten the underside, lift the frontal lobe slightly
      if (y < -0.18) y = -0.18 + (y + 0.18) * 0.45;
      y += 0.06 * Math.max(0, z);
      // temporal lobes bulge down at the sides
      if (Math.abs(x) > 0.45 && y < 0 && z > -0.3 && z < 0.5) y -= 0.08;
      // longitudinal fissure: split the hemispheres
      const side = x >= 0 ? 1 : -1;
      x += side * 0.05;
      if (Math.abs(x) < 0.12 && y > 0) y -= (0.12 - Math.abs(x)) * 1.6;
      P.push({ x, y, z, r: 0, ph: rnd() * 6.28 });
    }
    for (let i = 0; i < 520; i++) { // cerebellum: striped ellipsoid at the back-bottom
      const u = rnd() * 2 - 1, th = rnd() * Math.PI * 2, s = Math.sqrt(1 - u * u);
      const stripes = 1 + 0.06 * Math.sin(u * 28);
      P.push({ x: s * Math.cos(th) * 0.46 * stripes, y: -0.36 + u * 0.2 * stripes, z: -0.62 + s * Math.sin(th) * 0.3, r: 1, ph: rnd() * 6.28 });
    }
    for (let i = 0; i < 220; i++) { // brain stem
      const t = rnd(), a = rnd() * 6.28, rad = 0.11 - 0.03 * t;
      P.push({ x: Math.cos(a) * rad, y: -0.3 - t * 0.62, z: -0.2 - t * 0.12 + Math.sin(a) * rad, r: 2, ph: rnd() * 6.28 });
    }
  })();
  const fire = new Float32Array(P.length); // per-point firing brightness
  const pulses = []; // {o: index of origin point, t: age in s}

  // ------------------------------------------------------------------ setup
  function init() {
    wrap = document.getElementById('holo');
    canvas = document.getElementById('holoCanvas');
    ctx2d = canvas.getContext('2d', { alpha: false });
    wrap.addEventListener('click', () => { if (preview) setPreview(false); });
    window.addEventListener('resize', resize);
    window.addEventListener('devicemotion', onMotion);
    applyTransform();
  }
  function attachAudio(ctx, sourceNode) {
    analyser = ctx.createAnalyser(); analyser.fftSize = 2048; analyser.smoothingTimeConstant = 0.6;
    sourceNode.connect(analyser);
    tbuf = new Float32Array(analyser.fftSize); fbuf = new Uint8Array(analyser.frequencyBinCount);
  }
  function resize() {
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(innerWidth * dpr); canvas.height = Math.round(innerHeight * dpr);
  }
  function applyTransform() { if (canvas) canvas.style.transform = `scale(${S.mirror ? -1 : 1}, ${S.flip ? -1 : 1})`; }

  // ------------------------------------------------------------------ face-down detection
  // Android Chrome: accelerationIncludingGravity.z is about +9.8 face up, -9.8 face down.
  let zs = 9.8, downSince = 0, upSince = 0;
  function onMotion(e) {
    const g = e.accelerationIncludingGravity; if (!g || g.z == null) return;
    zs = zs * 0.8 + g.z * 0.2;
    const now = performance.now();
    if (zs < -7) { upSince = 0; if (!downSince) downSince = now; if (!faceDown && now - downSince > 400) { faceDown = true; update(); } }
    else if (zs > -4) { downSince = 0; if (!upSince) upSince = now; if (faceDown && now - upSince > 300) { faceDown = false; update(); } }
  }
  function update() {
    const want = preview || (S.auto && faceDown);
    if (want === showing) return;
    showing = want;
    wrap.hidden = !want;
    if (want) { resize(); start(); } else stop();
  }
  function setPreview(on) { preview = on; update(); }

  // ------------------------------------------------------------------ render loop
  function start() { if (running) return; running = true; last = performance.now(); raf = requestAnimationFrame(frame); }
  function stop() { running = false; cancelAnimationFrame(raf); }

  function readAudio(dt) {
    if (!analyser) { level *= 0.95; return; }
    analyser.getFloatTimeDomainData(tbuf);
    let sum = 0; for (let i = 0; i < tbuf.length; i++) sum += tbuf[i] * tbuf[i];
    const rms = Math.sqrt(sum / tbuf.length);
    const target = Math.min(1, rms * 4 * (0.4 + S.react * 1.6));
    level += (target - level) * (target > level ? 0.5 : 0.06);
    analyser.getByteFrequencyData(fbuf);
    const binHz = analyser.context.sampleRate / analyser.fftSize;
    const band = (lo, hi) => { let s = 0, n = 0; for (let i = Math.floor(lo / binHz); i <= Math.ceil(hi / binHz) && i < fbuf.length; i++) { s += fbuf[i]; n++; } return n ? s / n / 255 : 0; };
    const b = band(60, 250), h = band(2500, 8000);
    bass += (b - bass) * (b > bass ? 0.4 : 0.08);
    high += (h - high) * (h > high ? 0.4 : 0.1);
    // picked-note transient -> neural firing wave
    pulseCooldown -= dt;
    if (level > 0.06 && level > prevLevel * 1.35 + 0.02 && pulseCooldown <= 0) {
      pulses.push({ o: (Math.random() * 3200) | 0, t: 0, s: 0.6 + level });
      if (pulses.length > 6) pulses.shift();
      pulseCooldown = 0.09;
    }
    prevLevel = prevLevel * 0.8 + level * 0.2;
  }

  const BUCKETS = 7;
  const baseCol = (a) => `rgba(52,240,200,${a})`, fireCol = (a) => `rgba(255,120,190,${a})`, coreCol = (a) => `rgba(170,220,255,${a})`;
  const bx = Array.from({ length: BUCKETS * 3 }, () => []);

  function frame(t) {
    if (!running) return;
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.05, (t - last) / 1000); last = t;
    readAudio(dt);

    const W = canvas.width, H = canvas.height, cx = W / 2;
    const cap = S.showCaption && S.caption.trim();
    const capH = cap ? H * 0.16 : 0;              // band reserved for the caption
    const avail = H - capH;                         // brain spans about +0.8 .. -0.95 units vertically
    const base = Math.min(avail / 1.85, W / 2.15);  // as big as fits on screen
    const scale = base * S.size * (1 + 0.08 * bass * S.react + 0.03 * level);
    const cy = avail * 0.46;
    angle += dt * (0.25 + S.spin * 1.4) * (1 + level * 0.8);
    const ca = Math.cos(angle), sa = Math.sin(angle);
    const tilt = 0.32 + 0.05 * Math.sin(t / 1700), ct = Math.cos(tilt), st = Math.sin(tilt);

    const g = ctx2d;
    g.globalCompositeOperation = 'source-over';
    g.fillStyle = '#000'; g.fillRect(0, 0, W, H);

    // glow halo behind the brain
    g.globalCompositeOperation = 'lighter';
    const halo = g.createRadialGradient(cx, cy, scale * 0.1, cx, cy, scale * 1.5);
    halo.addColorStop(0, `rgba(52,240,200,${0.08 + 0.22 * level})`);
    halo.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = halo; g.fillRect(cx - scale * 1.6, cy - scale * 1.6, scale * 3.2, scale * 3.2);

    // pedestal rings under the brain
    const ry = cy + base * S.size * 0.97;
    for (let k = 0; k < 3; k++) {
      const rr = scale * (0.42 + k * 0.14) * (1 + 0.06 * level);
      g.strokeStyle = `rgba(52,240,200,${(0.35 - k * 0.09) * (0.5 + level)})`;
      g.lineWidth = Math.max(1, W / 700);
      g.beginPath(); g.ellipse(cx, ry, rr, rr * 0.16, 0, 0, Math.PI * 2); g.stroke();
    }
    // rotating ticks on the pedestal
    g.fillStyle = `rgba(255,111,174,${0.4 + 0.6 * level})`;
    for (let k = 0; k < 24; k++) {
      const a = angle * 0.6 + (k / 24) * Math.PI * 2, rr = scale * 0.56;
      const px = cx + Math.cos(a) * rr, py = ry + Math.sin(a) * rr * 0.16;
      const sz = Math.max(2, W / 500) * (Math.sin(a) > 0 ? 1.2 : 0.7);
      g.fillRect(px - sz / 2, py - sz / 2, sz, sz);
    }

    // firing waves
    for (let i = pulses.length - 1; i >= 0; i--) { pulses[i].t += dt; if (pulses[i].t > 1.2) pulses.splice(i, 1); }
    for (let i = 0; i < fire.length; i++) fire[i] *= 0.9;
    for (const pu of pulses) {
      const o = P[pu.o], rad = pu.t * 2.2, amp = pu.s * (1 - pu.t / 1.2) * (0.5 + S.react);
      for (let i = 0; i < P.length; i++) {
        const p = P[i], dx = p.x - o.x, dy = p.y - o.y, dz = p.z - o.z;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz) - rad;
        if (d > -0.12 && d < 0.12) fire[i] = Math.max(fire[i], amp * (1 - Math.abs(d) / 0.12));
      }
    }

    // project and bucket points
    for (const b of bx) b.length = 0;
    const tw = t / 1000, sparkle = high * S.react;
    const ptSize = Math.max(1.5, W / 520);
    for (let i = 0; i < P.length; i++) {
      const p = P[i];
      // rotate around vertical axis, then tilt toward the viewer
      const x1 = p.x * ca + p.z * sa, z1 = -p.x * sa + p.z * ca;
      const y2 = p.y * ct - z1 * st, z2 = p.y * st + z1 * ct;
      const f = 3 / (3 + z2);
      const sx = cx + x1 * f * scale, sy = cy - y2 * f * scale;
      const depth = 0.35 + 0.65 * (1 - (z2 + 1.1) / 2.2); // nearer = brighter
      let a = depth * (0.45 + 0.35 * level) + 0.12 * Math.sin(tw * 3 + p.ph) * sparkle;
      const fi = fire[i];
      let fam = p.r === 2 ? 2 : 0;
      if (fi > 0.15) { fam = 1; a = Math.min(1, a + fi); }
      const lvl = Math.max(0, Math.min(BUCKETS - 1, Math.round(a * (BUCKETS - 1))));
      bx[fam * BUCKETS + lvl].push(sx, sy, ptSize * f * (fam === 1 ? 1.5 : 1));
    }
    for (let fam = 0; fam < 3; fam++) {
      for (let lv = 0; lv < BUCKETS; lv++) {
        const arr = bx[fam * BUCKETS + lv]; if (!arr.length) continue;
        const a = ((lv + 1) / BUCKETS).toFixed(2);
        g.fillStyle = fam === 0 ? baseCol(a) : fam === 1 ? fireCol(a) : coreCol(a);
        g.beginPath();
        for (let k = 0; k < arr.length; k += 3) { const s = arr[k + 2]; g.rect(arr[k] - s / 2, arr[k + 1] - s / 2, s, s); }
        g.fill();
      }
    }

    // caption
    if (cap) {
      const fs = Math.round(capH * 0.66);
      g.font = `900 ${fs}px "Eurostile","Michroma","Orbitron","Arial Black",system-ui,sans-serif`;
      g.textAlign = 'center'; g.textBaseline = 'middle';
      const ty = H - capH * 0.52, flick = 0.85 + 0.15 * Math.sin(t / 90) * Math.sin(t / 37);
      let tw0 = g.measureText(cap).width;
      if (tw0 > W * 0.92) { g.font = `900 ${Math.round(fs * W * 0.92 / tw0)}px "Eurostile","Michroma","Orbitron","Arial Black",system-ui,sans-serif`; }
      g.globalCompositeOperation = 'lighter';
      g.shadowColor = `rgba(255,111,174,${0.6 + 0.4 * level})`; g.shadowBlur = fs * (0.35 + 0.5 * level);
      g.fillStyle = `rgba(255,140,195,${(0.75 + 0.25 * level) * flick})`;
      g.fillText(cap, cx, ty);
      g.shadowBlur = 0;
      g.fillStyle = `rgba(255,235,245,${0.35 * flick})`; g.fillText(cap, cx, ty);
    }

    // faint scanline shimmer
    g.globalCompositeOperation = 'source-over';
    g.fillStyle = 'rgba(0,0,0,0.18)';
    const step = Math.max(3, Math.round(H / 200)), off = Math.floor((t / 40) % step);
    for (let y = off; y < H; y += step) g.fillRect(0, y, W, 1);
  }

  return {
    S, init, attachAudio, setPreview, update, applyTransform, save,
    get faceDown() { return faceDown; }, get showing() { return showing; },
    _simulate(z) { onMotion({ accelerationIncludingGravity: { x: 0, y: 0, z } }); },
  };
})();
