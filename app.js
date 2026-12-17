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
const NON_TONE = ['monitor', 'bpm', 'beatsPerBar', 'metroOn', 'metroVol', 'loopSync', 'loopLevel'];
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
const SECTIONS = [
  { title: 'Input', toggle: 'gateOn', toggleLabel: 'Noise gate', controls: [
    { k: 'inputGain', label: 'Input gain', ...db(-12, 24) },
    { k: 'gateThresh', label: 'Gate threshold', min: -90, max: -20, step: 1, fmt: (v) => v + ' dB' }] },
  { title: 'Drive', toggle: 'driveOn', controls: [
    { k: 'drive', label: 'Drive', ...pct }, { k: 'driveTone', label: 'Tone', ...pct }, { k: 'driveLevel', label: 'Level', ...pct }] },
  { title: 'Amp', toggle: 'ampOn', seg: { k: 'ampModel', options: AMP_MODELS.map((m) => m.name) }, controls: [
    { k: 'ampGain', label: 'Gain', ...pct }, { k: 'bass', label: 'Bass', ...db(-12, 12) }, { k: 'mid', label: 'Mid', ...db(-12, 12) },
    { k: 'treble', label: 'Treble', ...db(-12, 12) }, { k: 'presence', label: 'Presence', ...db(-12, 12) }, { k: 'ampVolume', label: 'Volume', ...pct }] },
  { title: 'Cabinet', toggle: 'cabOn', seg: { k: 'cabType', options: ['1x12 combo', '4x12 stack'] }, controls: [] },
  { title: 'Chorus', toggle: 'chorusOn', controls: [
    { k: 'chorusRate', label: 'Rate', ...pct }, { k: 'chorusDepth', label: 'Depth', ...pct }, { k: 'chorusMix', label: 'Mix', ...pct }] },
  { title: 'Delay', toggle: 'delayOn',
    select: { k: 'delaySync', label: 'Sync to tempo', options: [[0, 'Off (use time)'], [1, '1/4'], [0.75, 'Dotted 1/8'], [0.5, '1/8'], [1 / 3, '1/8 triplet'], [0.25, '1/16']] },
    controls: [
      { k: 'delayTime', label: 'Time', min: 20, max: 2000, step: 5, fmt: (v) => v + ' ms' },
      { k: 'delayFeedback', label: 'Feedback', min: 0, max: 0.95, step: 0.01, fmt: (v) => Math.round(v * 100) + '%' },
      { k: 'delayTone', label: 'Tone', ...pct }, { k: 'delayMix', label: 'Mix', ...pct }] },
  { title: 'Reverb', toggle: 'reverbOn', controls: [
    { k: 'reverbSize', label: 'Size', ...pct }, { k: 'reverbDamp', label: 'Damping', ...pct }, { k: 'reverbMix', label: 'Mix', ...pct }] },
  { title: 'Output', toggle: 'monitor', toggleLabel: 'Hear live guitar', controls: [
    { k: 'master', label: 'Master', ...db(-24, 6) }] },
];

const bound = []; // [{k, apply(v)}] to refresh UI when a preset loads
function buildBoard() {
  const board = $('board');
  for (const s of SECTIONS) {
    const card = document.createElement('section');
    card.className = 'card pedal';
    const head = document.createElement('div'); head.className = 'cardhead';
    const h = document.createElement('h3'); h.textContent = s.title; head.appendChild(h);
    if (s.toggle) {
      const wrap = document.createElement('label'); wrap.className = 'swlab';
      if (s.toggleLabel) wrap.append(s.toggleLabel);
      const sw = document.createElement('span'); sw.className = 'sw';
      sw.innerHTML = '<input type="checkbox"><span></span>';
      const cb = sw.querySelector('input');
      const isPedal = s.toggle !== 'monitor' && s.toggle !== 'gateOn';
      const apply = (v) => { cb.checked = !!v; if (isPedal) { card.classList.toggle('off', !v); card.classList.toggle('onstate', !!v); } };
      cb.addEventListener('change', () => { setParam(s.toggle, cb.checked); apply(cb.checked); });
      bound.push({ k: s.toggle, apply });
      wrap.appendChild(sw); head.appendChild(wrap);
    }
    card.appendChild(head);
    if (s.seg) {
      const seg = document.createElement('div'); seg.className = 'seg';
      const btns = s.seg.options.map((name, i) => {
        const b = document.createElement('button'); b.textContent = name;
        b.addEventListener('click', () => { setParam(s.seg.k, i); apply(i); });
        seg.appendChild(b); return b;
      });
      const apply = (v) => btns.forEach((b, i) => b.classList.toggle('sel', i === (v | 0)));
      bound.push({ k: s.seg.k, apply }); card.appendChild(seg);
    }
    if (s.select) {
      const row = document.createElement('div'); row.className = 'selrow';
      row.append(s.select.label);
      const sel = document.createElement('select');
      s.select.options.forEach(([v, name]) => { const o = document.createElement('option'); o.value = v; o.textContent = name; sel.appendChild(o); });
      const apply = (v) => {
        let best = 0; s.select.options.forEach(([ov], i) => { if (Math.abs(ov - v) < 1e-3) best = i; });
        sel.selectedIndex = best; updateDelayTimeEnabled();
      };
      sel.addEventListener('change', () => { setParam(s.select.k, Number(sel.value)); updateDelayTimeEnabled(); });
      bound.push({ k: s.select.k, apply }); row.appendChild(sel); card.appendChild(row);
    }
    const grid = document.createElement('div'); grid.className = 'ctls'; card.appendChild(grid);
    for (const c of s.controls) {
      const div = document.createElement('div'); div.className = 'ctl'; div.dataset.k = c.k;
      div.innerHTML = `<label>${c.label} <output></output></label><input type="range" min="${c.min}" max="${c.max}" step="${c.step}">`;
      const r = div.querySelector('input'), out = div.querySelector('output');
      const apply = (v) => { r.value = v; out.textContent = c.fmt(Number(v)); };
      r.addEventListener('input', () => { const v = Number(r.value); out.textContent = c.fmt(v); setParam(c.k, v); });
      r.addEventListener('dblclick', () => { apply(DEFAULTS[c.k]); setParam(c.k, DEFAULTS[c.k]); });
      bound.push({ k: c.k, apply }); grid.appendChild(div);
    }
    board.appendChild(card);
  }
}
function updateDelayTimeEnabled() {
  const el = document.querySelector('.ctl[data-k="delayTime"]');
  if (el) { el.style.opacity = params.delaySync > 0 ? 0.4 : ''; el.querySelector('input').disabled = params.delaySync > 0; }
}
function refreshUI() {
  for (const b of bound) b.apply(params[b.k]);
  $('bpmVal').textContent = params.bpm;
  $('metroOn').checked = params.metroOn; $('loopSync').checked = params.loopSync;
  $('bpb').value = params.beatsPerBar; $('bpbOut').textContent = params.beatsPerBar;
  $('metroVol').value = params.metroVol; $('mvOut').textContent = (params.metroVol * 10).toFixed(1);
  $('loopLevel').value = params.loopLevel;
  buildBeatDots();
}

// ------------------------------------------------------------------ presets
const FACTORY = {
  'Clean Sparkle': { ampModel: 0, ampGain: 0.35, treble: 2, presence: 1, cabType: 0, chorusOn: true, chorusRate: 0.35, chorusDepth: 0.6, chorusMix: 0.5, reverbOn: true, reverbMix: 0.25, reverbSize: 0.6 },
  'Blues Crunch': { ampModel: 1, ampGain: 0.45, mid: 2, cabType: 0, driveOn: true, drive: 0.3, driveTone: 0.45, driveLevel: 0.55, reverbOn: true, reverbMix: 0.15 },
  'Classic Rock': { ampModel: 1, ampGain: 0.8, bass: 1, mid: 1, treble: 1, cabType: 1, delayOn: true, delayTime: 380, delayFeedback: 0.25, delayMix: 0.18, reverbMix: 0.12 },
  'High Gain': { ampModel: 2, ampGain: 0.7, bass: 2, mid: -3, treble: 1, presence: 2, cabType: 1, gateThresh: -50, driveOn: true, drive: 0.15, driveTone: 0.6, driveLevel: 0.75, reverbMix: 0.08 },
  'Ambient Swell': { ampModel: 0, ampGain: 0.3, cabType: 0, chorusOn: true, chorusRate: 0.2, chorusDepth: 0.7, chorusMix: 0.5, delayOn: true, delaySync: 0.75, delayFeedback: 0.55, delayTone: 0.4, delayMix: 0.4, reverbOn: true, reverbSize: 0.92, reverbDamp: 0.3, reverbMix: 0.45 },
};
let userPresets = store.get('gfx.presets', {});
function toneOf(obj) { const t = {}; for (const k of TONE_KEYS) t[k] = obj[k] ?? DEFAULTS[k]; return t; }
function fillPresetSelect(selected) {
  const sel = $('selPreset'); sel.innerHTML = '';
  const add = (group, names, prefix) => {
    const g = document.createElement('optgroup'); g.label = group;
    for (const n of names) { const o = document.createElement('option'); o.value = prefix + n; o.textContent = n; g.appendChild(o); }
    sel.appendChild(g);
  };
  sel.appendChild(Object.assign(document.createElement('option'), { value: '', textContent: '— Current sound —' }));
  add('Factory', Object.keys(FACTORY), 'f:');
  if (Object.keys(userPresets).length) add('My presets', Object.keys(userPresets).sort(), 'u:');
  sel.value = selected || '';
}
function loadPreset(key) {
  let t;
  if (key.startsWith('f:')) t = toneOf({ ...DEFAULTS, ...FACTORY[key.slice(2)] });
  else if (key.startsWith('u:')) t = toneOf(userPresets[key.slice(2)]);
  if (!t) return;
  Object.assign(params, t);
  send({ type: 'params', params: t });
  store.set('gfx.params', params); store.set('gfx.lastPreset', key);
  refreshUI();
}
function savePreset() {
  const cur = $('selPreset').value;
  const name = prompt('Preset name', cur.startsWith('u:') ? cur.slice(2) : '');
  if (!name) return;
  userPresets[name.trim().slice(0, 40)] = toneOf(params);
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
  try {
    const data = JSON.parse(await file.text());
    const incoming = data.presets || {};
    let n = 0;
    for (const [name, p] of Object.entries(incoming)) { if (p && typeof p === 'object') { userPresets[String(name).slice(0, 40)] = toneOf(p); n++; } }
    store.set('gfx.presets', userPresets); fillPresetSelect(''); toast(`Imported ${n} preset${n === 1 ? '' : 's'}`);
  } catch { toast('That file is not a GuitarFX preset file'); }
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
function connectInput(s) {
  if (source) source.disconnect();
  stream = s;
  source = ctx.createMediaStreamSource(stream);
  source.connect(node); source.connect(analyser);
}
async function startAudio() {
  if (!window.isSecureContext) { toast('The microphone needs HTTPS (or localhost). Host the app over HTTPS.', 6000); return; }
  if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) { toast('This browser lacks the audio features this app needs. Use Chrome.', 6000); return; }
  try {
    ctx = new AudioContext({ latencyHint: 'interactive' });
    await ctx.audioWorklet.addModule(ENGINE_URL);
    node = new AudioWorkletNode(ctx, 'guitar-engine', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 1, channelCountMode: 'explicit' });
    node.port.onmessage = onEngineMessage;
    node.connect(ctx.destination);
    send({ type: 'params', params });
    analyser = ctx.createAnalyser(); analyser.fftSize = 4096;
    connectInput(await getInput(store.get('gfx.device', '')).catch(() => getInput()));
    await ctx.resume();
    $('btnPower').textContent = 'On'; $('btnPower').classList.add('on');
    $('intro').hidden = true; $('statusCard').hidden = false;
    showLatency(); listDevices(); requestWakeLock();
  } catch (e) {
    console.error(e);
    toast(e.name === 'NotAllowedError' ? 'Microphone permission was denied.' : 'Could not start audio: ' + e.message, 6000);
    if (ctx) { ctx.close(); ctx = null; node = null; }
  }
}
async function toggleAudio() {
  if (!ctx) return startAudio();
  if (ctx.state === 'running') { await ctx.suspend(); $('btnPower').textContent = 'Off'; $('btnPower').classList.remove('on'); }
  else { await ctx.resume(); $('btnPower').textContent = 'On'; $('btnPower').classList.add('on'); requestWakeLock(); }
}
function showLatency() {
  if (!ctx) return;
  const ms = Math.round(((ctx.baseLatency || 0) + (ctx.outputLatency || 0)) * 1000);
  $('latency').textContent = ms ? ms + ' ms' : 'n/a';
}
async function listDevices() {
  const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
  const sel = $('selDevice'); sel.innerHTML = '';
  const current = stream?.getAudioTracks()[0]?.getSettings().deviceId;
  devs.forEach((d, i) => { const o = document.createElement('option'); o.value = d.deviceId; o.textContent = d.label || `Input ${i + 1}`; sel.appendChild(o); });
  if (current) sel.value = current;
}
async function changeDevice(id) {
  try {
    const s = await getInput(id);
    stream?.getTracks().forEach((t) => t.stop());
    connectInput(s); store.set('gfx.device', id); toast('Input switched');
  } catch (e) { toast('Could not open that input: ' + e.message); }
}
async function requestWakeLock() {
  try { if ('wakeLock' in navigator && document.visibilityState === 'visible') wakeLock = await navigator.wakeLock.request('screen'); } catch {}
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && ctx?.state === 'running') requestWakeLock(); });
navigator.mediaDevices?.addEventListener?.('devicechange', () => { if (ctx) listDevices(); });

// ------------------------------------------------------------------ engine → UI
let recChunks = [], recStart = 0, recTimer = null;
function onEngineMessage(e) {
  const m = e.data;
  if (m.type === 'meter') onMeter(m);
  else if (m.type === 'recChunk') recChunks.push(m.data);
  else if (m.type === 'recDone') finishTake();
  else if (m.type === 'loopData') {
    if (!m.data) { toast('Nothing in the looper yet'); return; }
    const name = `loop-${params.bpm}bpm${m.bars ? '-' + m.bars + 'bars' : ''}-${stamp()}.wav`;
    download(encodeWav([m.data], ctx.sampleRate), name);
  }
}
function onMeter(m) {
  const toPct = (v) => Math.max(0, Math.min(100, (20 * Math.log10(v + 1e-9) + 60) / 60 * 100));
  $('mIn').style.width = toPct(m.inPeak) + '%'; $('mOut').style.width = toPct(m.outPeak) + '%';
  if (m.inPeak > 0.98) { $('clipIn').classList.add('on'); clearTimeout(onMeter._c); onMeter._c = setTimeout(() => $('clipIn').classList.remove('on'), 1500); }
  if (params.metroOn) setBeat(m.beat);
  updateLooper(m.loop);
}

// ------------------------------------------------------------------ looper UI
const LOOP_LABEL = { empty: 'Looper: empty', rec: 'Recording…', play: 'Playing', odub: 'Overdubbing', stop: 'Stopped' };
const MAIN_LABEL = { empty: 'REC', rec: 'PLAY', play: 'DUB', odub: 'PLAY', stop: 'PLAY' };
function updateLooper(l) {
  loopInfo = l;
  const el = $('looper');
  el.className = 'looper ' + l.state;
  let label = LOOP_LABEL[l.state];
  if (l.state === 'rec' && l.target) label = 'Finishing bar…';
  $('lLabel').textContent = label;
  $('lMain').textContent = MAIN_LABEL[l.state];
  const fs = ctx ? ctx.sampleRate : 48000;
  let prog = 0, info = '';
  if (l.state === 'rec') { prog = l.target ? l.recLen / l.target : (l.recLen / fs % 4) / 4; info = (l.recLen / fs).toFixed(1) + ' s'; }
  else if (l.len) { prog = l.pos / l.len; info = `${(l.len / fs).toFixed(1)} s${l.bars ? ' · ' + l.bars + ' bar' + (l.bars > 1 ? 's' : '') : ''} · ${l.layers} layer${l.layers > 1 ? 's' : ''}`; }
  $('lProg').style.width = (prog * 100).toFixed(1) + '%';
  $('lInfo').textContent = info;
  $('lUndo').disabled = !(l.layers > 0) || l.state === 'rec';
  $('lRedo').disabled = !(l.redo > 0);
  $('lClear').disabled = l.state === 'empty';
  const locked = l.len > 0 && params.loopSync && l.bars > 0;
  $('bpmDown').disabled = $('bpmUp').disabled = $('btnTap').disabled = $('bpb').disabled = locked;
  $('bpmLockNote').hidden = !locked;
}
function loopCmd(cmd) {
  if (!ctx) { toast('Tap Start first'); return; }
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
  if (!ctx) { toast('Tap Start first'); return; }
  const btn = $('btnRec');
  if (!btn.classList.contains('on')) {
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
  toast('Take saved below. Tap Download WAV to keep it.');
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
  if (!analyser || t - tunerLast < 70) return;
  tunerLast = t;
  if (!tunerBuf) tunerBuf = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(tunerBuf);
  const hz = yin(tunerBuf, ctx.sampleRate);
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
  if (!ctx) { toast('Tap Start first'); return; }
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
  buildBoard(); refreshUI(); updateDelayTimeEnabled();
  fillPresetSelect(store.get('gfx.lastPreset', ''));
  $('btnPower').addEventListener('click', toggleAudio);
  $('btnRec').addEventListener('click', toggleTake);
  $('btnTuner').addEventListener('click', openTuner);
  $('tClose').addEventListener('click', closeTuner);
  $('tMute').addEventListener('change', () => send({ type: 'params', params: { monitor: $('tMute').checked ? false : monitorBefore } }));
  $('selDevice').addEventListener('change', (e) => changeDevice(e.target.value));
  $('selPreset').addEventListener('change', (e) => e.target.value && loadPreset(e.target.value));
  $('btnSavePreset').addEventListener('click', savePreset);
  $('btnMore').addEventListener('click', () => ($('presetMore').hidden = !$('presetMore').hidden));
  $('btnDelPreset').addEventListener('click', deletePreset);
  $('btnExportPreset').addEventListener('click', exportPresets);
  $('fileImport').addEventListener('change', (e) => { if (e.target.files[0]) importPresets(e.target.files[0]); e.target.value = ''; });
  $('metroOn').addEventListener('change', (e) => { setParam('metroOn', e.target.checked); if (!e.target.checked) setBeat(-1); });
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
  $('lExport').addEventListener('click', () => (ctx ? send({ type: 'exportLoop' }) : toast('Tap Start first')));
  updateLooper(loopInfo);
  if (!STANDALONE && 'serviceWorker' in navigator && window.isSecureContext && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
}
init();
