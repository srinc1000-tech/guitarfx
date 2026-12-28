/* GuitarFX — UI, audio setup, tuner, presets, WAV export.
 * DEFAULTS and AMP_MODELS come from engine.js (loaded as a normal script before this one). */
'use strict';

const $ = (id) => document.getElementById(id);
const store = { // storage can be unavailable (private mode etc.) — never let it break the app
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
function toast(msg, ms = 2600) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), ms);
}

// ------------------------------------------------------------------ state
const NON_TONE = ['monitor', 'hush', 'bpm', 'beatsPerBar', 'metroOn', 'metroVol', 'loopSync', 'loopLevel',
  'stVol0', 'stVol1', 'stVol2', 'stVol3', 'stVol4', 'stVol5', 'stVol6', 'stVol7', 'stMute', 'stSolo', 'stArm', 'stLoop', 'stLat', 'songBars',
  'drOn', 'drVol', 'swing', 'swingMode', 'drAud'];
const TONE_KEYS = Object.keys(DEFAULTS).filter((k) => !NON_TONE.includes(k));
const params = { ...DEFAULTS, ...store.get('gfx.params', {}) };
let ctx = null, node = null, stream = null, source = null, analyser = null, wakeLock = null;
let loopInfo = { state: 'empty', len: 0, layers: 0, redo: 0, bars: 0 };

function send(msg, transfer) { if (node) node.port.postMessage(msg, transfer || []); }
let saveTimer = null;
function setParam(k, v, { push = true } = {}) {
  params[k] = v;
  if (push) send({ type: 'params', params: { [k]: v } });
  clearTimeout(saveTimer); saveTimer = setTimeout(() => store.set('gfx.params', params), 400);
}

// ------------------------------------------------------------------ pedalboard definition
const pct = { min: 0, max: 1, step: 0.01, fmt: (v) => (v * 10).toFixed(1) };
const db = (min, max) => ({ min, max, step: 0.5, fmt: (v) => (v > 0 ? '+' : '') + Number(v).toFixed(1) + ' dB' });
// Modules in signal-chain order. name = themed name, sub = plain-language effect name.
const MODULES = [
  { id: 'jar', name: 'The Jar', sub: 'input · noise gate', toggle: 'gateOn', fsLabel: 'Synapse gate', art: 'jar', controls: [
    { k: 'inputGain', label: 'Brain stem', ...db(-12, 24) },
    { k: 'gateThresh', label: 'Synapse', min: -90, max: -20, step: 1, fmt: (v) => v + ' dB' }] },
  { id: 'swell', name: 'Slow Thought', sub: 'volume swell', toggle: 'swOn', controls: [
    { k: 'swRise', label: 'Rise', min: 0, max: 1, step: 0.01, fmt: (v) => { const t = 0.05 + 1.95 * v * v; return t < 1 ? Math.round(t * 1000) + ' ms' : t.toFixed(1) + ' s'; } },
    { k: 'swSens', label: 'Sens', ...pct }] },
  { id: 'octave', name: 'Split Brain', sub: 'octave', toggle: 'ocOn', controls: [
    { k: 'ocSub', label: 'Low', ...pct }, { k: 'ocUp', label: 'High', ...pct },
    { k: 'ocDry', label: 'Guitar', ...pct }, { k: 'ocTone', label: 'Tone', ...pct }] },
  { id: 'drive', name: 'Neural Overdrive', sub: 'overdrive', toggle: 'driveOn', controls: [
    { k: 'drive', label: 'Drive', ...pct }, { k: 'driveTone', label: 'Tone', ...pct }, { k: 'driveLevel', label: 'Level', ...pct }] },
  { id: 'flanger', name: 'Mind Warp', sub: 'flanger', toggle: 'flangerOn', controls: [
    { k: 'flRate', label: 'Rate', ...pct }, { k: 'flDepth', label: 'Depth', ...pct },
    { k: 'flRegen', label: 'Feedback', ...pct }, { k: 'flMix', label: 'Mix', ...pct }] },
  { id: 'chorus', name: 'Twin Minds', sub: 'chorus', toggle: 'chorusOn', controls: [
    { k: 'chorusRate', label: 'Rate', ...pct }, { k: 'chorusDepth', label: 'Depth', ...pct }, { k: 'chorusMix', label: 'Mix', ...pct }] },
  { id: 'delay', name: 'Echo Memory', sub: 'delay', toggle: 'delayOn',
    select: { k: 'delaySync', options: [[0, 'Free time'], [1, 'Sync 1/4'], [0.75, 'Sync dotted 1/8'], [0.5, 'Sync 1/8'], [1 / 3, 'Sync 1/8 triplet'], [0.25, 'Sync 1/16']] },
    controls: [
      { k: 'delayTime', label: 'Time', min: 20, max: 2000, step: 5, fmt: (v) => v + ' ms' },
      { k: 'delayFeedback', label: 'Repeats', min: 0, max: 0.95, step: 0.01, fmt: (v) => Math.round(v * 100) + '%' },
      { k: 'delayTone', label: 'Tone', ...pct }, { k: 'delayMix', label: 'Mix', ...pct }] },
  { id: 'reverb', name: 'Deep Space', sub: 'reverb', toggle: 'reverbOn', controls: [
    { k: 'reverbSize', label: 'Size', ...pct }, { k: 'reverbDamp', label: 'Damping', ...pct }, { k: 'reverbMix', label: 'Mix', ...pct }] },
  { id: 'wah', name: 'Cerebral Wah', sub: 'wah-wah', toggle: 'wahOn', art: 'treadle',
    chan: { k: 'wahMode', options: ['Auto', 'Sweep', 'Foot'], hint: ['opens with your picking', 'sweeps by itself', 'drag the treadle to rock it'] }, cols: 3, controls: [
    { k: 'wahSens', label: 'Sens', ...pct }, { k: 'wahRate', label: 'Rate', ...pct }, { k: 'wahQ', label: 'Peak', ...pct }] },
  { id: 'amp', name: 'Cortex', sub: 'amplifier · output', toggle: 'ampOn', fsLabel: 'Amp power',
    toggle2: { k: 'monitor', label: 'Live signal' }, cabSel: true,
    chan: { k: 'ampModel', options: ['Calm', 'Excited', 'Overload', 'NAM'], hint: ['clean', 'crunch', 'lead', 'neural amp capture'] }, cols: 4, controls: [
    { k: 'ampGain', label: 'Gain', ...pct }, { k: 'bass', label: 'Bass', ...db(-12, 12) }, { k: 'mid', label: 'Mid', ...db(-12, 12) },
    { k: 'treble', label: 'Treble', ...db(-12, 12) }, { k: 'presence', label: 'Presence', ...db(-12, 12) }, { k: 'ampVolume', label: 'Volume', ...pct },
    { k: 'master', label: 'Master', ...db(-24, 6) }] },
  { id: 'pitch', name: 'Pitch Lobe', sub: 'vocal pitch correct', toggle: 'pcOn', art: 'notescreen',
    select: { k: 'pcKey', options: ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'].map((n, i) => [i, 'Key of ' + n]) },
    chan: { k: 'pcScale', options: ['All', 'Major', 'Minor'], hint: ['snap to every note', 'snap to the major scale of the key', 'snap to the minor scale of the key'] }, controls: [
    { k: 'pcSpeed', label: 'Speed', min: 0, max: 1, step: 0.01, fmt: (v) => (v < 0.02 ? 'Robot' : Math.round(300 * v * v) + ' ms') },
    { k: 'pcMix', label: 'Blend', ...pct }] },
];

const bound = []; // [{k, apply(v)}] so the UI can refresh when a preset loads
// ------------------------------------------------------------------ themes
// Spaux Brain = the original lab names above. Digital Bismuth Fuzz renames modules (same sound, new look).
const THEMES = {
  brain:   { brand: 'Loboto-<b>Tone</b>', title: 'Loboto-Tone', loop: 'Thought Loop', color: '#07090c' },
  bismuth: { brand: 'Loboto-<b>Tone</b>', title: 'Loboto-Tone', loop: 'Crystal Loop', color: '#07060c',
    mods: {
      pitch:  { name: 'Perfect Prism',  sub: 'vocal pitch correct' },
      jar:    { name: 'Seed Crystal',   sub: 'input · noise gate', fs: 'Lattice gate', k: { inputGain: 'Input', gateThresh: 'Threshold' } },
      swell:  { name: 'Crystal Bloom',  sub: 'volume swell' },
      octave: { name: 'Twin Lattice',   sub: 'octave' },
      drive:  { name: 'Bismuth Fuzz',   sub: 'overdrive' },
      flanger: { name: 'Spectral Flange', sub: 'flanger' },
      chorus: { name: 'Prism Split',    sub: 'chorus' },
      delay:  { name: 'Echo Lattice',   sub: 'delay' },
      reverb: { name: 'Oxide Cavern',   sub: 'reverb' },
      wah:    { name: 'Facet Wah',      sub: 'wah-wah' },
      amp:    { name: 'Crystal Stack',  sub: 'amplifier · output' },
    } },
};
let theme = store.get('gfx.theme', 'brain') === 'bismuth' ? 'bismuth' : 'brain';
function applyTheme(t) {
  theme = t === 'bismuth' ? 'bismuth' : 'brain';
  store.set('gfx.theme', theme);
  const T = THEMES[theme];
  document.body.dataset.theme = theme;
  document.title = T.title;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', T.color);
  document.querySelectorAll('.brand .bname').forEach((e) => { e.innerHTML = T.brand; });
  for (const m of MODULES) {
    if (!m.$) continue;
    const o = (T.mods && T.mods[m.id]) || {};
    m.$.name.textContent = o.name || m.name;
    m.$.sub.textContent = o.sub || m.sub;
    m.$.fs.textContent = o.fs || m.fsLabel || 'Engage';
    if (m.$.fs2) m.$.fs2.textContent = o.fs2 || m.toggle2.label;
    for (const c of m.controls) if (c.$kl) c.$kl.textContent = (o.k && o.k[c.k]) || c.label;
    if (m.id === 'amp' && window.NamUI) NamUI.label();
  }
  LOOP_LABEL.empty = T.loop; if (typeof updateLooper === 'function' && $('lLabel')) updateLooper(loopInfo);
  document.querySelectorAll('[data-pick-theme]').forEach((b) => b.classList.toggle('sel', b.dataset.pickTheme === theme));
  if (typeof Holo !== 'undefined') { Holo.setTheme(theme); const hc = $('hCap'); if (hc) hc.value = theme === 'bismuth' ? Holo.S.caption2 : Holo.S.caption; }
  if ($('footList') && $('footList').childElementCount) renderFootList();
}

const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };

// ---- knob: drag up/down (or scroll wheel) to turn, double-tap to reset
const ARC0 = 135, ARC = 270;
const pt = (r, deg) => { const a = (deg * Math.PI) / 180; return [32 + r * Math.cos(a), 32 + r * Math.sin(a)]; };
function arcPath(r, a0, a1) {
  const [x0, y0] = pt(r, a0), [x1, y1] = pt(r, a1);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)} A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}
function makeKnob(c) {
  const k = el('div', 'knob');
  k.dataset.k = c.k;
  k.innerHTML = `<svg viewBox="0 0 64 64"><path class="track" d="${arcPath(28, ARC0, ARC0 + ARC)}"/><path class="val"/>
    <circle class="cap" cx="32" cy="32" r="20"/><line class="ptr" x1="32" y1="32" x2="32" y2="16"/></svg>
    <div class="kv"></div><div class="kl">${c.label}</div>`;
  const val = k.querySelector('.val'), ptr = k.querySelector('.ptr'), kv = k.querySelector('.kv');
  const norm = (v) => (v - c.min) / (c.max - c.min);
  const apply = (v) => {
    const n = Math.max(0, Math.min(1, norm(Number(v)))), a = ARC0 + ARC * n;
    val.setAttribute('d', n > 0.002 ? arcPath(28, ARC0, a) : '');
    const [x, y] = pt(17, a); ptr.setAttribute('x2', x.toFixed(2)); ptr.setAttribute('y2', y.toFixed(2));
    kv.textContent = c.fmt(Number(v));
  };
  const setFromNorm = (n) => {
    n = Math.max(0, Math.min(1, n));
    let v = c.min + n * (c.max - c.min);
    v = Math.round(v / c.step) * c.step; v = Number(v.toFixed(4));
    if (v !== params[c.k]) { setParam(c.k, v); apply(v); }
  };
  let startY = 0, startN = 0, moved = false, lastTap = 0, hideT = null;
  const show = () => { k.classList.add('active'); clearTimeout(hideT); };
  const hide = () => { hideT = setTimeout(() => k.classList.remove('active'), 900); };
  k.addEventListener('pointerdown', (e) => { k.setPointerCapture(e.pointerId); startY = e.clientY; startN = norm(params[c.k]); moved = false; show(); });
  k.addEventListener('pointermove', (e) => {
    if (!k.hasPointerCapture(e.pointerId)) return;
    const dy = startY - e.clientY;
    if (Math.abs(dy) > 3) moved = true;
    if (moved) setFromNorm(startN + dy / 160);
  });
  k.addEventListener('pointerup', () => {
    hide();
    if (moved) return;
    const now = performance.now();
    if (now - lastTap < 350) { setParam(c.k, DEFAULTS[c.k]); apply(DEFAULTS[c.k]); show(); hide(); }
    lastTap = now;
  });
  k.addEventListener('wheel', (e) => { e.preventDefault(); show(); setFromNorm(norm(params[c.k]) - Math.sign(e.deltaY) * 0.02); hide(); }, { passive: false });
  bound.push({ k: c.k, apply });
  return k;
}

const JAR_SVG = `<svg class="jarart" viewBox="0 0 140 160" aria-hidden="true">
  <rect x="44" y="2" width="52" height="7" rx="2" fill="#7f8e95"/>
  <rect x="30" y="8" width="80" height="12" rx="3" fill="#a7b4ba"/>
  <rect x="30" y="16" width="80" height="4" fill="#5e6a70"/>
  <g class="spark" stroke="#9ff" stroke-width="1.6" fill="none"><path d="M50 9 l-4 -4 l4 1 l-3 -5"/><path d="M90 9 l4 -4 l-4 1 l3 -5"/></g>
  <rect x="24" y="20" width="92" height="118" rx="16" fill="#061614" stroke="#b9e9df" stroke-opacity="0.55" stroke-width="2"/>
  <rect class="fluid" x="27" y="34" width="86" height="101" rx="13" fill="url(#fluidgrad)"/>
  <path d="M27 36 q11 -4 21 0 t21 0 t22 0 t22 0" stroke="#7ff7de" stroke-opacity="0.6" stroke-width="1.5" fill="none"/>
  <line x1="70" y1="20" x2="70" y2="62" stroke="#c7d3d8" stroke-width="2"/>
  <g class="braing">
    <path d="M70 120 q-4 8 0 16" stroke="#d9558f" stroke-width="7" stroke-linecap="round" fill="none"/>
    <g fill="url(#braingrad)" stroke="#a8336b" stroke-width="1">
      <path d="M70 64 C52 60 38 72 40 88 C30 96 36 114 50 114 C56 124 70 122 70 116 C70 122 84 124 90 114 C104 114 110 96 100 88 C102 72 88 60 70 64 Z"/>
    </g>
    <g stroke="#b13a73" stroke-width="1.6" fill="none" stroke-linecap="round" opacity="0.8">
      <path d="M70 66 C67 80 73 96 70 116"/>
      <path d="M50 76 q8 2 6 10 q-2 7 6 9"/><path d="M45 96 q8 -2 10 6 q2 6 9 4"/><path d="M54 108 q4 -6 10 -3"/>
      <path d="M90 76 q-8 2 -6 10 q2 7 -6 9"/><path d="M95 96 q-8 -2 -10 6 q-2 6 -9 4"/><path d="M86 108 q-4 -6 -10 -3"/>
    </g>
    <circle cx="70" cy="64" r="3" fill="#c7d3d8"/>
  </g>
  <circle class="bub" cx="40" cy="132" r="2.5" fill="#bffbee"/><circle class="bub" cx="98" cy="130" r="2" fill="#bffbee"/>
  <circle class="bub" cx="84" cy="134" r="1.6" fill="#bffbee"/><circle class="bub" cx="55" cy="133" r="1.8" fill="#bffbee"/>
  <rect x="24" y="20" width="92" height="118" rx="16" fill="url(#glassgrad)"/>
  <rect x="20" y="136" width="100" height="18" rx="4" fill="#2b353b"/>
  <circle cx="40" cy="145" r="3" fill="#ffb547"/><circle cx="52" cy="145" r="3" fill="#34f0c8"/><circle cx="64" cy="145" r="3" fill="#ff6fae"/>
  <rect x="80" y="141" width="30" height="8" rx="2" fill="#0b0f11"/>
</svg>`;

// Digital Bismuth Fuzz input module art: an isometric hopper crystal with stepped spiral faces
const CRYSTAL_SVG = (() => {
  const face = (pts, n, cols, cls) => { // nested, shrinking copies of a parallelogram face = hopper steps
    const [a, b, c, d] = pts, cx = (a[0] + c[0]) / 2, cy = (a[1] + c[1]) / 2;
    let out = '';
    for (let i = 0; i < n; i++) {
      const k = 1 - i / (n + 0.6), P = (p) => `${(cx + (p[0] - cx) * k).toFixed(1)},${(cy + (p[1] - cy) * k).toFixed(1)}`;
      out += `<polygon class="${cls}" points="${P(a)} ${P(b)} ${P(c)} ${P(d)}" fill="${cols[i % cols.length]}" stroke="#1a1024" stroke-width="0.8"/>`;
    }
    return out;
  };
  const top = [[70, 18], [118, 42], [70, 66], [22, 42]], left = [[22, 42], [70, 66], [70, 128], [22, 104]], right = [[70, 66], [118, 42], [118, 104], [70, 128]];
  return `<svg class="crystalart" viewBox="0 0 140 160" aria-hidden="true">
  <defs><linearGradient id="bisgold" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffe9b0"/><stop offset="1" stop-color="#c9963f"/></linearGradient></defs>
  <g class="cglow">
  ${face(top, 6, ['url(#bisgold)', '#d58bff', '#8f7bff', '#5fb4ff', '#9b6bff', '#ffd58a'], 'ct')}
  ${face(left, 6, ['#e7c27a', '#b46cff', '#6f8dff', '#43c9ff', '#7d5cff', '#3a2a66'], 'cl')}
  ${face(right, 6, ['#f0d08a', '#ff8fd4', '#a879ff', '#5aa8ff', '#47e0d0', '#2c2350'], 'cr')}
  </g>
  <g class="glint" fill="#fff"><path d="M101 40 l2 -7 l2 7 l7 2 l-7 2 l-2 7 l-2 -7 l-7 -2z"/></g>
  <rect x="20" y="136" width="100" height="18" rx="2" fill="#1d1628"/>
  <circle cx="40" cy="145" r="3" fill="#ffd58a"/><circle cx="52" cy="145" r="3" fill="#c792ff"/><circle cx="64" cy="145" r="3" fill="#6fc8ff"/>
  <rect x="80" y="141" width="30" height="8" rx="1" fill="#0b0810"/>
</svg>`;
})();

// wah treadle: shows where the wah is, and dragging it rocks the pedal (switches to Foot mode)
function makeTreadle() {
  const t = el('div', 'treadle', `<svg viewBox="0 0 160 74" aria-hidden="true">
    <rect class="tbase" x="10" y="52" width="140" height="16" rx="4"/>
    <g class="rocker"><rect class="tplate" x="14" y="30" width="132" height="16" rx="5"/>
      <g class="tgrip">${Array.from({ length: 9 }, (_, i) => `<rect x="${26 + i * 12.5}" y="33" width="6" height="10" rx="2"/>`).join('')}</g></g>
    <path class="thinge" d="M72 52 L80 44 L88 52 Z"/>
  </svg><div class="tlab">heel · drag · toe</div>`);
  let y0 = 0, p0 = 0, drag = false;
  t.addEventListener('pointerdown', (e) => { drag = true; y0 = e.clientY; p0 = params.wahPos; t.setPointerCapture(e.pointerId);
    if ((params.wahMode | 0) !== 2) { setParam('wahMode', 2); refreshUI(); } });
  t.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const v = Math.max(0, Math.min(1, p0 + (y0 - e.clientY) / 90));
    setParam('wahPos', v); t.closest('.pedal').style.setProperty('--wah', v.toFixed(3));
  });
  const end = () => { drag = false; }; t.addEventListener('pointerup', end); t.addEventListener('pointercancel', end);
  return t;
}
function updateWahEnabled() {
  const mode = params.wahMode | 0;
  document.querySelector('.knob[data-k="wahSens"]')?.classList.toggle('disabled', mode !== 0);
  document.querySelector('.knob[data-k="wahRate"]')?.classList.toggle('disabled', mode !== 1);
}

// ------------------------------------------------------------------ brain-theme pedal artwork (circuit traces, scope screens)
// Drawn in a 170 x 318 box behind each pedal's controls; colour comes from the pedal's --acc.
const DECO = (() => {
  const S = (inner) => `<svg viewBox="0 0 170 318" preserveAspectRatio="none" aria-hidden="true">${inner}</svg>`;
  const bars = '<path class="trim" d="M44 1h82l-6 4H50z"/><path class="trim" d="M44 317h82l-6-4H50z"/>';
  const pad = (x, y) => `<circle class="pad" cx="${x}" cy="${y}" r="1.8"/>`;
  const silk = (x, y, n) => Array.from({ length: n }, (_, i) => `<rect class="silk" x="${x}" y="${y + i * 4}" width="${10 + ((i * 7) % 9)}" height="1.4"/>`).join('');
  // vertical bundles that branch towards a knob row
  const bundle = (x0, y0, y1, dir) => [0, 6, 12].map((dx, i) => {
    const x = x0 + dx, xe = x + dir * (6 + i * 3), ym = y0 + (y1 - y0) * (0.35 + i * 0.12);
    return `<path class="tr" d="M${x} ${y0}V${ym}L${xe} ${ym + 8}V${y1}"/>${pad(xe, y1)}`;
  }).join('');
  const scope = (y, h, wave) => `<g class="scr"><rect x="16" y="${y}" width="138" height="${h}" rx="4"/>` +
    [1, 2, 3].map((k) => `<path class="grid" d="M16 ${y + h * k / 4}h138"/>`).join('') +
    [1, 2, 3, 4, 5].map((k) => `<path class="grid" d="M${16 + 23 * k} ${y}v${h}"/>`).join('') + wave + '</g>';
  const sine = (y, amp, per, cls = 'wv') => {
    let d = `M-${per} ${y}`;
    for (let x = -per; x < 170 + per * 2; x += per / 2) d += ` q${per / 4} ${(((x / (per / 2)) & 1) ? amp : -amp) * 2} ${per / 2} 0`;
    return `<g class="${cls}"><path d="${d}"/></g>`;
  };
  return {
    jar: S(bars + '<rect class="glass" x="12" y="54" width="146" height="122" rx="10"/>' +
      '<path class="hud" d="M12 70v-6a10 10 0 0 1 10-10h8M158 70v-6a10 10 0 0 0-10-10h-8M12 160v6a10 10 0 0 0 10 10h8M158 160v6a10 10 0 0 1-10 10h-8"/>' +
      [0, 1, 2, 3, 4].map((i) => `<path class="tick" d="M153 ${82 + i * 16}h5M12 ${82 + i * 16}h5"/>`).join('')),
    swell: S(bars + silk(14, 74, 5) + silk(134, 74, 5) + bundle(46, 76, 104, -1) + bundle(106, 76, 104, 1) +
      bundle(46, 200, 240, -1) + bundle(106, 200, 240, 1) + silk(14, 214, 4) + silk(134, 214, 4)),
    octave: S(bars + scope(70, 34, sine(87, 11, 80, 'wv mov2')) + scope(214, 34, sine(231, 7, 20, 'wv mov')) + '<path class="neon thin" d="M6 87V231M164 87V231"/>'),
    drive: S(bars + '<path class="neon" d="M170 54 150 74V130L30 250V318"/><path class="neon thin" d="M170 70 158 82V138L42 254V318"/>' +
      '<path class="neon" d="M0 96 20 116V150"/><circle class="tr" cx="26" cy="78" r="7"/><circle class="tr" cx="26" cy="78" r="3"/>' + silk(40, 74, 3) + silk(110, 232, 4)),
    flanger: S(bars + scope(70, 34, sine(87, 8, 34, 'wv mov')) + scope(214, 34, sine(231, 10, 56, 'wv mov2'))),
    chorus: S(bars + '<path class="neon" d="M4 40V280"/>' +
      `<g class="eq">${Array.from({ length: 28 }, (_, i) => { const h = 4 + Math.round(16 * Math.abs(Math.sin(i * 0.7) * Math.cos(i * 0.23))); return `<rect x="${14 + i * 5}" y="${88 - h}" width="3" height="${h * 2}"/>`; }).join('')}</g>` +
      sine(232, 9, 60, 'wv mov') + sine(232, 7, 46, 'wv wv2 mov2')),
    delay: S(bars + '<path class="neon thin" d="M6 60V258M164 60V258"/>' +
      [0, 1, 2, 3, 4].map((i) => `<circle class="pad" cx="6" cy="${80 + i * 40}" r="${2.6 - i * 0.4}"/><circle class="pad" cx="164" cy="${100 + i * 36}" r="${2.6 - i * 0.4}"/>`).join('')),
    reverb: S(bars + '<ellipse class="tr" cx="85" cy="92" rx="66" ry="16"/><ellipse class="tr" cx="85" cy="92" rx="44" ry="9"/><circle class="pad" cx="151" cy="92" r="2.5"/>' +
      '<ellipse class="tr" cx="85" cy="236" rx="60" ry="12"/>'),
    wah: S(bars + bundle(14, 70, 110, 1) + bundle(138, 70, 110, -1) + silk(150, 230, 4)),
    pitch: S(bars + bundle(20, 200, 250, 1) + bundle(132, 200, 250, -1) + silk(14, 70, 3)),
  };
})();
function buildBoard() {
  const board = $('board');
  for (const m of MODULES) {
    const p = el('section', 'pedal ' + m.id);
    if (DECO[m.id]) p.appendChild(el('div', 'pdeco', DECO[m.id]));
    const isAmp = m.id === 'amp';
    const host = isAmp ? el('div', 'panel') : p;
    const head = el('div', 'phead', `<i class="led"></i><div class="pname">${m.name}</div><div class="psub">${m.sub}</div>`);
    m.$ = { name: head.querySelector('.pname'), sub: head.querySelector('.psub') };
    if (isAmp) { host.appendChild(head); host.appendChild(el('div', 'tubes', '<i></i><i></i><i></i><i></i>')); p.appendChild(host); }
    else p.appendChild(head);
    if (m.art === 'jar') { p.appendChild(el('div', '', JAR_SVG).firstElementChild); p.appendChild(el('div', '', CRYSTAL_SVG).firstElementChild); }
    if (m.art === 'cone') p.appendChild(el('div', 'cone', '<i></i>'));
    if (m.art === 'treadle') p.appendChild(makeTreadle());
    if (m.art === 'notescreen') p.appendChild(el('div', 'notescreen', '<b class="nnote">–</b><div class="nbar"><i></i></div><span class="nhint">sing a note</span>'));
    if (m.chan) {
      const row = el('div', 'chan');
      const btns = m.chan.options.map((name, i) => {
        const b = el('button', '', name); b.title = m.chan.hint[i];
        b.addEventListener('click', () => { const again = isAmp && i === 3 && (params.ampModel | 0) === 3; setParam(m.chan.k, i); apply(i); if (isAmp && window.NamUI) NamUI.changed(again); });
        if (isAmp && i === 3) { b.id = 'namChan'; b.hidden = true; }   // shown by nam.js when the app can run it
        row.appendChild(b); return b;
      });
      const apply = (v) => { btns.forEach((b, i) => b.classList.toggle('sel', i === (v | 0))); updateWahEnabled(); };
      bound.push({ k: m.chan.k, apply });
      if (m.cabSel) { // speaker cabinet lives inside the amp: Off / 1x12 / 4x12
        row.classList.add('two');
        row.appendChild(el('span', 'chlab', 'CAB'));
        const opts = [['Off', 'no cabinet sim'], ['1×12', 'open-back combo'], ['4×12', 'closed-back stack']];
        const cb = opts.map(([name, hint], i) => {
          const b = el('button', '', name); b.title = hint;
          b.addEventListener('click', () => { if (i === 0) setParam('cabOn', false); else { setParam('cabOn', true); setParam('cabType', i - 1); } applyCab(); });
          row.appendChild(b); return b;
        });
        const applyCab = () => { const sel = params.cabOn ? 1 + (params.cabType | 0) : 0; cb.forEach((b, i) => b.classList.toggle('sel', i === sel)); };
        bound.push({ k: 'cabOn', apply: applyCab }, { k: 'cabType', apply: applyCab });
      }
      host.appendChild(row);
    }
    if (m.select) {
      const sel = el('select');
      m.select.options.forEach(([v, name]) => { const o = el('option', '', name); o.value = v; sel.appendChild(o); });
      const apply = (v) => { let best = 0; m.select.options.forEach(([ov], i) => { if (Math.abs(ov - v) < 1e-3) best = i; }); sel.selectedIndex = best; updateDelayTimeEnabled(); };
      sel.addEventListener('change', () => { setParam(m.select.k, Number(sel.value)); updateDelayTimeEnabled(); });
      bound.push({ k: m.select.k, apply }); host.appendChild(sel);
    }
    if (m.controls.length) {
      const cols = m.cols || (m.controls.length === 1 ? 1 : 2);
      const grid = el('div', 'knobs k' + cols);
      m.controls.forEach((c) => { const k = makeKnob(c); c.$kl = k.querySelector('.kl'); grid.appendChild(k); });
      host.appendChild(grid);
    }
    // footswitch
    const fs = el('button', 'fs'); fs.setAttribute('aria-label', (m.fsLabel || m.name) + ' on/off');
    const lab = el('div', 'fslab', m.fsLabel || 'Engage'); m.$.fs = lab;
    const apply = (v) => p.classList.toggle('on', !!v);
    fs.addEventListener('click', () => { if (PRO_TOGGLES[m.id] && needPro()) return; const v = !params[m.toggle]; setParam(m.toggle, v); apply(v); if (navigator.vibrate) navigator.vibrate(12); });
    bound.push({ k: m.toggle, apply });
    if (isAmp) {
      const f = el('div', 'ampfoot'); f.append(fs, lab);
      if (m.toggle2) { // second footswitch (live signal on/off)
        const t2 = m.toggle2, fs2 = el('button', 'fs fs2'); fs2.setAttribute('aria-label', t2.label + ' on/off');
        const lab2 = el('div', 'fslab', t2.label); m.$.fs2 = lab2;
        const apply2 = (v) => p.classList.toggle('live', !!v);
        fs2.addEventListener('click', () => { const v = !params[t2.k]; setParam(t2.k, v); apply2(v); if (navigator.vibrate) navigator.vibrate(12); });
        bound.push({ k: t2.k, apply: apply2 });
        f.append(fs2, lab2);
      }
      p.appendChild(f);
    }
    else { p.append(fs, lab); }
    if (PRO_TOGGLES[m.id]) {
      p.classList.add('propedal');
      const lc = el('button', 'lockcover', '<b><svg viewBox="0 0 12 14" width="10" height="12"><rect x="1" y="6" width="10" height="8" rx="1.5" fill="currentColor"/><path d="M3.5 6V4a2.5 2.5 0 0 1 5 0v2" stroke="currentColor" stroke-width="1.6" fill="none"/></svg>PRO</b>');
      lc.setAttribute('aria-label', 'Pro pedal: unlock Pro');
      lc.addEventListener('click', () => openUpgrade(`${m.$.name.textContent} is a Pro pedal`));
      p.appendChild(lc);
    }
    board.appendChild(p);
  }
}
function updateDelayTimeEnabled() {
  const k = document.querySelector('.knob[data-k="delayTime"]');
  if (k) k.classList.toggle('disabled', params.delaySync > 0);
}
function refreshUI() {
  for (const b of bound) b.apply(params[b.k]);
  $('bpmVal').textContent = params.bpm;
  $('metroOn').checked = params.metroOn; $('loopSync').checked = params.loopSync;
  $('bpb').value = params.beatsPerBar; $('bpbOut').textContent = params.beatsPerBar;
  $('metroVol').value = params.metroVol; $('mvOut').textContent = (params.metroVol * 10).toFixed(1);
  $('loopLevel').value = params.loopLevel;
  buildBeatDots(); updateDelayTimeEnabled(); updateWahEnabled();
}

// ------------------------------------------------------------------ presets
const FACTORY = {
  'Clean Sparkle': { ampModel: 0, ampGain: 0.35, treble: 2, presence: 1, cabType: 0, chorusOn: true, chorusRate: 0.35, chorusDepth: 0.6, chorusMix: 0.5, reverbOn: true, reverbMix: 0.25, reverbSize: 0.6 },
  'Blues Crunch': { ampModel: 1, ampGain: 0.45, mid: 2, cabType: 0, driveOn: true, drive: 0.3, driveTone: 0.45, driveLevel: 0.55, reverbOn: true, reverbMix: 0.15 },
  'Classic Rock': { ampModel: 1, ampGain: 0.8, bass: 1, mid: 1, treble: 1, cabType: 1, delayOn: true, delayTime: 380, delayFeedback: 0.25, delayMix: 0.18, reverbMix: 0.12 },
  'High Gain': { ampModel: 2, ampGain: 0.7, bass: 2, mid: -3, treble: 1, presence: 2, cabType: 1, gateThresh: -50, driveOn: true, drive: 0.15, driveTone: 0.6, driveLevel: 0.75, reverbMix: 0.08 },
  'Ambient Swell': { ampModel: 0, ampGain: 0.3, cabType: 0, chorusOn: true, chorusRate: 0.2, chorusDepth: 0.7, chorusMix: 0.5, delayOn: true, delaySync: 0.75, delayFeedback: 0.55, delayTone: 0.4, delayMix: 0.4, reverbOn: true, reverbSize: 0.92, reverbDamp: 0.3, reverbMix: 0.45 },
  'Violin Swells': { ampModel: 0, ampGain: 0.35, swOn: true, swRise: 0.55, swSens: 0.5, delayOn: true, delayTime: 420, delayFeedback: 0.45, delayMix: 0.3, reverbOn: true, reverbSize: 0.8, reverbMix: 0.35 },
  'Bass Guitar': { ocOn: true, ocSub: 1, ocUp: 0, ocDry: 0.05, ocTone: 0.5, ampOn: false, cabOn: false, reverbOn: false },
  'Shimmer Octaves': { ampModel: 0, ampGain: 0.35, ocOn: true, ocSub: 0.2, ocUp: 0.6, ocDry: 0.8, ocTone: 0.85, chorusOn: true, chorusMix: 0.35, reverbOn: true, reverbSize: 0.85, reverbMix: 0.35 },
  'Funky Auto-Wah': { ampModel: 0, ampGain: 0.4, cabType: 0, wahOn: true, wahMode: 0, wahSens: 0.6, wahQ: 0.6, reverbOn: true, reverbMix: 0.12 },
  'Robot Vocal': { pcOn: true, pcSpeed: 0, pcScale: 0, pcMix: 1, driveOn: false, ampOn: false, cabOn: false, gateOn: true, gateThresh: -50,
    delayOn: true, delayTime: 260, delayFeedback: 0.2, delayMix: 0.15, reverbOn: true, reverbMix: 0.2 },
  'Natural Vocal': { pcOn: true, pcSpeed: 0.45, pcScale: 0, pcMix: 1, driveOn: false, ampOn: false, cabOn: false, gateOn: true, gateThresh: -55,
    reverbOn: true, reverbSize: 0.45, reverbMix: 0.22 },
  'Jet Flanger': { ampModel: 1, ampGain: 0.6, cabType: 1, driveOn: true, drive: 0.35, flangerOn: true, flRate: 0.2, flDepth: 0.85, flRegen: 0.7, flMix: 0.8, reverbMix: 0.12 },
};
let userPresets = store.get('gfx.presets', {});
function toneOf(obj) { const t = {}; for (const k of TONE_KEYS) t[k] = obj[k] ?? DEFAULTS[k]; return t; }
function fillPresetSelect(selected) {
  const sel = $('selPreset'); sel.innerHTML = '';
  const add = (group, names, prefix) => {
    const g = document.createElement('optgroup'); g.label = group;
    for (const n of names) { const o = document.createElement('option'); o.value = prefix + n; o.textContent = (prefix === 'f:' && !isPro() && needsPro(FACTORY[n]) ? '🔒 ' : '') + n; g.appendChild(o); }
    sel.appendChild(g);
  };
  sel.appendChild(Object.assign(document.createElement('option'), { value: '', textContent: '— Current sound —' }));
  add('Factory', Object.keys(FACTORY), 'f:');
  if (Object.keys(userPresets).length) add('My presets', Object.keys(userPresets).sort(), 'u:');
  sel.value = selected || '';
}
function loadPreset(key) {
  let t;
  if (key.startsWith('f:')) {
    if (!isPro() && needsPro(FACTORY[key.slice(2)])) { $('selPreset').value = store.get('gfx.lastPreset', '') || ''; openUpgrade(`The “${key.slice(2)}” preset uses Pro pedals`); return; }
    t = toneOf({ ...DEFAULTS, ...FACTORY[key.slice(2)] });
  }
  else if (key.startsWith('u:')) t = toneOf(userPresets[key.slice(2)]);
  if (!t) return;
  Object.assign(params, t);
  send({ type: 'params', params: t });
  store.set('gfx.params', params); store.set('gfx.lastPreset', key);
  refreshUI();
  if (window.NamUI) { const u = key.startsWith('u:') && userPresets[key.slice(2)]; if (u && typeof u._nam === 'string') NamUI.select(u._nam); NamUI.changed(false); }
  if (enforceFree()) toast('Pro pedals in this preset were switched off (free version)', 3500);
}
function savePreset() {
  const cur = $('selPreset').value;
  const name = prompt('Preset name', cur.startsWith('u:') ? cur.slice(2) : '');
  if (!name) return;
  if (!isPro() && !(name.trim().slice(0, 40) in userPresets) && Object.keys(userPresets).length >= FREE_PRESETS) { openUpgrade(`The free version keeps ${FREE_PRESETS} of your own presets`); return; }
  const up = userPresets[name.trim().slice(0, 40)] = toneOf(params);
  if ((params.ampModel | 0) === 3 && window.NamUI) up._nam = NamUI.current;   // remember which capture
  store.set('gfx.presets', userPresets);
  fillPresetSelect('u:' + name.trim().slice(0, 40)); toast('Preset saved');
}
function deletePreset() {
  const cur = $('selPreset').value;
  if (!cur.startsWith('u:')) { toast('Pick one of your own presets to delete'); return; }
  if (!confirm(`Delete preset "${cur.slice(2)}"?`)) return;
  delete userPresets[cur.slice(2)]; store.set('gfx.presets', userPresets); fillPresetSelect(''); toast('Deleted');
}
function exportPresets() {
  const data = { app: 'GuitarFX', version: 1, current: toneOf(params), presets: userPresets };
  download(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), 'guitarfx-presets.json');
}
async function importPresets(file) {
  if (needPro('Importing presets is part of Pro')) return;
  try {
    const data = JSON.parse(await file.text());
    const incoming = data.presets || {};
    let n = 0;
    for (const [name, p] of Object.entries(incoming)) { if (p && typeof p === 'object') { userPresets[String(name).slice(0, 40)] = toneOf(p); n++; } }
    store.set('gfx.presets', userPresets); fillPresetSelect(''); toast(`Imported ${n} preset${n === 1 ? '' : 's'}`);
  } catch { toast('That file is not a GuitarFX preset file'); }
}


// ------------------------------------------------------------------ Loboto-Tone Pro (one-time unlock)
// Free: The Jar, Overdrive, Reverb, Amp + cab, tuner, metronome, looper (30 s loops), hologram, 3 own presets.
// Pro: vocal pitch correct, flanger, chorus, delay, wah, Digital Bismuth Fuzz theme, unlimited loops and presets, recording, WAV export.
const PRO_TOGGLES = { pitch: 'pcOn', flanger: 'flangerOn', chorus: 'chorusOn', delay: 'delayOn', wah: 'wahOn', swell: 'swOn', octave: 'ocOn' };
const FREE_LOOP_SECONDS = 30, FREE_PRESETS = 3;
const HAS_BILLING = !!(window.NativeAudio && NativeAudio.proState);
let proState = HAS_BILLING ? String(NativeAudio.proState()) : 'unavailable'; // pro | free | pending | unavailable
// Everything is unlocked for everyone until Pro goes on sale. Set this to false when ready to monetize.
const PRO_OPEN = true;
const isPro = () => PRO_OPEN || proState === 'pro' || store.get('gfx.devPro', false) === true;
const needsPro = (t) => Object.values(PRO_TOGGLES).some((k) => t[k]);
function enforceFree() {
  document.body.classList.toggle('pro', isPro());
  if (isPro()) return false;
  const off = {};
  for (const k of Object.values(PRO_TOGGLES)) if (params[k]) off[k] = false;
  if (!Object.keys(off).length) return false;
  Object.assign(params, off); send({ type: 'params', params: off }); store.set('gfx.params', params); refreshUI();
  return true;
}
/** true = blocked (and the upgrade sheet is shown); false = go ahead */
function needPro(why) { if (isPro()) return false; openUpgrade(why); return true; }
function proPrice() { try { return HAS_BILLING ? String(NativeAudio.proPrice() || '') : ''; } catch { return ''; } }
function updateProUI() {
  const pro = isPro();
  document.body.classList.toggle('pro', pro);
  const price = proPrice();
  const buy = $('btnBuy');
  if (HAS_BILLING) {
    buy.disabled = proState === 'pending';
    buy.textContent = proState === 'pending' ? 'Payment pending…' : 'Unlock Pro' + (price ? ' · ' + price : '');
  } else { buy.disabled = true; buy.textContent = 'Get Pro in the Android app'; }
  $('btnRestore').hidden = !HAS_BILLING;
  $('proStatus').textContent = pro ? (proState === 'pro' ? 'Pro is unlocked. Thank you!' : PRO_OPEN ? 'All Pro features are unlocked for now.' : 'Pro is unlocked on this device (developer unlock).')
    : proState === 'pending' ? 'Your payment is pending. Pro unlocks as soon as it goes through.'
    : 'Free version. Pro adds four pedals, the Digital Bismuth Fuzz theme, unlimited loops and presets, and recording.';
  $('btnProDrawer').hidden = pro;
  fillPresetSelect($('selPreset').value);
}
function openUpgrade(why) {
  $('upWhy').textContent = why || 'Unlock everything in Loboto-Tone';
  updateProUI(); $('upgrade').hidden = false;
}
function closeUpgrade() { $('upgrade').hidden = true; }
window.onProChanged = (state) => {
  const was = isPro(); proState = String(state);
  updateProUI(); enforceFree();
  if (!was && isPro()) { closeUpgrade(); toast('Loboto-Tone Pro unlocked. Enjoy!', 3500); }
  else if (proState === 'pending') toast('Payment pending. Pro unlocks when it goes through.', 4000);
};
// ------------------------------------------------------------------ app updates (Android app from the website only)
let upd = null, updLater = 0;
const updCanAuto = () => upd.auto && upd.silent && upd.allowed;
function showUpdate() {
  $('updSec').hidden = !upd; if (!upd) return;
  const b = upd.build, can = updCanAuto();
  $('updText').textContent = `This is build ${upd.mine}. ` + ({
    idle: '', checking: 'Looking for a newer one…', latest: 'It is the newest.', downloading: `Downloading build ${b}… ${upd.percent}%`,
    installing: `Installing build ${b}… The app closes; open it again in a few seconds.`,
    ready: `Build ${b} is ready. ` + (can ? 'It installs after you leave the app, or tap to do it now.' : upd.allowed ? 'Tap Update now.' : 'Tap Update now, then allow Loboto-Tone to install its own updates. Android asks this once.'),
    error: 'Could not check just now. Is the phone online?',
  }[upd.status] || '');
  const busy = ['checking', 'downloading', 'installing'].includes(upd.status);
  $('updBtn').disabled = busy; $('updBtn').textContent = upd.status === 'ready' ? 'Update now' : 'Check for updates';
  $('updAuto').checked = upd.auto;
  // ask in the open only when it can't do it alone, and not while someone is playing
  $('updBarText').textContent = `Build ${b} of Loboto-Tone is ready.`;
  $('updBar').hidden = !(upd.status === 'ready' && upd.auto && !can && updLater !== b) || (typeof Holo !== 'undefined' && Holo.showing);
}
window.onUpdate = (s) => { upd = s; showUpdate(); if (s.updated) toast(`Loboto-Tone updated itself to build ${s.mine}`, 4000); };
function updateNow() { if (upd.status === 'ready') NativeAudio.updInstall(); else NativeAudio.updCheck(); }
function setupUpdates() {
  if (!window.NativeAudio || !NativeAudio.updState) return;
  const s = NativeAudio.updState(); if (!s) return;   // Google Play version
  window.onUpdate(JSON.parse(s));
  $('updBtn').addEventListener('click', updateNow); $('updBarYes').addEventListener('click', updateNow);
  $('updBarNo').addEventListener('click', () => { updLater = upd.build; showUpdate(); });
  $('updAuto').addEventListener('change', (e) => NativeAudio.updAuto(e.target.checked));
  let last = null;
  setInterval(() => {   // tells the app whether closing it would lose something
    const st = window.StudioUI && StudioUI._state, safe = !loopInUse() && !$('btnRec').classList.contains('on') && !(st && (st.dirty || st.st));
    if (safe !== last) NativeAudio.updSafe(last = safe);
  }, 500);
}
// ------------------------------------------------------------------ why it stopped (Android app)
if (window.NativeAudio && NativeAudio.diary) {
  const read = () => { try { return JSON.parse(NativeAudio.diary()); } catch { return []; } };
  const show = () => {
    const l = read(); $('diarySec').hidden = false; $('diaryCopy').hidden = !l.length;
    $('diaryText').textContent = l.length ? l.slice(-6).reverse().map((x) => `${x.when}: ${x.text}.`).join('\n') : 'Nothing noted yet. If the app closes or the sound stops, the reason appears here.';
  };
  $('diaryText').style.whiteSpace = 'pre-line'; show(); setInterval(() => { if ($('drawer').classList.contains('open')) show(); }, 3000);
  $('diaryCopy').addEventListener('click', () => {
    NativeAudio.copyText(`Loboto-Tone ${NativeAudio.version()}\n${navigator.userAgent}\n` + read().map((x) => `${x.when} ${x.text}${x.detail ? '\n' + x.detail : ''}`).join('\n\n')); toast('Report copied', 2500);
  });
  const c = NativeAudio.lastClose(); if (c) setTimeout(() => toast(`Loboto-Tone closed by itself last time: ${c}. The reason is in the settings menu, under Why it stopped`, 7000), 1500);
}
// Android's Back: close what is on top; on the pedalboard it takes two, so a stray swipe can't end a session. true = stay in the app
let backT = -1e9;
window.onBack = () => {
  markActive();
  if (typeof Holo !== 'undefined' && Holo.showing) { Holo.setPreview(false); return true; }   // face down: always a stray touch
  const shut = [...document.querySelectorAll('#footPrompt, #tuner, #upgrade, #namScreen, #footScreen')].find((e) => !e.hidden);
  if (shut) { const b = { tuner: 'tClose', upgrade: 'upClose', namScreen: 'namBack', footScreen: 'footBack', footPrompt: 'fpCancel' }[shut.id]; if (b) $(b).click(); else shut.querySelector('button')?.click(); return true; }
  if ($('drawer').classList.contains('open')) { $('drawerClose').click(); return true; }
  for (const [box, btn] of [['stMenu', 'stMenuClose'], ['stKeys', 'kbClose'], ['studio', 'stBack']]) { const e = $(box); if (e && !e.hidden && e.offsetWidth && $(btn)) { $(btn).click(); return true; } }
  if (performance.now() - backT < 2500) return false;
  backT = performance.now(); toast('Swipe or press Back once more to close Loboto-Tone', 2500); return true;
};
let verTaps = 0, verT = 0;
function versionTap() { // 7 quick taps on the version line = developer unlock on this device
  const now = performance.now(); verTaps = now - verT < 800 ? verTaps + 1 : 1; verT = now;
  if (verTaps < 7) return;
  verTaps = 0;
  if (PRO_OPEN) { toast('Pro is already unlocked for everyone', 3000); return; }
  const on = !store.get('gfx.devPro', false); store.set('gfx.devPro', on);
  toast(on ? 'Developer unlock: Pro is on for this device' : 'Developer unlock off', 3000);
  updateProUI(); enforceFree(); if (!isPro() && theme === 'bismuth') applyTheme('brain');
}

// ------------------------------------------------------------------ animal screensaver
// When the phone is face down showing the hologram and nobody has played or pressed anything for a while,
// the hologram changes to the Holo Zoo animals; any note, footswitch or tap brings the brain / crystal back.
let lastAct = performance.now();
function markActive() { lastAct = performance.now(); }
addEventListener('pointerdown', markActive, true);
setInterval(() => {
  if (typeof Holo === 'undefined' || !Holo.setZoo) return;
  const after = +(Holo.S.zooAfter ?? 60);
  Holo.setZoo(Holo.showing && after > 0 && performance.now() - lastAct > after * 1000);
}, 500);

// ------------------------------------------------------------------ foot controller
// Any MIDI footswitch (USB or Bluetooth, e.g. M-VAVE Chocolate) or a pedal in keyboard mode.
// Nothing is hard-coded: each action learns whatever its footswitch sends.
const FOOT_FIXED = [
  ['loop', 'Looper: record / play / overdub'], ['loopStop', 'Looper: stop / play'], ['loopUndo', 'Looper: undo'],
  ['loopClear', 'Looper: clear'], ['presetNext', 'Next preset'], ['presetPrev', 'Previous preset'],
  ['tuner', 'Tuner on / off'], ['tap', 'Tap tempo'], ['metro', 'Metronome on / off'], ['rec', 'Record a take'],
  ['drums', 'Drum beat on / off'],
  ['studioRec', 'Studio: record / punch in-out'], ['studioPlay', 'Studio: play / stop'],
];
const footActions = () => [...FOOT_FIXED, ...MODULES.map((m) => ['pedal:' + m.id, (m.$ ? m.$.name.textContent : m.name) + ' on / off'])];
const footLabel = (a) => (footActions().find((x) => x[0] === a) || [a, a])[1];
let footMap = store.get('gfx.foot', {});        // input key -> action
let footCC = store.get('gfx.footCC', {});       // CC key -> 'm' (momentary: act on press only) | 't' (toggle: act on every message)
let footLearnState = null, footLast = {}, footQueue = null, footStatus = { status: 'none', name: '' };
const keyName = (k) => {
  const [kind, ch, n] = k.split(':');
  if (kind === 'key') return 'Key ' + ch.replace(/^Key|^Digit/, '');
  return (kind === 'cc' ? 'CC ' : kind === 'pc' ? 'PC ' : 'Note ') + n + (ch !== '1' ? ` · ch ${ch}` : '');
};
function saveFoot() { store.set('gfx.foot', footMap); store.set('gfx.footCC', footCC); renderFootList(); }
function footIn(ev) {
  markActive();
  if (footLearnState) { learnFeed(ev); return; }
  // any footswitch press flashes the hologram caption (releases of momentary switches don't count)
  if (!(ev.kind === 'cc' && ev.val === 0) && typeof Holo !== 'undefined') {
    const now = performance.now();
    if (now - (footLast['holo'] || 0) > 90) { footLast['holo'] = now; Holo.flash(Holo.S.footCap == null ? 'Damn It Jim!' : Holo.S.footCap, 3000); }
  }
  const a = footMap[ev.key];
  if (!a) return;
  if (ev.kind === 'cc' && footCC[ev.key] === 'm' && ev.val === 0) return; // footswitch released
  const now = performance.now();
  if (now - (footLast[ev.key] || 0) < 90) return;                          // contact bounce
  footLast[ev.key] = now;
  runFoot(a);
}
function runFoot(a) {
  const flash = (t) => toast('🦶 ' + t, 900);
  if (a.startsWith('pedal:')) {
    const id = a.slice(6), m = MODULES.find((x) => x.id === id);
    const fs = document.querySelector(`.pedal.${id} .fs:not(.fs2)`);
    if (!fs || !m) return;
    fs.click();
    if (!PRO_TOGGLES[id] || isPro()) flash(footLabel(a).replace(' on / off', '') + (params[m.toggle] ? ' on' : ' off'));
    return;
  }
  switch (a) {
    case 'loop': loopCmd('main'); break;
    case 'loopStop': loopCmd('stop'); break;
    case 'loopUndo': loopCmd('undo'); flash('Undo'); break;
    case 'loopClear': if (ctx) { send({ type: 'loop', cmd: 'clear' }); flash('Loop cleared'); } else loopCmd('clear'); break;
    case 'presetNext': case 'presetPrev': {
      const sel = $('selPreset'), opts = [...sel.options].filter((o) => o.value && !o.disabled && !o.textContent.startsWith('🔒'));
      if (!opts.length) return;
      let i = opts.findIndex((o) => o.value === sel.value);
      i = a === 'presetNext' ? (i + 1) % opts.length : (i <= 0 ? opts.length - 1 : i - 1);
      sel.value = opts[i].value; loadPreset(opts[i].value); flash(opts[i].textContent);
      break;
    }
    case 'tuner': if ($('tuner').hidden) openTuner(); else closeTuner(); break;
    case 'tap': $('btnTap').click(); break;
    case 'metro': { const c = $('metroOn'); c.checked = !c.checked; c.dispatchEvent(new Event('change')); flash('Metronome ' + (c.checked ? 'on' : 'off')); break; }
    case 'rec': $('btnRec').click(); break;
    case 'drums': if (window.StudioUI) { StudioUI.jamToggle(); flash('Drums ' + (StudioUI.jamOn ? 'on' : 'off')); } break;
    case 'studioRec': if (window.StudioUI) StudioUI.foot('rec'); break;
    case 'studioPlay': if (window.StudioUI) StudioUI.foot('play'); break;
  }
}
// learn: the next footswitch pressed is assigned to the action
function footLearn(actions) { footQueue = actions; nextLearn(); }
function nextLearn() {
  clearTimeout(footLearnState && footLearnState.t);
  if (!footQueue || !footQueue.length) { footLearnState = null; footQueue = null; $('footPrompt').hidden = true; return; }
  const [action, hint] = footQueue[0];
  footLearnState = { action, first: null, t: 0, release: false };
  $('fpHint').textContent = hint || 'Press a footswitch';
  $('fpAction').textContent = footLabel(action);
  $('fpStep').textContent = footQueue.total > 1 ? `${footQueue.total - footQueue.length + 1} of ${footQueue.total}` : '';
  $('footPrompt').hidden = false;
}
function learnFeed(ev) {
  const L = footLearnState;
  if (!L.first) {
    if (ev.kind === 'cc' && ev.val === 0) return; // a release left over from before
    L.first = ev;
    $('fpHint').textContent = 'Got ' + keyName(ev.key) + '…';
    L.t = setTimeout(finishLearn, ev.kind === 'cc' ? 700 : 150);
  } else if (ev.key === L.first.key && ev.kind === 'cc' && ev.val === 0) L.release = true;
}
function finishLearn() {
  const L = footLearnState, k = L.first.key;
  for (const key in footMap) if (footMap[key] === L.action) delete footMap[key]; // one switch per action
  footMap[k] = L.action;
  if (L.first.kind === 'cc') footCC[k] = L.release ? 'm' : 't';
  saveFoot(); toast(`${keyName(k)} → ${footLabel(L.action)}`, 1600);
  footQueue.shift(); nextLearn();
}
function renderFootList() {
  const host = $('footList'); if (!host) return;
  const byAction = {}; for (const k in footMap) byAction[footMap[k]] = k;
  host.innerHTML = '';
  for (const [a, label] of footActions()) {
    const row = el('div', 'frow' + (byAction[a] ? ' set' : ''));
    row.append(el('span', 'fname', label), el('span', 'fkey', byAction[a] ? keyName(byAction[a]) : '–'));
    const b = el('button', 'sm', 'Learn');
    b.addEventListener('click', () => { const q = [[a, 'Press the footswitch to use']]; q.total = 1; footLearn(q); });
    row.append(b);
    const x = el('button', 'sm fx', '✕'); x.title = 'Remove'; x.disabled = !byAction[a];
    x.addEventListener('click', () => { delete footMap[byAction[a]]; saveFoot(); });
    row.append(x);
    host.appendChild(row);
  }
}
const FOOT_STATUS_TEXT = {
  none: 'No MIDI pedal or keyboard connected. Plug one in with USB, or connect over Bluetooth.',
  unsupported: 'This phone does not support MIDI devices.',
  scanning: 'Looking for a Bluetooth MIDI pedal or keyboard… make sure it is switched on.',
  connecting: 'Connecting…',
  notfound: 'No Bluetooth MIDI pedal or keyboard found. Switch it on, make sure no other phone or app is connected to it, and try again.',
  btoff: 'Bluetooth is off. Turn it on and try again.', nobt: 'This phone has no Bluetooth.',
  noperm: 'Loboto-Tone needs the Nearby devices permission to find Bluetooth pedals and keyboards.', scanfail: 'Bluetooth search failed. Try again.',
  choose: 'Which one is yours? Tap it:',
  connectfail: 'That device would not connect as a MIDI device. If it is your pedal or keyboard, check it is set to a MIDI mode (not keyboard mode), or remove it in Android Bluetooth settings and try again.',
};
window.onFootStatus = (st) => {
  footStatus = typeof st === 'string' ? JSON.parse(st) : st;
  const s = footStatus.status, on = s === 'connected' || s === 'nomore',
    t = on ? `Connected: ${footStatus.name || 'MIDI pedal'}` + (s === 'nomore' ? '. No other one found.' : '') : FOOT_STATUS_TEXT[s] || s;
  $('footStatus').textContent = t; $('footStatus').classList.toggle('ok', on);
  $('footScreenStatus').textContent = on ? t : 'No pedal connected right now. You can still set things up; connect it to try them.';
  const ch = $('footChoose'); ch.innerHTML = '';
  if (s === 'choose') for (const d of footStatus.devices || []) {
    const b = el('button', 'fdev', `<b></b><span>${d.m ? 'Bluetooth MIDI' : d.b ? 'paired with this phone' : 'nearby'}</span>`);
    b.firstChild.textContent = d.n;
    b.addEventListener('click', () => { ch.innerHTML = ''; NativeAudio.footConnectTo(d.a); });
    ch.appendChild(b);
  }
  const sv = $('footSaved'); sv.innerHTML = '';
  for (const d of footStatus.saved || []) {
    const row = el('div', 'fsaved' + (d.on ? ' on' : ''), '<b></b><span></span>');
    row.firstChild.textContent = d.n || 'Bluetooth MIDI device'; row.lastChild.textContent = d.on ? 'connected' : 'reconnects when it is on';
    const x = el('button', 'sm', 'Forget'); x.addEventListener('click', () => NativeAudio.footForget(d.a)); row.appendChild(x); sv.appendChild(row);
  }
  if (s === 'connected' && !Object.keys(footMap).length) toast('MIDI connected. A keyboard plays right away; set up a foot pedal in Settings › Program pedal functions', 4500);
};
window.onFootMidi = (st, d1, d2) => {
  const t = st & 0xf0, ch = (st & 15) + 1;
  if (t === 0xb0) footIn({ key: `cc:${ch}:${d1}`, kind: 'cc', val: d2 });
  else if (t === 0xc0) footIn({ key: `pc:${ch}:${d1}`, kind: 'pc' });
  else if (t === 0x90 || t === 0x80) {
    const key = `note:${ch}:${d1}`, on = t === 0x90 && d2 > 0;
    if (footLearnState || footMap[key]) { if (on) footIn({ key, kind: 'note' }); }   // a programmed footswitch
    else if (window.StudioUI) StudioUI.midiNote(d1, on ? d2 : 0);                    // a MIDI keyboard plays the synth
  }
};
async function footConnect() {
  if (NATIVE && NativeAudio.footConnect) { NativeAudio.footConnect(); return; }
  if (!navigator.requestMIDIAccess) { toast('This browser cannot use MIDI pedals. Use the Android app, or set the pedal to keyboard mode.', 4500); return; }
  try {
    const acc = await navigator.requestMIDIAccess();
    const hook = () => {
      let n = 0, name = '';
      acc.inputs.forEach((i) => { i.onmidimessage = (e) => onFootMidi(e.data[0], e.data[1] || 0, e.data[2] || 0); n++; name = i.name; });
      onFootStatus(n ? { status: 'connected', name } : { status: 'none' });
    };
    acc.onstatechange = hook; hook();
  } catch { toast('MIDI access was blocked', 3000); }
}
function initFoot() {
  const nativeMidi = NATIVE && window.NativeAudio && NativeAudio.footConnect;
  $('btnFootConnect').textContent = nativeMidi ? 'Connect Bluetooth pedal or keyboard' : 'Connect MIDI pedal or keyboard';
  $('btnFootConnect').addEventListener('click', footConnect);
  $('btnFootProg').addEventListener('click', () => { renderFootList(); $('footScreen').hidden = false; });
  $('footBack').addEventListener('click', () => { $('footScreen').hidden = true; });
  $('btnFootQuick').addEventListener('click', () => {
    const q = [['loop', 'Press footswitch A'], ['loopStop', 'Press footswitch B'], ['presetPrev', 'Press footswitch C'], ['presetNext', 'Press footswitch D'],
      ['loopUndo', 'Press A + B together (E)'], ['tuner', 'Press C + D together (F)']];
    q.total = q.length; footLearn(q);
  });
  $('fpSkip').addEventListener('click', () => { if (footQueue) { footQueue.shift(); nextLearn(); } });
  $('fpCancel').addEventListener('click', () => { footQueue = []; nextLearn(); });
  // keyboard-mode pedals (and computer keyboards): only keys that are learned, or while learning
  document.addEventListener('keydown', (e) => {
    if (e.repeat || /INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) return;
    const key = 'key:' + e.code;
    if (footLearnState || footMap[key]) { e.preventDefault(); footIn({ key, kind: 'key' }); }
  });
  renderFootList();
  onFootStatus(nativeMidi ? NativeAudio.footStatus() : footStatus);
}

// ------------------------------------------------------------------ files
function download(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
function encodeWav(chunks, sampleRate) { // 16-bit PCM mono
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const buf = new ArrayBuffer(44 + total * 2), v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + total * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, total * 2, true);
  let o = 44;
  for (const c of chunks) for (let i = 0; i < c.length; i++, o += 2) { const s = Math.max(-1, Math.min(1, c[i])); v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true); }
  return new Blob([buf], { type: 'audio/wav' });
}
const stamp = () => new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');

// ------------------------------------------------------------------ audio
const STANDALONE = !$('engine-src')?.src;
const ENGINE_URL = (() => {
  // the standalone build inlines engine.js; turn that text into a module URL for the worklet
  const el = $('engine-src');
  if (el && !el.src && el.textContent.trim()) return URL.createObjectURL(new Blob([el.textContent], { type: 'text/javascript' }));
  return 'engine.js';
})();

async function getInput(deviceId) {
  const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1, latency: 0 };
  if (deviceId) audio.deviceId = { exact: deviceId };
  return navigator.mediaDevices.getUserMedia({ audio });
}
// ---- the phone's own microphone is never used (it would feed back through the speaker): only a plugged-in input is.
const PHONE = /iP(hone|ad|od)|Android/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
let anyInput = false;   // Settings: "use it anyway", for an adapter the browser reports under the wrong name; until the app closes
function guitarInput(label) { return !PHONE || anyInput || micMode || micGuitar(label); }
function micGuitar(label) {   // plugged in, not one of the phone's own microphones
  if (/airpods|bluetooth/i.test(label)) return false;
  return /Android/.test(navigator.userAgent) ? /wired|usb|external|headphone|headset(?! earpiece)/i.test(label) : !!label && !/iPhone|iPad|iPod|built-?in/i.test(label);
}
const stopStream = (s) => s && s.getTracks().forEach((t) => t.stop());
/** opens the guitar input; null = nothing is plugged in (the phone's own mic is closed again at once, never heard) */
async function openGuitar(saved) {
  let s = await getInput(saved).catch(() => getInput());
  if (guitarInput(s.getAudioTracks()[0].label)) return s;
  const ext = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput' && d.label && guitarInput(d.label));
  stopStream(s);
  for (const d of ext) {
    try { s = await getInput(d.deviceId); if (guitarInput(s.getAudioTracks()[0].label)) return s; stopStream(s); } catch { /* try the next one */ }
  }
  return null;
}
function dropInput(say) {
  if (source) { source.disconnect(); source = null; }
  stopStream(stream); stream = null; lastInLevel = 0;
  if (say) toast(say, 5000);
  listDevices(); updateAudioStatus();
}
const NO_GUITAR = "No guitar input plugged in — the phone's microphone stays off";
let inputBusy = false, goneCount = 0;
async function checkInput() {   // plugged in or pulled out while running
  if (NATIVE || !PHONE || !ctx || ctx.state !== 'running' || inputBusy) return;
  inputBusy = true;
  try {
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput' && d.label);
    if (stream) {
      const t = stream.getAudioTracks()[0], id = t.getSettings?.().deviceId;
      goneCount = !anyInput && !micMode && devs.length && id && !devs.some((d) => d.deviceId === id) ? goneCount + 1 : 0;
      if (t.readyState === 'ended' || !guitarInput(t.label) || goneCount > 1) { goneCount = 0; dropInput("Guitar input unplugged — the phone's microphone stays off"); }
    } else if (devs.some((d) => guitarInput(d.label))) {
      const s = await openGuitar(store.get('gfx.device', ''));
      if (s && ctx) { connectInput(s); toast('Guitar input connected', 3000); listDevices(); updateAudioStatus(); }
    }
  } catch { /* permission or device in between: next check */ } finally { inputBusy = false; }
}
setInterval(checkInput, 1500);
function connectInput(s) {
  if (source) { source.disconnect(); source = null; }
  if (stream && stream !== s) stopStream(stream);
  stream = s;
  if (!s) return;
  source = ctx.createMediaStreamSource(stream);
  source.connect(node); source.connect(analyser);
}
function lockLandscape() {
  try { screen.orientation?.lock?.('landscape').catch(() => {}); } catch {}
}
async function goFullscreen() { // hides Chrome's bars and Android's status/navigation bars
  try {
    if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
      await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
    }
  } catch {}
  lockLandscape(); // orientation lock is most reliable once fullscreen
}
const IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
async function startAudio() {
  if (NATIVE) return startNative();
  goFullscreen(); requestWakeLock();   // right in the tap: iOS refuses it later
  if (!window.isSecureContext) { toast('The microphone needs HTTPS (or localhost). Host the app over HTTPS.', 6000); return; }
  if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) { toast('This browser lacks the audio features this app needs. Use Chrome on Android, or Safari on iOS 14.5 or newer.', 7000); return; }
  try {
    let input = null;
    if (IOS) {
      // iPhone: open the guitar input FIRST, then start the audio engine at the input's sample rate.
      // (If the engine starts first, iOS can switch audio modes underneath it and the input arrives silent.)
      input = await openGuitar(store.get('gfx.device', ''));
      const sr = input?.getAudioTracks()[0]?.getSettings?.().sampleRate;
      try { ctx = new AudioContext(sr ? { latencyHint: 'interactive', sampleRate: sr } : { latencyHint: 'interactive' }); }
      catch { ctx = new AudioContext({ latencyHint: 'interactive' }); }
    } else {
      ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
    }
    ctx.resume().catch(() => {});
    ctx.onstatechange = () => { updateAudioStatus(); if (ctx && ctx.state === 'interrupted') ctx.resume().catch(() => {}); };
    await ctx.audioWorklet.addModule(ENGINE_URL);
    node = new AudioWorkletNode(ctx, 'guitar-engine', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 1, channelCountMode: 'explicit' });
    node.port.onmessage = onEngineMessage;
    node.connect(ctx.destination);
    Holo.attachAudio(ctx, node);
    send({ type: 'params', params });
    analyser = ctx.createAnalyser(); analyser.fftSize = 4096;
    connectInput(IOS ? input : await openGuitar(store.get('gfx.device', '')));
    await ctx.resume().catch(() => {});
    if (ctx.state !== 'running') {
      // iOS sometimes needs one more tap to let sound out
      toast('Tap anywhere to turn the sound on', 5000);
      const unlock = () => { ctx && ctx.resume().catch(() => {}); updateAudioStatus(); };
      document.addEventListener('touchend', unlock, { once: true }); document.addEventListener('click', unlock, { once: true });
    }
    $('btnPower').classList.add('on');
    $('intro').hidden = true;
    showLatency(); listDevices(); requestWakeLock(); updateAudioStatus();
    if (stream) watchSignal(); else toast(NO_GUITAR + '. Plug it in, then turn the power off and on.', 6000);
  } catch (e) {
    console.error(e); stopStream(stream); stream = null;
    toast(e.name === 'NotAllowedError' ? 'Microphone permission was denied. On iPhone: Settings › Safari › Microphone › Allow.' : 'Could not start audio: ' + e.message, 7000);
    if (ctx) { ctx.close(); ctx = null; node = null; }
  }
}
// what the audio system is actually doing, shown in Settings › Audio input
let lastInLevel = 0;
function updateAudioStatus() {
  const el = $('audioStatus'); if (!el) return;
  if (!ctx) { el.textContent = 'Audio is off. Tap Power up.'; return; }
  const tr = stream?.getAudioTracks()[0], st = tr?.getSettings?.() || {};
  el.textContent = `Engine: ${ctx.state} · ${ctx.sampleRate} Hz · Input: ${tr ? (tr.label || 'input') + (tr.muted ? ' (muted by the system)' : '') + (tr.readyState === 'ended' ? ' (ended)' : '') : 'none'}${st.sampleRate ? ' @ ' + st.sampleRate + ' Hz' : ''} · Level: ${lastInLevel > 0.002 ? 'signal' : 'silent'}` + (PHONE ? ` · Screen: ${awakeNow() ? 'kept on (' + awakeHow + ')' : 'may turn off'}` : '');
}
// if no guitar signal shows up, say so (instead of silent confusion)
function watchSignal() {
  let seen = false; const t0 = performance.now();
  const iv = setInterval(() => {
    if (lastInLevel > 0.003) seen = true;
    updateAudioStatus();
    if (seen || !ctx || !stream) { clearInterval(iv); return; }
    if (performance.now() - t0 > 6000) {
      clearInterval(iv);
      toast(IOS ? 'No guitar signal yet. Check the IN meter while you strum, and see Settings › Audio input and output for what the phone is using.' : 'No guitar signal yet. Check the cable and the IN meter.', 7000);
    }
  }, 500);
}
const loopInUse = () => !$('lClear').disabled;   // restarting the engine would lose it
async function toggleAudio() {
  if (!ctx) return startAudio();
  if (ctx.state === 'running') { await ctx.suspend(); $('btnPower').classList.remove('on'); allowSleep(); }
  else if (!stream && PHONE && !NATIVE && !loopInUse()) { ctx.onstatechange = null; ctx.close(); ctx = null; node = null; return startAudio(); }   // look for the guitar again, at its own sample rate
  else { goFullscreen(); requestWakeLock(); await ctx.resume(); $('btnPower').classList.add('on'); requestWakeLock(); }
}
function showLatency() {
  if (!ctx) return;
  const ms = Math.round(((ctx.baseLatency || 0) + (ctx.outputLatency || 0)) * 1000);
  $('latency').textContent = ms ? ms + ' ms' : 'n/a';
}
// ---- singing into the phone's own mic. Off until picked in the menu, and off again next time the app opens. Unless
// headphones are on, the voice is recorded but not played live ("hush"), because mic + speaker would howl.
let micMode = false, micRoute = '';
const MIC_OPTION = "<option value=\"mic\">This device's mic (for singing)</option>";
const outRoute = () => (NATIVE && NativeAudio.outputRoute ? NativeAudio.outputRoute() : '');
function applyMic(live) {
  $('micRow').hidden = $('micNote').hidden = !micMode;
  $('micLive').checked = !!live;
  setParam('hush', micMode && !live ? 1 : 0);
}
async function pickMic(on) {
  if (on === micMode) return;
  if (on && !ctx) { toast('Power up first, then pick the microphone'); listDevices(); return; }
  if (on) { micRoute = outRoute(); setParam('hush', 1); await new Promise((q) => setTimeout(q, 150)); }   // quiet before the mic opens
  try {
    if (NATIVE) { if (!NativeAudio.setMic(on) && on) throw new Error('this device has no microphone the app can use'); micMode = on; }
    else if (on) {
      micMode = true;
      let s = await getInput();   // labels need an open input first
      const own = (await navigator.mediaDevices.enumerateDevices()).find((d) => d.kind === 'audioinput' && /iPhone|iPad|iPod|built-?in|speakerphone/i.test(d.label));
      if (own && s.getAudioTracks()[0].getSettings().deviceId !== own.deviceId) { stopStream(s); s = await getInput(own.deviceId); }
      connectInput(s);
    } else { micMode = false; dropInput(); const s = await openGuitar(store.get('gfx.device', '')); if (s) connectInput(s); }
    applyMic(on && micRoute === 'other');
    toast(!on ? "Phone's microphone is off" : params.hush ? "Microphone on. You won't hear yourself live, so it can't howl, but it records" : 'Microphone on. Keep the headphones on', 4500);
  } catch (e) { if (NATIVE) NativeAudio.setMic(false); micMode = false; applyMic(false); toast('Could not open the microphone: ' + e.message, 4000); }
  listDevices(); updateAudioStatus();
}
setInterval(() => {   // headphones pulled out while singing: stop the live sound before it howls
  if (!NATIVE || !micMode) return;
  const r = outRoute(); if (r === 'speaker' && micRoute === 'other' && !params.hush) { applyMic(false); toast('Headphones out: live voice is off so it can\'t howl', 3500); }
  if (r) micRoute = r;
}, 300);
async function listDevices() {
  if (NATIVE) { $('selDevice').innerHTML = '<option value="">Guitar: headphone jack or USB audio</option>' + (NativeAudio.setMic ? MIC_OPTION : ''); $('selDevice').value = micMode ? 'mic' : ''; return; }
  const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput' && guitarInput(d.label));
  const sel = $('selDevice'); sel.innerHTML = '';
  const current = stream?.getAudioTracks()[0]?.getSettings().deviceId;
  devs.forEach((d, i) => { const o = document.createElement('option'); o.value = d.deviceId; o.textContent = d.label || `Input ${i + 1}`; sel.appendChild(o); });
  if (!devs.length) sel.innerHTML = '<option value="">None plugged in (the phone\'s mic stays off)</option>';
  if (PHONE) sel.insertAdjacentHTML('beforeend', MIC_OPTION);
  if (micMode) {   // always leave a way back
    sel.querySelectorAll('option').forEach((o) => { if (o.value !== 'mic' && (!o.value || o.value === current || !micGuitar(o.textContent))) o.remove(); });
    sel.insertAdjacentHTML('afterbegin', '<option value="">Guitar input (microphone off)</option>'); sel.value = 'mic';
  }
  else if (current) sel.value = current;
}
async function changeDevice(id) {
  if (id === 'mic') return pickMic(true);
  if (micMode) { if (id && !NATIVE) store.set('gfx.device', id); return pickMic(false); }
  if (!id || NATIVE) return;
  try {
    const s = await getInput(id);
    connectInput(s); store.set('gfx.device', id); toast('Input switched');
  } catch (e) { toast('Could not open that input: ' + e.message); }
}
// Keeps the screen on while the power is on. iPhone apps opened from the Home Screen ignore the wake lock before
// iOS 18.4, so there a tiny silent video (awake.mp4) plays in the corner instead: iOS stays awake for a playing video that
// has a sound track, isn't muted and doesn't use loop. Both must be started from a tap.
let awakeVid = null, awakeHow = '', lockBusy = false;
const OLD_HOME_APP = IOS && navigator.standalone === true && (() => { const m = /OS (\d+)[_.](\d+)/.exec(navigator.userAgent); return !m || +m[1] < 18 || (+m[1] === 18 && +m[2] < 4); })();
const lockHeld = () => !!wakeLock && !wakeLock.released;
function loadAwake() {   // ahead of time, so the tap can start it at once
  if (NATIVE || !IOS || awakeVid) return;
  awakeVid = document.createElement('video'); awakeVid.className = 'awakevid'; awakeVid.preload = 'auto';
  fetch('awake.mp4').then((q) => q.blob()).then((b) => { awakeVid.src = URL.createObjectURL(new Blob([b], { type: 'video/mp4' })); }).catch(() => { awakeVid.src = 'awake.mp4'; });
  awakeVid.playsInline = true; awakeVid.setAttribute('playsinline', ''); awakeVid.setAttribute('aria-hidden', 'true'); awakeVid.disableRemotePlayback = true;
  awakeVid.addEventListener('timeupdate', () => { if (awakeVid.currentTime > 50) awakeVid.currentTime = 1; });
  awakeVid.addEventListener('ended', () => { awakeVid.currentTime = 0; awakeVid.play().catch(() => {}); });
  document.body.appendChild(awakeVid);
}
function playAwake() {
  if (NATIVE || !IOS) return;
  loadAwake();
  if (awakeVid.paused) awakeVid.play().then(() => { awakeHow = 'video'; updateAudioStatus(); }).catch(() => {});
}
async function requestWakeLock() {
  if (OLD_HOME_APP) { playAwake(); return; }
  if (lockHeld() || lockBusy || document.visibilityState !== 'visible') return;
  lockBusy = true;
  try { wakeLock = await navigator.wakeLock.request('screen'); awakeHow = 'lock'; if (awakeVid) awakeVid.pause(); }
  catch { playAwake(); }   // not available, or refused
  finally { lockBusy = false; }
}
function allowSleep() {
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
  if (awakeVid) awakeVid.pause();
}
setTimeout(loadAwake, 0);
const awakeNow = () => (lockHeld() || (awakeVid && !awakeVid.paused));
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && ctx?.state === 'running') requestWakeLock(); });
// a phone call, the lock button or a refusal can end it: any tap brings it back
document.addEventListener('touchend', () => { if (!NATIVE && ctx?.state === 'running' && !awakeNow()) requestWakeLock(); }, { passive: true });
navigator.mediaDevices?.addEventListener?.('devicechange', () => { if (ctx) { listDevices(); checkInput(); } });

// ------------------------------------------------------------------ native app backend (Android, Oboe engine)
// Inside the Loboto-Tone app, window.NativeAudio is the bridge to the low-latency C++ engine.
// A tiny stand-in for the AudioContext/AudioWorkletNode lets the rest of this file stay the same.
const NATIVE = !!(window.NativeAudio && NativeAudio.isNative && NativeAudio.isNative());
let nativeLevels = { level: 0, bass: 0, high: 0 }, nativePoll = 0;
const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function startNative() {
  const r = NativeAudio.start();
  if (r === 'permission') { toast('Allow audio recording so the guitar on the headphone jack or USB can be heard — the phone\'s own microphone is never used', 5000); return; }
  if (r !== 'ok') { toast('Could not start audio. Plug in headphones and try again.', 5000); return; }
  setTimeout(() => { try { if (!JSON.parse(NativeAudio.poll()).extIn) window.onInputDevice(false); } catch {} }, 600);
  if (!ctx) {
    ctx = {
      sampleRate: 48000, state: 'running',
      suspend: async () => { NativeAudio.stop(); ctx.state = 'suspended'; },
      resume: async () => { ctx.state = NativeAudio.start() === 'ok' ? 'running' : 'suspended'; },
      close() {},
    };
    node = { port: { postMessage: nativeSend } };
    for (const [k, v] of Object.entries(params)) NativeAudio.setParam(k, Number(v));
    Holo.attachExternal(() => nativeLevels);
    nativePoll = setInterval(pollNative, 40);
  } else ctx.state = 'running';
  $('btnPower').classList.add('on');
  $('intro').hidden = true;
  listDevices(); requestWakeLock();
}
// Android app: only the headphone jack or USB audio is ever used as the input, never the phone's microphone
window.onInputDevice = (has) => toast(has ? 'Guitar input connected' : 'No guitar input plugged in — the phone\'s microphone stays off', 3500);
window.onNativePermission = (ok) => { if (ok) startAudio(); else toast('The microphone permission is needed for the guitar input.', 5000); };
function pollNative() {
  if (!ctx || ctx.state !== 'running') return;
  let m; try { m = JSON.parse(NativeAudio.poll()); } catch { return; }
  if (m.sampleRate) ctx.sampleRate = m.sampleRate;
  nativeLevels = m;
  $('latency').textContent = m.latencyMs ? `${Math.round(m.latencyMs)} ms (input + output)` : 'n/a';
  const ii = $('inputInfo'), inp = m.input || {};
  if (ii) {
    ii.hidden = false;
    const rates = (inp.rates || []).filter(Boolean);
    ii.innerHTML = m.extIn
      ? `Input: <b>${esc(inp.name || (inp.mic ? 'microphone' : 'external input'))}</b> · ${esc(inp.kind || '')}${rates.length ? ` · ${rates.map((r) => r / 1000 + 'k').join('/')}` : ''}`
      : 'Input: <b>nothing plugged in</b> · the phone\'s microphone is off';
  }
  onEngineMessage({ data: { type: 'meter', ...m } });
}
function nativeSend(msg) {
  switch (msg.type) {
    case 'params': for (const [k, v] of Object.entries(msg.params)) NativeAudio.setParam(k, Number(v)); break;
    case 'loop': NativeAudio.command(msg.cmd); break;
    case 'metroReset': NativeAudio.command('metroReset'); break;
    case 'record':
      if (msg.on) NativeAudio.startRecording();
      else { let r = {}; try { r = JSON.parse(NativeAudio.stopRecording()); } catch {} addNativeTake(r); }
      break;
    case 'exportLoop': {
      let r = {}; try { r = JSON.parse(NativeAudio.exportLoop(params.bpm)); } catch {}
      toast(r.empty ? 'Nothing in the looper yet' : r.ok ? `Loop saved to Music › Loboto-Tone › ${r.name}` : 'Could not save the loop', 4000);
      break;
    }
  }
}
function addNativeTake(r) {
  if (!r.ok) { toast('Could not save the take', 3000); return; }
  const li = document.createElement('li');
  li.innerHTML = `<div class="trow"><span></span><span class="dim">${Number(r.seconds).toFixed(1)} s</span></div><div class="dim small">Saved in Music › Loboto-Tone</div>`;
  li.querySelector('span').textContent = r.name;
  $('takes').prepend(li); $('noTakes').hidden = true;
  toast('Take saved to Music › Loboto-Tone', 3000);
}

// ------------------------------------------------------------------ engine → UI
let recChunks = [], recStart = 0, recTimer = null;
function onEngineMessage(e) {
  const m = e.data;
  if (m.type === 'meter') onMeter(m);
  else if (m.type === 'recChunk') recChunks.push(m.data);
  else if (m.type === 'recDone') finishTake();
  else if (m.type && m.type.startsWith('st') && window.StudioUI) StudioUI.onMsg(m);
  else if (m.type === 'loopData') {
    if (!m.data) { toast('Nothing in the looper yet'); return; }
    const name = `loop-${params.bpm}bpm${m.bars ? '-' + m.bars + 'bars' : ''}-${stamp()}.wav`;
    download(encodeWav([m.data], ctx.sampleRate), name);
  }
}
function onMeter(m) {
  if (window.NamUI) NamUI.meter(m);
  if ((m.inPeak || 0) > 0.06) markActive();   // playing keeps the animal screensaver away
  const toPct = (v) => Math.max(0, Math.min(100, (20 * Math.log10(v + 1e-9) + 60) / 60 * 100));
  lastInLevel = Math.max(m.inPeak || 0, lastInLevel * 0.9);
  if (m.pcNote != null && params.pcOn) {
    const ps = document.querySelector('.pedal.pitch .notescreen');
    if (ps) {
      const n = Math.round(m.pcNote), has = n >= 0;
      ps.querySelector('.nnote').textContent = has ? NOTE_NAMES[((n % 12) + 12) % 12] + (Math.floor(n / 12) - 1) : '–';
      ps.style.setProperty('--dev', has && m.pcIn >= 0 ? Math.max(-1, Math.min(1, (m.pcIn - n) * 2)).toFixed(2) : '0');
      ps.classList.toggle('live', has);
    }
  }
  if (m.wah != null) { const wp = document.querySelector('.pedal.wah'); if (wp) wp.style.setProperty('--wah', (params.wahMode | 0) === 2 ? params.wahPos : m.wah); }
  $('mIn').style.width = toPct(m.inPeak) + '%'; $('mOut').style.width = toPct(m.outPeak) + '%';
  if (m.inPeak > 0.98) { $('clipIn').classList.add('on'); clearTimeout(onMeter._c); onMeter._c = setTimeout(() => $('clipIn').classList.remove('on'), 1500); }
  const root = document.documentElement.style;
  root.setProperty('--lvl', Math.min(1, toPct(m.inPeak) / 100).toFixed(2));
  root.setProperty('--gate', m.gate > 0.5 ? '1' : '0');
  if (params.metroOn || (window.StudioUI && StudioUI.jamOn)) setBeat(m.beat);
  updateLooper(m.loop);
  if (m.st && window.StudioUI) StudioUI.onMeter(m.st, m);
}

// ------------------------------------------------------------------ looper UI
const LOOP_LABEL = { empty: THEMES[theme].loop, rec: 'Recording', play: 'Looping', odub: 'Overdub', stop: 'Paused' };
const MAIN_LABEL = { empty: 'REC', rec: 'PLAY', play: 'DUB', odub: 'PLAY', stop: 'PLAY' };
let loopCapHit = false;
function updateLooper(l) {
  loopInfo = l;
  if (l.state !== 'rec') loopCapHit = false;
  else if (!loopCapHit && !isPro() && ctx && l.recLen / (ctx.sampleRate || 48000) >= FREE_LOOP_SECONDS) {
    loopCapHit = true; send({ type: 'loop', cmd: 'main' });
    toast(`Free loops are up to ${FREE_LOOP_SECONDS} seconds. Pro has no limit.`, 4000);
  }
  const el = $('looper');
  el.className = 'looper ' + l.state;
  let label = LOOP_LABEL[l.state];
  if (l.state === 'rec' && l.target) label = 'To bar line';
  $('lLabel').textContent = label;
  $('lMain').textContent = MAIN_LABEL[l.state];
  const fs = ctx ? ctx.sampleRate : 48000;
  let prog = 0, info = '';
  if (l.state === 'rec') { prog = l.target ? l.recLen / l.target : (l.recLen / fs % 4) / 4; info = (l.recLen / fs).toFixed(1) + ' s'; }
  else if (l.len) { prog = l.pos / l.len; info = `${(l.len / fs).toFixed(1)}s${l.bars ? ' · ' + l.bars + 'bar' : ''} · ${l.layers}L`; }
  $('lProg').setAttribute('stroke-dashoffset', (100 - Math.min(1, prog) * 100).toFixed(1));
  $('lInfo').textContent = info;
  $('lUndo').disabled = !(l.layers > 0) || l.state === 'rec';
  $('lRedo').disabled = !(l.redo > 0);
  $('lClear').disabled = l.state === 'empty';
  const locked = l.len > 0 && params.loopSync && l.bars > 0;
  $('bpmDown').disabled = $('bpmUp').disabled = $('btnTap').disabled = $('bpb').disabled = locked;
  $('bpmLockNote').hidden = !locked;
}
function loopCmd(cmd) {
  if (!ctx) { toast('Power up first (top-right button)'); return; }
  if (cmd === 'clear' && loopInfo.layers > 1 && !confirm('Clear the whole loop?')) return;
  send({ type: 'loop', cmd });
  if (navigator.vibrate) navigator.vibrate(15);
}

// ------------------------------------------------------------------ metronome UI
function buildBeatDots() {
  const d = $('beatDots'); d.innerHTML = '';
  for (let i = 0; i < params.beatsPerBar; i++) d.appendChild(document.createElement('i'));
}
function setBeat(b) {
  const dots = $('beatDots').children;
  for (let i = 0; i < dots.length; i++) { dots[i].classList.toggle('on', i === b); dots[i].classList.toggle('first', i === 0); }
}
function setBpm(v) {
  v = Math.max(30, Math.min(300, Math.round(v)));
  setParam('bpm', v); $('bpmVal').textContent = v;
}
let taps = [];
function tap() {
  const now = performance.now();
  taps = taps.filter((t) => now - t < 2500); taps.push(now);
  if (taps.length >= 2) {
    const iv = []; for (let i = 1; i < taps.length; i++) iv.push(taps[i] - taps[i - 1]);
    const recent = iv.slice(-4); setBpm(60000 / (recent.reduce((a, b) => a + b, 0) / recent.length));
  }
}

// ------------------------------------------------------------------ recording takes
function toggleTake() {
  if (!ctx) { toast('Power up first (top-right button)'); return; }
  const btn = $('btnRec');
  if (!btn.classList.contains('on')) {
    if (needPro('Recording takes is part of Pro')) return;
    recChunks = []; recStart = performance.now();
    send({ type: 'record', on: true }); btn.classList.add('on');
    recTimer = setInterval(() => (btn.title = ((performance.now() - recStart) / 1000).toFixed(0) + ' s'), 500);
  } else {
    send({ type: 'record', on: false }); btn.classList.remove('on'); clearInterval(recTimer);
  }
}
function finishTake() {
  if (!recChunks.length) return;
  const blob = encodeWav(recChunks, ctx.sampleRate); recChunks = [];
  const secs = (blob.size - 44) / 2 / ctx.sampleRate;
  const name = `take-${stamp()}.wav`, url = URL.createObjectURL(blob);
  const li = document.createElement('li');
  li.innerHTML = `<div class="trow"><span>${name}</span><span class="dim">${secs.toFixed(1)} s</span></div><audio controls preload="metadata"></audio><div class="trow"><a download="${name}">Download WAV</a><button class="small">Remove</button></div>`;
  li.querySelector('audio').src = url; li.querySelector('a').href = url;
  li.querySelector('button').addEventListener('click', () => { URL.revokeObjectURL(url); li.remove(); $('noTakes').hidden = !!$('takes').children.length; });
  $('takes').prepend(li); $('noTakes').hidden = true;
  toast('Take saved. Open the menu (☰) to play or download it.');
}

// ------------------------------------------------------------------ tuner (YIN pitch detection on the dry input)
const NOTE_NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
let tunerOn = false, tunerBuf = null, yinBuf = null, tunerLast = 0, smoothHz = 0, monitorBefore = true;
function yin(x, fs) {
  const W = x.length >> 1, tauMin = Math.floor(fs / 1100), tauMax = Math.min(W - 1, Math.floor(fs / 60));
  let energy = 0; for (let i = 0; i < x.length; i++) energy += x[i] * x[i];
  if (Math.sqrt(energy / x.length) < 0.003) return 0;
  if (!yinBuf || yinBuf.length < tauMax + 1) yinBuf = new Float32Array(tauMax + 1);
  const d = yinBuf; d[0] = 1;
  let run = 0;
  for (let tau = 1; tau <= tauMax; tau++) {
    let s = 0; for (let i = 0; i < W; i++) { const df = x[i] - x[i + tau]; s += df * df; }
    run += s; d[tau] = run ? (s * tau) / run : 1;
  }
  let tau = -1;
  for (let t = tauMin; t <= tauMax; t++) {
    if (d[t] < 0.15) { while (t + 1 <= tauMax && d[t + 1] < d[t]) t++; tau = t; break; }
  }
  if (tau < 0) return 0;
  const a = d[tau - 1], b = d[tau], c = tau + 1 <= tauMax ? d[tau + 1] : b;
  const shift = (a - c) / (2 * (a - 2 * b + c) || 1);
  return fs / (tau + (Math.abs(shift) < 1 ? shift : 0));
}
function tunerLoop(t) {
  if (!tunerOn) return;
  requestAnimationFrame(tunerLoop);
  if ((!analyser && !NATIVE) || t - tunerLast < 70) return;
  tunerLast = t;
  let hz;
  if (NATIVE) hz = NativeAudio.pitch();
  else {
    if (!tunerBuf) tunerBuf = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(tunerBuf);
    hz = yin(tunerBuf, ctx.sampleRate);
  }
  if (!hz) { $('tNote').classList.remove('intune'); $('tCents').textContent = 'Play a single string'; $('tHz').textContent = ''; return; }
  smoothHz = smoothHz && Math.abs(hz - smoothHz) / smoothHz < 0.03 ? smoothHz * 0.6 + hz * 0.4 : hz;
  const n = 12 * Math.log2(smoothHz / 440) + 69, near = Math.round(n), cents = Math.round((n - near) * 100);
  $('tNote').textContent = NOTE_NAMES[((near % 12) + 12) % 12] + (Math.floor(near / 12) - 1);
  $('tNote').classList.toggle('intune', Math.abs(cents) <= 3);
  $('tNeedle').style.left = 50 + Math.max(-50, Math.min(50, cents)) + '%';
  $('tCents').textContent = (cents > 0 ? '+' : '') + cents + ' cents';
  $('tHz').textContent = smoothHz.toFixed(1) + ' Hz';
}
function openTuner() {
  if (!ctx) { toast('Power up first (top-right button)'); return; }
  $('tuner').hidden = false; tunerOn = true; smoothHz = 0;
  monitorBefore = params.monitor;
  if ($('tMute').checked) send({ type: 'params', params: { monitor: false } });
  requestAnimationFrame(tunerLoop);
}
function closeTuner() {
  $('tuner').hidden = true; tunerOn = false;
  send({ type: 'params', params: { monitor: monitorBefore } });
}

// ------------------------------------------------------------------ wire up
function init() {
  buildBoard(); refreshUI();
  fillPresetSelect(store.get('gfx.lastPreset', ''));
  $('btnPower').addEventListener('click', toggleAudio);
  $('btnRec').addEventListener('click', toggleTake);
  $('btnTuner').addEventListener('click', openTuner);
  $('btnStudio').addEventListener('click', () => { if (window.StudioUI) StudioUI.open(); });
  $('tClose').addEventListener('click', closeTuner);
  $('tMute').addEventListener('change', () => send({ type: 'params', params: { monitor: $('tMute').checked ? false : monitorBefore } }));
  $('selDevice').addEventListener('change', (e) => changeDevice(e.target.value));
  $('anyRow').hidden = NATIVE || !PHONE;
  $('micLive').addEventListener('change', (e) => applyMic(e.target.checked));
  setParam('hush', 0); if (NATIVE) listDevices();
  $('chkAny').addEventListener('change', async (e) => {
    anyInput = e.target.checked;
    if (!ctx) return;
    if (!anyInput) { if (stream && !guitarInput(stream.getAudioTracks()[0].label)) dropInput(NO_GUITAR); return; }
    if (!stream) { try { connectInput(await openGuitar('')); listDevices(); updateAudioStatus(); } catch (err) { toast('Could not open that input: ' + err.message); } }
  });
  $('selPreset').addEventListener('change', (e) => e.target.value && loadPreset(e.target.value));
  $('btnSavePreset').addEventListener('click', savePreset);
  const openDrawer = (o) => { if (!o && document.activeElement && document.activeElement.blur) document.activeElement.blur(); $('drawer').classList.toggle('open', o); $('scrim').hidden = !o; $('drawer').setAttribute('aria-hidden', String(!o)); };
  $('btnMenu').addEventListener('click', () => { updateAudioStatus(); openDrawer(true); });
  $('drawerClose').addEventListener('click', () => openDrawer(false));
  $('scrim').addEventListener('click', () => openDrawer(false));
  $('btnStart').addEventListener('click', () => { Holo.requestMotion(); Holo.primeVideo(); startAudio(); });
  document.querySelectorAll('[data-pick-theme]').forEach((b) => b.addEventListener('click', () => { if (b.dataset.pickTheme === 'bismuth' && needPro('The Digital Bismuth Fuzz theme is part of Pro')) return; applyTheme(b.dataset.pickTheme); }));
  $('btnBuy').addEventListener('click', () => { if (HAS_BILLING) { const r = String(NativeAudio.buyPro()); if (r !== 'started') toast('Google Play is not available right now. Try again in a moment.', 4000); } });
  $('btnRestore').addEventListener('click', () => { if (HAS_BILLING) { NativeAudio.restorePro(); toast('Checking Google Play for your purchase…', 2500); } });
  $('upClose').addEventListener('click', closeUpgrade);
  $('btnProDrawer').addEventListener('click', () => openUpgrade());
  $('verLine').addEventListener('click', versionTap);
  setupUpdates();
  $('verLine').textContent = 'Loboto-Tone ' + (window.NativeAudio && NativeAudio.version ? 'v' + NativeAudio.version() : 'web version');
  if (!isPro() && theme === 'bismuth') theme = 'brain';
  updateProUI(); enforceFree();
  initFoot();
  // hologram settings
  Holo.init();
  const hs = Holo.S, pctTxt = (v) => Math.round(v * 100) + '%';
  $('hMirror').checked = hs.mirror; $('hFlip').checked = hs.flip;
  [['hSize', 'size'], ['hSpin', 'spin'], ['hReact', 'react']].forEach(([id, k]) => {
    $(id).value = hs[k]; $(id + 'Out').textContent = pctTxt(hs[k]);
    $(id).addEventListener('input', (e) => { hs[k] = Number(e.target.value); $(id + 'Out').textContent = pctTxt(hs[k]); Holo.save(); });
  });
  $('hZoo').value = String(hs.zooAfter ?? 60);
  $('hZoo').addEventListener('change', (e) => { hs.zooAfter = +e.target.value; Holo.save(); if (hs.zooAfter > 0) Holo.ensureZoo(); });
  if ((hs.zooAfter ?? 60) > 0) setTimeout(() => Holo.ensureZoo(), 4000);   // load the animals in the background, paused
  $('hFootCap').value = hs.footCap == null ? 'Damn It Jim!' : hs.footCap;
  $('hFootCap').addEventListener('input', (e) => { hs.footCap = e.target.value; Holo.save(); });
  $('hCapOn').checked = hs.showCaption; applyTheme(theme);
  $('hCapOn').addEventListener('change', (e) => { hs.showCaption = e.target.checked; Holo.save(); });
  $('hCap').addEventListener('input', (e) => { hs[theme === 'bismuth' ? 'caption2' : 'caption'] = e.target.value; Holo.save(); });
  if (window.NativeAudio && NativeAudio.setMaxBrightness) {
    $('maxBrightRow').hidden = false;
    if (NativeAudio.setSpeaker) {
      $('outRow').hidden = false; $('selOut').value = NativeAudio.speaker() ? '1' : '0';
      const info = () => { const r = NativeAudio.outputRoute(), w = $('selOut').value === '1';
        $('outInfo').textContent = r === '' ? '' : r === 'speaker' ? 'Playing through the speaker now.' : w ? "This phone wouldn't switch to its speaker with this adapter plugged in." : 'Playing through the headphones or adapter now.'; };
      $('selOut').addEventListener('change', (e) => { if (e.target.value === '1' && micMode) applyMic(false); NativeAudio.setSpeaker(e.target.value === '1'); setTimeout(info, 700); });
      $('btnMenu').addEventListener('click', () => setTimeout(info, 200));
    }
    $('maxBright').checked = store.get('gfx.maxBright', true);
    $('maxBright').addEventListener('change', (e) => { store.set('gfx.maxBright', e.target.checked); NativeAudio.setMaxBrightness(e.target.checked); });
    NativeAudio.setMaxBrightness($('maxBright').checked);
  }
  $('hMirror').addEventListener('change', (e) => { hs.mirror = e.target.checked; Holo.save(); Holo.applyTransform(); });
  $('hFlip').addEventListener('change', (e) => { hs.flip = e.target.checked; Holo.save(); Holo.applyTransform(); });
  const preview = () => { $('drawer').classList.remove('open'); $('scrim').hidden = true; Holo.setPreview(true); toast('Tap the screen to exit the hologram', 2000); };
  $('hPreview').addEventListener('click', preview);
  $('btnHolo').addEventListener('click', preview);
  const setSide = (c) => { document.querySelector('.stage').classList.toggle('collapsed', c); store.set('gfx.sideCollapsed', c); };
  setSide(store.get('gfx.sideCollapsed', false));
  $('sideToggle').addEventListener('click', () => setSide(!document.querySelector('.stage').classList.contains('collapsed')));
  $('btnFull').addEventListener('click', () => (document.fullscreenElement ? document.exitFullscreen() : goFullscreen()));
  $('btnDelPreset').addEventListener('click', deletePreset);
  $('btnExportPreset').addEventListener('click', exportPresets);
  $('fileImport').addEventListener('change', (e) => { if (e.target.files[0]) importPresets(e.target.files[0]); e.target.value = ''; });
  $('metroOn').addEventListener('change', (e) => { setParam('metroOn', e.target.checked); if (!e.target.checked && !(window.StudioUI && StudioUI.jamOn)) setBeat(-1); });
  $('loopSync').addEventListener('change', (e) => setParam('loopSync', e.target.checked));
  $('bpmDown').addEventListener('click', () => setBpm(params.bpm - 1));
  $('bpmUp').addEventListener('click', () => setBpm(params.bpm + 1));
  $('btnTap').addEventListener('click', tap);
  $('bpb').addEventListener('input', (e) => { setParam('beatsPerBar', Number(e.target.value)); $('bpbOut').textContent = e.target.value; buildBeatDots(); });
  $('metroVol').addEventListener('input', (e) => { setParam('metroVol', Number(e.target.value)); $('mvOut').textContent = (e.target.value * 10).toFixed(1); });
  $('loopLevel').addEventListener('input', (e) => setParam('loopLevel', Number(e.target.value)));
  $('lMain').addEventListener('click', () => loopCmd('main'));
  $('lStop').addEventListener('click', () => loopCmd('stop'));
  $('lUndo').addEventListener('click', () => loopCmd('undo'));
  $('lRedo').addEventListener('click', () => loopCmd('redo'));
  $('lClear').addEventListener('click', () => loopCmd('clear'));
  $('lExport').addEventListener('click', () => { if (needPro('Saving loops as WAV files is part of Pro')) return; ctx ? send({ type: 'exportLoop' }) : toast('Power up first (top-right button)'); });
  updateLooper(loopInfo);
  if (!STANDALONE && !window.NativeAudio && 'serviceWorker' in navigator && window.isSecureContext && location.protocol !== 'file:') {
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((reg) => {
      reg.update().catch(() => {});
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
    }).catch(() => {});
    // a new version took over: reload once so its files are used (skip while audio is running)
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloaded) return;
      if (ctx && ctx.state === 'running') { toast('Update ready. Close and reopen the app to use it.', 5000); return; }
      reloaded = true; location.reload();
    });
  }
}
init();
if (NATIVE && NativeAudio.running && NativeAudio.running()) startAudio();   // the screen was rebuilt while playing
