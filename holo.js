/* Loboto-Tone — hologram mode for a 45° Pepper's-ghost box.
 * Phone face down over the acrylic -> black screen with a rotating, audio-reactive 3D brain.
 * Phone face up -> back to the pedalboard.
 * Everything is drawn on a 2D canvas with a tiny hand-rolled 3D projection (no libraries). */
'use strict';

const Holo = (() => {
  const S = { v: 3, auto: true, mirror: false, flip: true, size: 1, spin: 0.5, react: 0.7, caption: 'Loboto-Tone', caption2: 'Digital Bismuth Fuzz', showCaption: true, footCap: 'Total cranium destruction', zooAfter: 60 };
  let mode = 'brain'; // 'brain' (Spaux Brain theme) or 'bismuth' (Digital Bismuth Fuzz theme)
  Object.assign(S, (() => { try { return JSON.parse(localStorage.getItem('gfx.holo') || '{}'); } catch { return {}; } })());
  // a 45° reflector flips the image once, so the screen shows it inverted (vertical flip only)
  if (S.footCap === 'Damn It Jim!') S.footCap = 'Total cranium destruction';   // the old default, saved along with other settings
  S.auto = true; // face down always shows the hologram (the on/off setting was removed)
  if (S.v !== 3) { S.v = 3; S.flip = true; S.mirror = false; try { localStorage.setItem('gfx.holo', JSON.stringify(S)); } catch {} }
  const save = () => { try { localStorage.setItem('gfx.holo', JSON.stringify(S)); } catch {} };

  let wrap, canvas, ctx2d, running = false, raf = 0, last = 0, angle = 0;
  let analyser = null, tbuf = null, fbuf = null;
  let avgDt = 0.016, level = 0, bass = 0, high = 0, prevLevel = 0, pulseCooldown = 0;
  let showing = false, preview = false, faceDown = false, showStart = 0;

  // ------------------------------------------------------------------ brain point cloud
  // cortex (two hemispheres with folds), cerebellum, brain stem
  const P = []; // {x,y,z,r:region 0 cortex 1 cerebellum 2 stem, ph}
  (function build() {
    let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const N = 4200;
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
      P.push({ x: Math.cos(a) * rad, y: -0.3 - t * 0.36, z: -0.2 - t * 0.08 + Math.sin(a) * rad, r: 2, ph: rnd() * 6.28 });
    }
  })();
  let EXT = (() => { // projected bounds over a full turn and the tilt wobble
    let top = -9, bot = 9, wid = 0;
    for (let k = 0; k < 36; k++) {
      const an = (k / 36) * Math.PI * 2, c = Math.cos(an), s2 = Math.sin(an);
      for (const tl of [0.27, 0.37]) {
        const ct = Math.cos(tl), st = Math.sin(tl);
        for (const p of P) {
          const x1 = p.x * c + p.z * s2, z1 = -p.x * s2 + p.z * c;
          const y2 = p.y * ct - z1 * st, z2 = p.y * st + z1 * ct, f = 3 / (3 + z2);
          top = Math.max(top, y2 * f); bot = Math.min(bot, y2 * f); wid = Math.max(wid, Math.abs(x1 * f));
        }
      }
    }
    return { top, bot, wid };
  })();
  const fire = new Float32Array(P.length); // per-point firing brightness
  const pulses = []; // {o: index of origin point, t: age in s}


  // ------------------------------------------------------------------ bismuth crystal intro
  // Original procedural render: a cluster of stepped "hopper" crystals with iridescent oxide colors.
  const BIS = (() => {
    const boxes = []; // {x0,x1,y0,y1,z0,z1,c:crystal, k:level}
    const crystals = [
      { ox: 0, oy: 0, oz: 0, A: 1.0, L: 8, rot: 0 },
      { ox: -1.2, oy: -0.42, oz: 0.35, A: 0.55, L: 5, rot: 0.55 },
      { ox: 1.15, oy: -0.3, oz: -0.3, A: 0.66, L: 6, rot: -0.4 },
      { ox: 0.35, oy: -0.62, oz: 1.0, A: 0.42, L: 4, rot: 0.9 },
    ];
    crystals.forEach((cr, ci) => {
      const d = cr.A / (cr.L + 1.5), hh = cr.A * 0.13;
      for (let k = 0; k < cr.L; k++) {
        const a = cr.A - k * d, b = a - d * 0.95, yt = -k * hh * 0.9, yb = yt - hh;
        const frame = [[-a, a, b, a], [-a, a, -a, -b], [-a, -b, -b, b], [b, a, -b, b]]; // x0,x1,z0,z1
        for (const [x0, x1, z0, z1] of frame) boxes.push({ x0, x1, y0: yb, y1: yt, z0, z1, c: ci, k, cr });
      }
      // solid base under the funnel
      const a = cr.A - cr.L * d;
      boxes.push({ x0: -a, x1: a, y0: -cr.L * hh * 0.9 - hh, y1: -cr.L * hh * 0.9 + hh * 0.2, z0: -a, z1: a, c: ci, k: cr.L, cr });
    });
    const FACES = [ // vertex index lists into the 8 corners, outward winding; type 0 top, 1 side
      [[3, 2, 6, 7], 0], [[0, 1, 5, 4], 2], [[0, 4, 7, 3], 1], [[1, 2, 6, 5], 1], [[4, 5, 6, 7], 1], [[0, 3, 2, 1], 1],
    ];
    return { boxes, FACES };
  })();

  // Hopper bismuth: many thin square terraces stepping down into a funnel, seen nearly from above,
  // with a rainbow oxide sheen (gold/rose outside, violet -> blue -> teal toward the centre).
  const HOPPERS = [
    { ox: 0, oz: 0, oy: 0, A: 1.0, N: 24, spin: 0, twist: 0.012 },
    { ox: -1.12, oz: 0.5, oy: -0.16, A: 0.46, N: 12, spin: 0.35, twist: -0.015 },
    { ox: 1.05, oz: -0.8, oy: -0.18, A: 0.42, N: 11, spin: -0.5, twist: 0.02 },
    { ox: 0.55, oz: 1.12, oy: -0.14, A: 0.34, N: 9, spin: 0.25, twist: 0.0 },
  ];
  const IRI = [[46, 95, 60], [30, 95, 62], [338, 85, 66], [300, 70, 62], [262, 75, 62], [222, 85, 60], [195, 85, 55], [172, 70, 50]];
  function iri(u) {
    u = Math.max(0, Math.min(IRI.length - 1.001, u));
    const i = Math.floor(u), f = u - i, a = IRI[i], b = IRI[i + 1];
    let dh = b[0] - a[0]; if (dh > 180) dh -= 360; if (dh < -180) dh += 360;
    return [(a[0] + dh * f + 360) % 360, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
  }
  // Bismuth crystal clip (made by the app's owner; one full turn, its last seconds eased to meet the first frame).
  const vid = document.createElement('video');
  vid.muted = true; vid.defaultMuted = true; vid.loop = true; vid.playsInline = true; vid.preload = 'auto';
  vid.setAttribute('muted', ''); vid.setAttribute('playsinline', ''); vid.src = 'bismuth.mp4';
  vid.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0.01;pointer-events:none;z-index:-1';
  if (document.body) document.body.appendChild(vid); else document.addEventListener('DOMContentLoaded', () => document.body.appendChild(vid));
  let vidOK = false; vid.addEventListener('loadeddata', () => { vidOK = true; });
  vid.addEventListener('error', () => { vidOK = false; });
  const glowCv = document.createElement('canvas'); glowCv.width = 200; glowCv.height = 119;
  const glowCx = glowCv.getContext('2d');
  const CANVAS_FILTER = typeof glowCx.filter === 'string';
  function vidPlay() { try { const p = vid.play(); if (p && p.catch) p.catch(() => {}); } catch {} }
  // call from a tap so mobile browsers allow playback later
  function primeVideo() { try { const p = vid.play(); if (p && p.then) p.then(() => { if (!showing) vid.pause(); }).catch(() => {}); } catch {} }
  function drawCrystal(g, W, H, t, alpha, boxW, boxH, cy) {
    if (alpha <= 0.002) return false;
    if (!vidOK || vid.readyState < 2) return false;
    const vw = vid.videoWidth || 488, vh = vid.videoHeight || 464;
    const pulse = 1 + 0.05 * bass * S.react + 0.03 * level;
    let h = boxH * 0.97 * S.size * pulse, w = vw * h / vh;
    if (w > boxW * 0.98) { h *= boxW * 0.98 / w; w = boxW * 0.98; }
    const x = W / 2 - w / 2, y = cy - h / 2;
    g.save();
    g.globalCompositeOperation = 'lighter';
    // coloured glow from a small blurred copy
    if (CANVAS_FILTER) {
      try { glowCx.clearRect(0, 0, 200, 119); glowCx.filter = 'blur(7px)'; glowCx.drawImage(vid, 0, 0, 200, 119); glowCx.filter = 'none'; } catch {}
      g.globalAlpha = alpha * (0.22 + 0.3 * level);
      g.drawImage(glowCv, x - w * 0.06, y - h * 0.06, w * 1.12, h * 1.12);
    }
    g.globalAlpha = alpha;
    g.drawImage(vid, x, y, w, h);
    // louder playing -> the metal catches more light
    if (level > 0.02) { g.globalAlpha = alpha * Math.min(0.22, level * 0.3 * (0.4 + S.react)); g.drawImage(vid, x, y, w, h); }
    // picked notes -> star glints on the rims
    for (const pu of pulses) {
      const k = 1 - pu.t / 1.2; if (k <= 0) continue;
      const gx = x + w * (0.3 + 0.4 * ((pu.o * 0.6180339) % 1)), gy = y + h * (0.15 + 0.6 * ((pu.o * 0.4142135) % 1)), r = h * 0.07 * k * (0.6 + pu.s * 0.6);
      const sg = g.createRadialGradient(gx, gy, 0, gx, gy, r * 0.45);
      sg.addColorStop(0, `rgba(255,250,235,${0.9 * k * alpha})`); sg.addColorStop(1, 'rgba(255,250,235,0)');
      g.globalAlpha = 1; g.fillStyle = sg; g.fillRect(gx - r, gy - r, 2 * r, 2 * r);
      g.strokeStyle = `rgba(255,245,225,${0.75 * k * alpha})`; g.lineWidth = Math.max(1, h / 400);
      g.beginPath(); g.moveTo(gx - r, gy); g.lineTo(gx + r, gy); g.moveTo(gx, gy - r); g.lineTo(gx, gy + r); g.stroke();
    }
    g.restore();
    return true;
  }
  function drawBismuth(g, W, H, t, alpha) {
    if (alpha <= 0.001) return;
    const cx = W / 2, cy = H * 0.52, sc = Math.min(W, H) * 0.33 * S.size;
    const an = 0.55 + t / 5200, tl = 1.0 + 0.06 * Math.sin(t / 2300);
    const ca = Math.cos(an), sa = Math.sin(an), ct = Math.cos(tl), st = Math.sin(tl);
    const proj = (x, y, z) => {
      const x1 = x * ca + z * sa, z1 = -x * sa + z * ca;
      const y2 = y * ct - z1 * st, z2 = y * st + z1 * ct, f = 4 / (4 + z2);
      return [cx + x1 * f * sc, cy - y2 * f * sc, z2];
    };
    const polyArea = (p) => { let a = 0; for (let i = 0; i < p.length; i++) { const q = p[i], r = p[(i + 1) % p.length]; a += q[0] * r[1] - r[0] * q[1]; } return a; };
    const path = (p) => { g.beginPath(); g.moveTo(p[0][0], p[0][1]); for (let i = 1; i < p.length; i++) g.lineTo(p[i][0], p[i][1]); g.closePath(); };
    const prevA = g.globalAlpha;
    g.globalAlpha = alpha;
    g.globalCompositeOperation = 'source-over';
    const halo = g.createRadialGradient(cx, cy, sc * 0.05, cx, cy, sc * 1.6);
    halo.addColorStop(0, 'rgba(120,90,255,0.30)'); halo.addColorStop(0.45, 'rgba(255,120,190,0.10)'); halo.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = halo; g.fillRect(0, 0, W, H);
    g.lineJoin = 'round';
    const lw = Math.max(1, W / 1100);
    // small crystals first (they sit lower, tucked behind), the big one last
    const order = HOPPERS.map((h, i) => ({ h, i })).slice(1).concat([{ h: HOPPERS[0], i: 0 }]);
    for (const { h, i: ci } of order) {
      const step = h.A / (h.N + 3), rise = h.A * 0.035;
      const sq = (a, y, k) => { // square of half-size a at height y, twisted a little per level
        const r = h.spin + k * h.twist, c = Math.cos(r), s = Math.sin(r);
        return [[-a, -a], [a, -a], [a, a], [-a, a]].map(([x, z]) => proj(h.ox + x * c + z * s, h.oy + y, h.oz - x * s + z * c));
      };
      // outer walls down to a base
      const top0 = sq(h.A, 0, 0), base = sq(h.A * 0.97, -rise * 5, 0);
      for (let e = 0; e < 4; e++) {
        const p = [top0[e], top0[(e + 1) % 4], base[(e + 1) % 4], base[e]];
        if (polyArea(p) > 0) continue;
        const [hh, ss, ll] = iri(1.5 + e * 0.6 + ci);
        g.fillStyle = `hsl(${hh},${ss}%,${ll * 0.45}%)`; path(p); g.fill();
      }
      // terraces, outside in; each level is lower and smaller
      for (let k = 0; k <= h.N; k++) {
        const a = h.A - k * step, y = -k * rise;
        const top = sq(a, y, k);
        // diagonal rainbow sheen across the face, shifting inward and with time
        const u = (k / h.N) * 6.2 + 0.4 * Math.sin(t / 1500 + ci);
        const [h1, s1, l1] = iri(u), [h2, s2, l2] = iri(u + 1.1), [h3, s3, l3] = iri(Math.max(0, u - 0.9));
        const gr = g.createLinearGradient(top[0][0], top[0][1], top[2][0], top[2][1]);
        gr.addColorStop(0, `hsl(${h3},${s3}%,${Math.min(85, l3 + 10)}%)`);
        gr.addColorStop(0.5, `hsl(${h1},${s1}%,${l1}%)`);
        gr.addColorStop(1, `hsl(${h2},${s2}%,${Math.max(20, l2 - 8)}%)`);
        g.fillStyle = gr; path(top); g.fill();
        // bright rim on each terrace edge
        g.strokeStyle = `hsla(${h1},100%,90%,0.55)`; g.lineWidth = lw; path(top); g.stroke();
        if (k === h.N) break;
        // inner step walls (visible only on the far side of the funnel)
        const a2 = a - step, inTop = sq(a2, y, k + 1), inBot = sq(a2, y - rise, k + 1);
        for (let e = 0; e < 4; e++) {
          const p = [inTop[e], inTop[(e + 1) % 4], inBot[(e + 1) % 4], inBot[e]];
          if (polyArea(p) < 0) continue;
          g.fillStyle = `hsl(${(h2 + 20) % 360},${s2}%,${l2 * 0.38}%)`; path(p); g.fill();
        }
      }
    }
    // glints that wander around the rims
    g.globalCompositeOperation = 'lighter';
    for (let i = 0; i < 10; i++) {
      const h = HOPPERS[i % HOPPERS.length], k = (i * 5 + ((t / 400) | 0)) % h.N, e = i % 4;
      const a = h.A - k * (h.A / (h.N + 3)), fr = 0.5 + 0.5 * Math.sin(t / 700 + i);
      const corners = [[-a, -a], [a, -a], [a, a], [-a, a]], c0 = corners[e], c1 = corners[(e + 1) % 4];
      const r = h.spin + k * h.twist, c = Math.cos(r), s = Math.sin(r);
      const x = c0[0] + (c1[0] - c0[0]) * fr, z = c0[1] + (c1[1] - c0[1]) * fr;
      const [px, py] = proj(h.ox + x * c + z * s, h.oy - k * h.A * 0.035, h.oz - x * s + z * c);
      const rad = sc * 0.045 * (0.6 + 0.4 * Math.sin(t / 160 + i * 1.7));
      const sg = g.createRadialGradient(px, py, 0, px, py, rad);
      sg.addColorStop(0, 'rgba(255,255,255,0.9)'); sg.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = sg; g.fillRect(px - rad, py - rad, rad * 2, rad * 2);
    }
    g.globalCompositeOperation = 'source-over';
    g.globalAlpha = prevA;
  }


  // ------------------------------------------------------------------ real brain (GPU)
  // 72,000 points sampled from the MNI ICBM152 average brain surface (an average of 152 adults' MRI scans).
  // ICBM152: Copyright (C) 1993-2009 Louis Collins, McConnell Brain Imaging Centre,
  // Montreal Neurological Institute, McGill University. Used under its permissive license.
  const GLB = { ready: false, failed: false, cv: null, gl: null, n: 0, pos: null };
  (function initGL() {
    try {
      const cv = document.createElement('canvas');
      const gl = cv.getContext('webgl', { alpha: false, antialias: false, depth: true, premultipliedAlpha: false });
      if (!gl) { GLB.failed = true; return; }
      GLB.cv = cv; GLB.gl = gl;
      const VS = `
        attribute vec3 aPos; attribute vec3 aNrm; attribute float aFold;
        uniform float uCa, uSa, uCt, uSt, uScale, uPt, uLevel, uGlow, uTime, uSparkle;
        uniform vec2 uCenter, uRes;
        uniform vec4 uPulse[6]; uniform float uAmp[6];
        varying vec3 vCol; varying float vA;
        void main() {
          float x1 = aPos.x * uCa + aPos.z * uSa, z1 = -aPos.x * uSa + aPos.z * uCa;
          float y2 = aPos.y * uCt - z1 * uSt, z2 = aPos.y * uSt + z1 * uCt;
          float nz1 = -aNrm.x * uSa + aNrm.z * uCa;
          float ny2 = aNrm.y * uCt - nz1 * uSt, nz2 = aNrm.y * uSt + nz1 * uCt;
          float f = 3.0 / (3.0 + z2);
          vec2 s = vec2(uCenter.x + x1 * f * uScale, uCenter.y - y2 * f * uScale);
          gl_Position = vec4(s.x / uRes.x * 2.0 - 1.0, 1.0 - s.y / uRes.y * 2.0, z2 / 1.7, 1.0);
          float rim = pow(clamp(1.0 - abs(nz2), 0.0, 1.0), 2.2);
          float diff = clamp(0.55 * (-nz2) + 0.45 * ny2, 0.0, 1.0);
          float a = (0.15 + 0.55 * diff + 0.9 * rim) * (1.0 - 0.75 * aFold);
          a = pow(clamp(a, 0.0, 1.2), 0.8) * (1.15 + 0.6 * uLevel);
          a += 0.12 * uSparkle * sin(uTime * 3.0 + dot(aPos, vec3(91.7, 47.3, 63.1)));
          float fire = 0.0;
          for (int i = 0; i < 6; i++) {
            float d = length(aPos - uPulse[i].xyz) - uPulse[i].w;
            fire = max(fire, uAmp[i] * clamp(1.0 - abs(d) / 0.09, 0.0, 1.0));
          }
          fire = clamp(fire, 0.0, 1.0);
          vec3 teal = vec3(0.204, 0.941, 0.784), pink = vec3(1.0, 0.47, 0.745);
          vCol = mix(teal * a, pink * min(1.0, a + fire), fire);
          vA = uGlow > 0.5 ? 0.05 + 0.25 * fire : 1.0;
          gl_PointSize = uPt * f * (1.0 + 0.6 * fire) * (uGlow > 0.5 ? 3.6 : 1.0);
        }`;
      const FS = `
        precision mediump float;
        varying vec3 vCol; varying float vA; uniform highp float uGlow;
        void main() {
          vec2 c = gl_PointCoord - 0.5; float r = length(c);
          if (r > 0.5) discard;
          if (uGlow > 0.5) { float k = 1.0 - 2.0 * r; gl_FragColor = vec4(vCol * vA * k * k, 1.0); }
          else gl_FragColor = vec4(vCol, 1.0);
        }`;
      const sh = (type, src) => { const o = gl.createShader(type); gl.shaderSource(o, src); gl.compileShader(o);
        if (!gl.getShaderParameter(o, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(o)); return o; };
      const prog = gl.createProgram();
      gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
      GLB.prog = prog;
      GLB.u = {};
      for (const k of ['uCa', 'uSa', 'uCt', 'uSt', 'uScale', 'uPt', 'uLevel', 'uGlow', 'uTime', 'uSparkle', 'uCenter', 'uRes', 'uPulse', 'uAmp'])
        GLB.u[k] = gl.getUniformLocation(prog, k);
      fetch('brain.bin').then((r) => { if (!r.ok) throw new Error('brain.bin ' + r.status); return r.arrayBuffer(); }).then((buf) => {
        const n = Math.floor(buf.byteLength / 10), dv = new DataView(buf), pos = new Float32Array(n * 3);
        for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) pos[i * 3 + k] = dv.getInt16(i * 10 + k * 2, true) / 32767;
        const vb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, vb); gl.bufferData(gl.ARRAY_BUFFER, buf, gl.STATIC_DRAW);
        const at = (name, size, type, norm, off) => { const l = gl.getAttribLocation(prog, name); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, size, type, norm, 10, off); };
        gl.useProgram(prog);
        at('aPos', 3, gl.SHORT, true, 0); at('aNrm', 3, gl.BYTE, true, 6); at('aFold', 1, gl.UNSIGNED_BYTE, true, 9);
        GLB.n = n; GLB.pos = pos;
        // layout bounds for this brain
        let top = -9, bot = 9, wid = 0;
        for (let k = 0; k < 24; k++) {
          const an = (k / 24) * Math.PI * 2, c = Math.cos(an), s2 = Math.sin(an);
          for (const tl of [0.27, 0.37]) {
            const ct = Math.cos(tl), st = Math.sin(tl);
            for (let i = 0; i < n; i += 7) {
              const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
              const x1 = x * c + z * s2, z1 = -x * s2 + z * c, y2 = y * ct - z1 * st, z2 = y * st + z1 * ct, f = 3 / (3 + z2);
              top = Math.max(top, y2 * f); bot = Math.min(bot, y2 * f); wid = Math.max(wid, Math.abs(x1 * f));
            }
          }
        }
        EXT = { top, bot, wid };
        GLB.ready = true;
      }).catch((e) => { console.warn('real brain unavailable, using drawn brain', e); GLB.failed = true; });
    } catch (e) { console.warn('WebGL brain off:', e); GLB.failed = true; }
  })();

  function drawBrainGL(W, H, cx, cy, scale, ca, sa, ct, st, t, quality) {
    const gl = GLB.gl, cv = GLB.cv;
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
    gl.viewport(0, 0, W, H);
    gl.clearColor(0, 0, 0, 1); gl.clearDepth(1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(GLB.prog);
    const u = GLB.u;
    gl.uniform1f(u.uCa, ca); gl.uniform1f(u.uSa, sa); gl.uniform1f(u.uCt, ct); gl.uniform1f(u.uSt, st);
    gl.uniform1f(u.uScale, scale); gl.uniform2f(u.uCenter, cx, cy); gl.uniform2f(u.uRes, W, H);
    gl.uniform1f(u.uPt, Math.max(2.5, H / 250)); gl.uniform1f(u.uLevel, level);
    gl.uniform1f(u.uTime, t / 1000); gl.uniform1f(u.uSparkle, high * S.react);
    const pv = new Float32Array(24), am = new Float32Array(6);
    pulses.forEach((pu, i) => {
      if (i >= 6) return;
      const o = pu.o % GLB.n;
      pv[i * 4] = GLB.pos[o * 3]; pv[i * 4 + 1] = GLB.pos[o * 3 + 1]; pv[i * 4 + 2] = GLB.pos[o * 3 + 2]; pv[i * 4 + 3] = pu.t * 2.0;
      am[i] = pu.s * (1 - pu.t / 1.2) * (0.5 + S.react);
    });
    gl.uniform4fv(u.uPulse, pv); gl.uniform1fv(u.uAmp, am);
    // soft glow pass (additive, no depth), then the solid surface
    // points were randomly sampled, so drawing the first part of the list thins the cloud evenly
    const count = quality < 1 ? Math.floor(GLB.n * 0.6) : GLB.n;
    if (quality >= 1) {
      gl.disable(gl.DEPTH_TEST); gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);
      gl.uniform1f(u.uGlow, 1); gl.drawArrays(gl.POINTS, 0, count);
    }
    gl.disable(gl.BLEND); gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS);
    gl.uniform1f(u.uGlow, 0); gl.drawArrays(gl.POINTS, 0, count);
  }

  // ------------------------------------------------------------------ setup
  function init() {
    wrap = document.getElementById('holo');
    canvas = document.getElementById('holoCanvas');
    ctx2d = canvas.getContext('2d');
    if (GLB.cv) { GLB.cv.className = 'holoGL'; GLB.cv.style.opacity = '0'; wrap.insertBefore(GLB.cv, canvas); }
    wrap.addEventListener('click', () => { if (preview) setPreview(false); });
    window.addEventListener('resize', resize);
    window.addEventListener('devicemotion', (e) => { if (!nativeSensor) onMotion(e); });
    applyTransform();
    try { document.fonts.load('40px Michroma'); } catch {}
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
  function applyTransform() { if (wrap) wrap.style.transform = `scale(${S.mirror ? -1 : 1}, ${S.flip ? -1 : 1})`; }

  // ------------------------------------------------------------------ face-down detection
  // Android Chrome: accelerationIncludingGravity.z is about +9.8 face up, -9.8 face down.
  const IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const ZSIGN = IOS ? -1 : 1;
  // Android app: the phone's accelerometer is read natively (WebView motion events can stop after the keyboard was used)
  let nativeSensor = false;
  function nativeMotion(z) { nativeSensor = true; onMotion({ accelerationIncludingGravity: { x: 0, y: 0, z } }); }
  let zs = 9.8, downSince = 0, upSince = 0;
  // iOS 13+: motion sensors need permission, asked from a tap
  function requestMotion() {
    try {
      const D = window.DeviceMotionEvent;
      if (D && typeof D.requestPermission === 'function') D.requestPermission().catch(() => {});
    } catch {}
  }
  function onMotion(e) {
    const g = e.accelerationIncludingGravity; if (!g || g.z == null) return;
    zs = zs * 0.8 + g.z * ZSIGN * 0.2;
    const now = performance.now();
    if (zs < -7) { upSince = 0; if (!downSince) downSince = now; if (!faceDown && now - downSince > 400) { faceDown = true; update(); } }
    else if (zs > -4) { downSince = 0; if (!upSince) upSince = now; if (faceDown && now - upSince > 300) { faceDown = false; update(); } }
  }
  function update() {
    const want = preview || (S.auto && faceDown);
    if (want === showing) return;
    showing = want;
    wrap.hidden = !want;
    if (want) { showStart = performance.now(); try { vid.currentTime = 0; } catch {} vidPlay(); resize(); start(); } else { stop(); try { vid.pause(); } catch {} }
  }
  function setPreview(on) { preview = on; update(); }

  // ------------------------------------------------------------------ render loop
  function start() { if (running) return; running = true; last = performance.now(); raf = requestAnimationFrame(frame); }
  function stop() { running = false; cancelAnimationFrame(raf); }

  let external = null; // native app: () => ({ level, bass, high }) RMS values from the C++ engine
  function attachExternal(fn) { external = fn; }
  function readAudio(dt) {
    let rms, b, h;
    if (external) {
      const m = external() || {};
      rms = m.level || 0; b = Math.min(1, (m.bass || 0) * 5); h = Math.min(1, (m.high || 0) * 14);
    } else if (analyser) {
      analyser.getFloatTimeDomainData(tbuf);
      let sum = 0; for (let i = 0; i < tbuf.length; i++) sum += tbuf[i] * tbuf[i];
      rms = Math.sqrt(sum / tbuf.length);
      analyser.getByteFrequencyData(fbuf);
      const binHz = analyser.context.sampleRate / analyser.fftSize;
      const band = (lo, hi) => { let s = 0, n = 0; for (let i = Math.floor(lo / binHz); i <= Math.ceil(hi / binHz) && i < fbuf.length; i++) { s += fbuf[i]; n++; } return n ? s / n / 255 : 0; };
      b = band(60, 250); h = band(2500, 8000);
    } else { level *= 0.95; return; }
    const target = Math.min(1, rms * 4 * (0.4 + S.react * 1.6));
    level += (target - level) * (target > level ? 0.5 : 0.06);
    bass += (b - bass) * (b > bass ? 0.4 : 0.08);
    high += (h - high) * (h > high ? 0.4 : 0.1);
    // picked-note transient -> neural firing wave
    pulseCooldown -= dt;
    if (level > 0.06 && level > prevLevel * 1.35 + 0.02 && pulseCooldown <= 0) {
      pulses.push({ o: (Math.random() * (GLB.ready ? GLB.n : 4200)) | 0, t: 0, s: 0.6 + level });
      if (pulses.length > 6) pulses.shift();
      pulseCooldown = 0.09;
    }
    prevLevel = prevLevel * 0.8 + level * 0.2;
  }

  const BUCKETS = 7;
  const baseCol = (a) => `rgba(52,240,200,${a})`, fireCol = (a) => `rgba(255,120,190,${a})`, coreCol = (a) => `rgba(170,220,255,${a})`;
  const bx = Array.from({ length: BUCKETS * 3 }, () => []);

  // ------------------------------------------------------------------ screensaver video
  // A looping hologram-creatures video inside the hologram layer, so it gets the same flip/mirror.
  // It pauses while hidden and carries on from where it stopped next time.
  // New videos: screensaver/list.json on the website names them, newest first. When the screensaver starts, the app
  // looks for ones it doesn't have, keeps them on the device, and plays them ahead of the built-in video.
  // Two video players take turns: the next video loads unseen and fades in over the last picture of the one before.
  let zoo = null, zooBox = null, zooPair = [], zooOn = false, zooSince = 0;
  const NEWV = { base: window.NativeAudio ? 'https://srinc1000-tech.github.io/guitarfx/screensaver/' : 'screensaver/', have: [], at: 0, name: '', busy: false, checked: -1e9, max: 400e6 };
  try { NEWV.have = (JSON.parse(localStorage.getItem('gfx.savers')) || []).filter((n) => typeof n === 'string'); } catch { /* none yet */ }
  const saveHave = () => { try { localStorage.setItem('gfx.savers', JSON.stringify(NEWV.have)); } catch { /* full */ } };
  const saverCache = () => caches.open('gfx-savers');
  function unload(v) {
    v.classList.remove('live'); v.pause(); if (v.getAttribute('src')) { v.removeAttribute('src'); v.load(); }
    if (v.zurl) { URL.revokeObjectURL(v.zurl); v.zurl = ''; }
  }
  function reveal(v) {   // its first picture is on screen: fade it in, then empty the other player
    if (v !== zoo || !zooOn || v.classList.contains('live')) return;
    const o = zooPair[v === zooPair[0] ? 1 : 0];
    v.style.zIndex = 2; o.style.zIndex = 1; v.classList.add('live');
    setTimeout(() => { if (o !== zoo) unload(o); }, 900);
  }
  async function playSaver(i) {   // position in [...downloaded, built-in]
    let src = 'screensaver.mp4', url = '', name = '';
    while (i < NEWV.have.length) {
      name = NEWV.have[i];
      try { const r = await (await saverCache()).match('/savers/' + name); if (r) { src = url = URL.createObjectURL(await r.blob()); break; } } catch { /* storage gone */ }
      NEWV.have.splice(i, 1); saveHave(); name = '';   // the phone cleaned it up; it downloads again later
    }
    NEWV.at = i; NEWV.name = name;
    if (zoo.getAttribute('src')) zoo = zooPair[zoo === zooPair[0] ? 1 : 0];
    unload(zoo); zoo.zurl = url; zoo.loop = !NEWV.have.length; zoo.src = src;
    if (zooOn) { const p = zoo.play(); if (p && p.catch) p.catch(() => {}); }
  }
  async function saverSpace(all) {   // the videos already here plus most of what is still free
    try {
      const e = await navigator.storage.estimate(), here = all.reduce((n, v) => n + (NEWV.have.includes(v.file) ? v.size : 0), 0);
      return e.quota > 0 ? Math.min(NEWV.max, here + Math.max(0, e.quota - e.usage) * 0.8) : NEWV.max;
    } catch { return NEWV.max; }
  }
  async function fetchSavers() {
    if (NEWV.busy || !window.caches || performance.now() - NEWV.checked < 600000) return;
    const c = navigator.connection; if (c && c.saveData) return;   // any connection will do, unless the phone's Data Saver is on
    NEWV.busy = true;
    try {
      const r = await fetch(NEWV.base + 'list.json', { cache: 'no-cache' }); if (!r.ok) return;
      const all = (await r.json()).videos;
      let room = await saverSpace(all);
      const want = all.filter((v) => /^[\w-]+\.mp4$/.test(v.file) && v.size > 0 && (room -= v.size) >= 0);
      const box = await saverCache(), names = want.map((v) => v.file);
      for (const n of NEWV.have.filter((n) => !names.includes(n))) await box.delete('/savers/' + n);   // taken off the list
      NEWV.have = NEWV.have.filter((n) => names.includes(n)); saveHave();
      if (zoo && NEWV.name && !names.includes(NEWV.name)) { zoo.loop = false; NEWV.at = -1; }   // finishes, then the list starts over
      for (const v of want) {
        if (NEWV.have.includes(v.file)) continue;
        const d = await fetch(NEWV.base + v.file, { cache: 'no-store' }); if (!d.ok) continue;
        const b = await d.blob(); if (b.size !== v.size) continue;   // cut off: try again another time
        await box.put('/savers/' + v.file, new Response(new Blob([b], { type: 'video/mp4' }), { headers: { 'Content-Type': 'video/mp4' } }));
        const newest = !NEWV.have.length || names.indexOf(v.file) < names.indexOf(NEWV.have[0]);
        NEWV.have = names.filter((n) => n === v.file || NEWV.have.includes(n)); saveHave();
        if (zoo) { zoo.loop = false; if (newest) await playSaver(0); else NEWV.at = NEWV.name ? NEWV.have.indexOf(NEWV.name) : NEWV.have.length; }
      }
      NEWV.checked = performance.now();
    } catch (e) { if (e && e.name === 'QuotaExceededError') NEWV.checked = performance.now(); /* full: no new try for 10 minutes. Offline: the videos already here keep playing */ } finally { NEWV.busy = false; }
  }
  function ensureZoo() {
    if (zoo || !wrap) return;
    zooBox = document.createElement('div'); zooBox.className = 'holoZoo'; zooBox.setAttribute('aria-hidden', 'true');
    zooPair = [0, 1].map(() => {
      const v = document.createElement('video'); v.tabIndex = -1; v.muted = true; v.playsInline = true; v.preload = 'auto';
      v.setAttribute('muted', ''); v.setAttribute('playsinline', '');
      v.addEventListener('ended', () => { if (v === zoo) playSaver(NEWV.at < NEWV.have.length ? NEWV.at + 1 : 0); });
      v.addEventListener('timeupdate', () => { if (v.currentTime > 0 && !v.paused) reveal(v); });
      v.addEventListener('playing', () => { if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(() => reveal(v)); });
      v.addEventListener('error', () => { if (v === zoo && v.getAttribute('src')) badSaver(); });
      zooBox.appendChild(v); return v;
    });
    zoo = zooPair[0];
    const badSaver = () => { if (!NEWV.name) return; NEWV.have = NEWV.have.filter((n) => n !== NEWV.name); saveHave(); playSaver(0); };
    wrap.appendChild(zooBox); playSaver(0);
  }
  setInterval(() => { if (zooOn) fetchSavers(); }, 60000);   // keeps looking while the screensaver runs (at most every 10 minutes once a check worked)
  function setZoo(on) {
    if (on === zooOn) return;
    if (on) ensureZoo();
    zooOn = on; zooSince = performance.now();
    if (!zoo) return;
    zooBox.classList.toggle('on', on);
    if (on) {
      if (NEWV.have.length && NEWV.at) playSaver(0);   // each time, the newest video comes first
      else { const p = zoo.play(); if (p && p.catch) p.catch(() => {}); }
      fetchSavers();
    }
    else setTimeout(() => { if (!zooOn) for (const v of zooPair) { v.pause(); v.classList.remove('live'); } }, 1300);   // after the fade-out
  }

  function frame(t) {
    if (!running) return;
    raf = requestAnimationFrame(frame);
    // animals fully faded in: the brain / crystal takes a rest
    if (zooOn && t - zooSince > 1400) { last = t; ctx2d.clearRect(0, 0, canvas.width, canvas.height); if (GLB.cv) GLB.cv.style.opacity = '0'; return; }
    const dt = Math.min(0.05, (t - last) / 1000); last = t;
    avgDt = avgDt * 0.95 + dt * 0.05; // drop the glow pass if the phone can't keep up
    const glow = avgDt < 0.026;
    readAudio(dt);

    const W = canvas.width, H = canvas.height, cx = W / 2;
    const flashing = flashText && t < flashUntil;
    const cap = flashing ? flashText : S.showCaption && (mode === 'bismuth' ? (S.caption2 || '') : S.caption).trim().toUpperCase();
    const capH = cap ? H * 0.14 : 0;              // band reserved for the caption
    const avail = H - capH, pad = H * 0.015;
    const base = Math.min((avail - 2 * pad) / (EXT.top - EXT.bot) / 1.04, (W * 0.98) / (2 * EXT.wid)); // largest that fits, with room to pulse
    const scale = base * S.size * (1 + 0.04 * bass * S.react + 0.02 * level);
    const cy = pad + EXT.top * base * S.size * 1.02 + (avail - 2 * pad - (EXT.top - EXT.bot) * base * S.size * 1.04) / 2;
    angle += dt * (0.25 + S.spin * 1.4) * (1 + level * 0.8);
    const ca = Math.cos(angle), sa = Math.sin(angle);
    const tilt = 0.32 + 0.05 * Math.sin(t / 1700), ct = Math.cos(tilt), st = Math.sin(tilt);

    const g = ctx2d;
    g.globalCompositeOperation = 'source-over';
    g.globalAlpha = 1;
    if (GLB.ready) g.clearRect(0, 0, W, H); // GPU brain shows through from the layer underneath
    else { g.fillStyle = '#000'; g.fillRect(0, 0, W, H); }

    const it = (t - showStart) / 1000;
    if (mode === 'bismuth') {
      // Digital Bismuth Fuzz: the crystal is the hologram, reacting to the playing
      if (GLB.cv) GLB.cv.style.opacity = '0';
      for (let i = pulses.length - 1; i >= 0; i--) { pulses[i].t += dt; if (pulses[i].t > 1.2) pulses.splice(i, 1); }
      const a = Math.min(1, it / 0.6);
      g.globalCompositeOperation = 'lighter';
      const halo = g.createRadialGradient(cx, (H - capH) / 2, H * 0.05, cx, (H - capH) / 2, H * 0.6);
      halo.addColorStop(0, `rgba(170,120,255,${(0.10 + 0.25 * level) * a})`); halo.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = halo; g.fillRect(0, 0, W, H);
      if (!drawCrystal(g, W, H, t, a, W, (H - capH) * 0.96, (H - capH) / 2 + pad)) drawBismuth(g, W, H, t, a);
      drawCaption(g, W, H, t, cap, capH, cx, [199, 146, 255], [255, 226, 160]);
      scan(g, W, H, t);
      return;
    }
    // Spaux Brain: the brain fades in
    const brainA = Math.min(1, it / 0.6);
    g.globalAlpha = brainA;

    // glow halo behind the brain
    g.globalCompositeOperation = 'lighter';
    const halo = g.createRadialGradient(cx, cy, scale * 0.1, cx, cy, scale * 1.4);
    halo.addColorStop(0, `rgba(52,240,200,${0.16 + 0.28 * level})`);
    halo.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = halo; g.fillRect(cx - scale * 1.6, cy - scale * 1.6, scale * 3.2, scale * 3.2);

    // pedestal rings under the brain
    const ry = cy - EXT.bot * base * S.size * 0.98;
    for (let k = 0; k < 3; k++) {
      const rr = scale * (0.3 + k * 0.12) * (1 + 0.06 * level);
      g.strokeStyle = `rgba(52,240,200,${(0.35 - k * 0.09) * (0.5 + level)})`;
      g.lineWidth = Math.max(1, W / 700);
      g.beginPath(); g.ellipse(cx, ry, rr, rr * 0.16, 0, 0, Math.PI * 2); g.stroke();
    }
    // rotating ticks on the pedestal
    g.fillStyle = `rgba(255,111,174,${0.4 + 0.6 * level})`;
    for (let k = 0; k < 24; k++) {
      const a = angle * 0.6 + (k / 24) * Math.PI * 2, rr = scale * 0.42;
      const px = cx + Math.cos(a) * rr, py = ry + Math.sin(a) * rr * 0.16;
      const sz = Math.max(2, W / 500) * (Math.sin(a) > 0 ? 1.2 : 0.7);
      g.fillRect(px - sz / 2, py - sz / 2, sz, sz);
    }

    // firing waves
    for (let i = pulses.length - 1; i >= 0; i--) { pulses[i].t += dt; if (pulses[i].t > 1.2) pulses.splice(i, 1); }
    if (GLB.ready) {
      if (avgDt > 0.028) GLB.q = 0; else if (avgDt < 0.019) GLB.q = 1;
      drawBrainGL(W, H, cx, cy, scale, ca, sa, ct, st, t, GLB.forceQ ?? GLB.q ?? 1);
      GLB.cv.style.opacity = brainA.toFixed(3);
    } else {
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
    const ptSize = Math.max(2, W / 400);
    for (let i = 0; i < P.length; i++) {
      const p = P[i];
      // rotate around vertical axis, then tilt toward the viewer
      const x1 = p.x * ca + p.z * sa, z1 = -p.x * sa + p.z * ca;
      const y2 = p.y * ct - z1 * st, z2 = p.y * st + z1 * ct;
      const f = 3 / (3 + z2);
      const sx = cx + x1 * f * scale, sy = cy - y2 * f * scale;
      const depth = 0.35 + 0.65 * (1 - (z2 + 1.1) / 2.2); // nearer = brighter
      let a = 0.25 + depth * (0.7 + 0.3 * level) + 0.15 * Math.sin(tw * 3 + p.ph) * sparkle;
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
        const colf = fam === 0 ? baseCol : fam === 1 ? fireCol : coreCol;
        // soft glow pass
        if (glow) {
        g.fillStyle = colf((((lv + 1) / BUCKETS) * 0.16).toFixed(3));
        g.beginPath();
        for (let k = 0; k < arr.length; k += 3) { const s = arr[k + 2] * 3; g.rect(arr[k] - s / 2, arr[k + 1] - s / 2, s, s); }
        g.fill();
        }
        // bright core
        g.fillStyle = colf(a);
        g.beginPath();
        for (let k = 0; k < arr.length; k += 3) { const s = arr[k + 2]; g.rect(arr[k] - s / 2, arr[k + 1] - s / 2, s, s); }
        g.fill();
      }
    }
    } // end drawn-brain fallback

    drawCaption(g, W, H, t, cap, capH, cx, [255, 111, 174], [255, 140, 195]);
    scan(g, W, H, t);
  }
  function drawCaption(g, W, H, t, cap, capH, cx, glowRGB, textRGB) {
    if (!cap) return;
    const fs = Math.round(capH * 0.6);
    g.save();
    g.font = `${fs}px Michroma, "Arial Black", sans-serif`;
    g.textAlign = 'center'; g.textBaseline = 'middle';
    const ty = H - capH * 0.52, flick = 0.85 + 0.15 * Math.sin(t / 90) * Math.sin(t / 37);
    const tw0 = g.measureText(cap).width;
    if (tw0 > W * 0.92) g.font = `${Math.round(fs * W * 0.92 / tw0)}px Michroma, "Arial Black", sans-serif`;
    g.globalAlpha = 1; g.globalCompositeOperation = 'lighter';
    g.shadowColor = `rgba(${glowRGB},${0.6 + 0.4 * level})`; g.shadowBlur = fs * (0.35 + 0.5 * level);
    g.fillStyle = `rgba(${textRGB},${(0.75 + 0.25 * level) * flick})`;
    g.fillText(cap, cx, ty);
    g.shadowBlur = 0;
    g.fillStyle = `rgba(255,240,245,${0.45 * flick})`; g.fillText(cap, cx, ty);
    g.restore();
  }
  function scan(g, W, H, t) {
    g.globalAlpha = 1;
    g.globalCompositeOperation = 'source-over';
    g.fillStyle = 'rgba(0,0,0,0.12)';
    const step = Math.max(3, Math.round(H / 200)), off = Math.floor((t / 40) % step);
    for (let y = off; y < H; y += step) g.fillRect(0, y, W, 1);
  }
  // briefly replace the caption (e.g. when a footswitch is pressed)
  let flashText = '', flashUntil = 0;
  function flash(text, ms = 3000) { text = String(text || '').trim(); if (!text) return; flashText = text.toUpperCase(); flashUntil = performance.now() + ms; }
  function setTheme(m) { mode = m === 'bismuth' ? 'bismuth' : 'brain'; if (showing) showStart = performance.now(); }

  return {
    S, GLB, flash, nativeMotion, setZoo, ensureZoo, NEWV, get zooOn() { return zooOn; }, get zooVideo() { return zoo; }, init, attachAudio, attachExternal, setPreview, update, applyTransform, save, setTheme, primeVideo, requestMotion,
    get mode() { return mode; }, get videoReady() { return vidOK; },
    get faceDown() { return faceDown; }, get showing() { return showing; },
    _simulate(z) { onMotion({ accelerationIncludingGravity: { x: 0, y: 0, z } }); },
  };
})();
