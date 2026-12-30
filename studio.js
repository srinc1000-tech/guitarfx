/* Loboto-Tone Studio — 8-track recorder + drum machine (Pro; free = 2 tracks).
 * Talks to the audio engine (engine.js Studio / native studio.hpp) through a small backend
 * so the same screen works in the Android app and the web version. */
'use strict';
(() => {
const TRACKS = 8, INST = 8, STEPS = 16, PATS = 4, FREE_TRACKS = 2, MAX_BARS = 512, PEAK_BLOCK = 1024;
const INST_NAMES = ['Kick', 'Snare', 'Clap', 'Hi-hat', 'Open hat', 'Low tom', 'High tom', 'Crash'];
const PAT_NAMES = ['A', 'B', 'C', 'D'];
const PAT_DESC = ['Main beat', 'Fill', 'Main + crash', 'Breakdown'];
const COLORS = ['#34f0c8', '#ff6fae', '#f3c76b', '#7fd0ff', '#c792ff', '#8cf07a', '#ff9f5a', '#e8e8f0'];
const ALPH = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

// ------------------------------------------------------------------ ready-made beats
// rows: kick, snare, clap, hat, open hat, low tom, high tom, crash.  x = hit, X = accent, . = rest
const BEATS = {
  Rock: { bpm: 120, swing: 0, mode: 0, A: ['x.......x.x.....', '....X.......X...', '', 'x.x.x.x.x.x.x.x.', '', '', '', ''],
          B: ['x.......x.......', '....X...X.X.....', '', 'x.x.x.x.........', '', '............XX.X', '..........XX....', ''] },
  Pop: { bpm: 110, swing: 0, mode: 0, A: ['x.....x.x.......', '....X.......X...', '....x.......x...', 'x.x.x.x.x.x.x.x.', '', '', '', ''],
         B: ['x.....x.x.......', '....X...x.xxXxXX', '....x...........', 'x.x.x.x.........', '', '', '', ''] },
  Funk: { bpm: 100, swing: 0.35, mode: 0, A: ['x..x......x..x..', '....X..x.x..X..x', '', 'xxxxxxx.xxxxxxx.', '.......x.......x', '', '', ''],
          B: ['x..x......x.....', '....X..x.xX.XXXX', '', 'xxxxxxx.xx......', '.......x........', '', '', ''] },
  Blues: { bpm: 88, swing: 1, mode: 1, A: ['x.......x.......', '....X.......X...', '', 'x.x.x.x.x.x.x.x.', '', '', '', ''],
           B: ['x.......x.......', '....X.......X.X.', '', 'x.x.x.x.........', '', '..........x.X...', '........X.......', ''] },
  'Hip-Hop': { bpm: 88, swing: 0.55, mode: 0, A: ['x......x..x.....', '....X.......X...', '....x.......x...', 'x.x.x.x.x.x.x.xx', '', '', '', ''],
               B: ['x......x..x.x...', '....X.......X.XX', '....x.......x...', 'x.x.x.x.x.x.....', '', '', '', ''] },
  Metal: { bpm: 160, swing: 0, mode: 0, A: ['xxxxxxxxxxxxxxxx', '....X.......X...', '', 'x.x.x.x.x.x.x.x.', '', '', '', ''],
           B: ['xxxxxxxx........', '....X...XXXX....', '', 'x.x.x.x.........', '', '............XXXX', '........XXXX....', ''] },
  Reggae: { bpm: 76, swing: 0.6, mode: 1, A: ['........X.......', '........x.......', '', 'x.x.x.x.x.x.x.x.', '..............x.', '', '', ''],
            B: ['........X.......', '........x...x.xX', '', 'x.x.x.x.x.x.....', '', '', '............x...', ''] },
  Disco: { bpm: 120, swing: 0, mode: 0, A: ['x...x...x...x...', '....x.......x...', '....X.......X...', 'x...x...x...x...', '..x...x...x...x.', '', '', ''],
           B: ['x...x...x...x...', '....x...x.x.XXXX', '....X.......X...', 'x...x...x.......', '..x...x.........', '', '', ''] },
};
function buildPatterns(style) {
  const b = BEATS[style], pat = new Uint8Array(PATS * INST * STEPS);
  const put = (pi, rows) => rows.forEach((r, inst) => { for (let s = 0; s < STEPS; s++) { const ch = r[s]; if (ch === 'x') pat[(pi * INST + inst) * STEPS + s] = 1; else if (ch === 'X') pat[(pi * INST + inst) * STEPS + s] = 2; } });
  put(0, b.A); put(1, b.B); put(2, b.A);
  pat[(2 * INST + 7) * STEPS] = 2; pat[(2 * INST + 3) * STEPS] = 0;              // C = A + crash on the one
  put(3, ['x.........x.....', '........X.......', '', 'x...x...x...x...', '', '', '', '']); // D = half-time breakdown
  return pat;
}
const autoArrange = (bars) => Array.from({ length: bars }, (_, i) => (i % 4 === 3 ? 1 : i % 4 === 0 ? 2 : 0));

// ------------------------------------------------------------------ backend (native bridge or audio worklet + IndexedDB)
const pending = new Map(); let reqId = 0;
function req(msg, transfer) {
  return new Promise((res) => {
    if (!ctx) { res(null); return; }
    const id = ++reqId; pending.set(id, res);
    send({ ...msg, type: 'studio', id }, transfer);
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); res(null); } }, 30000);
  });
}
let idbP = null;
function idb() {
  if (!idbP) idbP = new Promise((res, rej) => {
    const r = indexedDB.open('lobotone-songs', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('songs', { keyPath: 'name' });
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  return idbP;
}
async function idbDo(mode, fn) {
  const db = await idb();
  return new Promise((res, rej) => { const tx = db.transaction('songs', mode); const st = tx.objectStore('songs'); const r = fn(st); tx.oncomplete = () => res(r && r.result); tx.onerror = () => rej(tx.error); });
}
const BE = NATIVE ? {
  cmd: (c, a = 0) => NativeAudio.studio(c, a | 0),
  drums: (pat, arr) => NativeAudio.studioDrums(Array.from(pat).join(','), Array.from(arr).join(',')),
  peaks: async (t, from) => String(NativeAudio.studioPeaks(t, from)),
  list: async () => JSON.parse(NativeAudio.songList()),
  save: async (name, meta, all) => JSON.parse(NativeAudio.songSave(name, JSON.stringify(meta), !!all)).ok,
  load: async (name) => { const s = String(NativeAudio.songLoad(name) || ''); return s ? JSON.parse(s) : null; },
  del: async (name) => NativeAudio.songDelete(name),
  rename: async (a, b) => NativeAudio.songRename(a, b),
  exportWav: async (name) => {
    const r = JSON.parse(NativeAudio.studioExport(name));
    toast(r.ok ? `Song saved to Music › Loboto-Tone › ${r.name}` : 'Could not save the song', 4500);
  },
  notes: async () => (NativeAudio.studioNotes ? JSON.parse(NativeAudio.studioNotes()) : null),
  playKeys: async (t, regions, keep) => !!NativeAudio.studioPlayKeys(t, JSON.stringify(regions), !!keep),
  saveTracks: (folder, parts) => new Promise((res) => {
    window.onStems = (i, n, done) => { if (i < n) toast(`Saving track ${i + 1} of ${n}…`, 4000); else { toast(done === n ? `${n} files saved to Music › Loboto-Tone › ${folder}` : `Only ${done} of ${n} files could be saved. Is the phone full?`, 6000); res(done === n); } };
    toast(`Saving track 1 of ${parts.length}…`, 4000); NativeAudio.studioStems(folder, JSON.stringify(parts));
  }),
} : {
  cmd: (c, a = 0) => send({ type: 'studio', cmd: c, arg: a }),
  drums: (pat, arr) => send({ type: 'studio', cmd: 'drums', pat: new Uint8Array(pat), arr: new Uint8Array(arr), n: arr.length }),
  peaks: async (t, from) => { const m = await req({ cmd: 'peaks', t, from }); return m ? m.s : ''; },
  list: async () => { try { const all = await idbDo('readonly', (s) => s.getAll()); return (all || []).map((r) => ({ name: r.name, modified: r.modified })).sort((a, b) => b.modified - a.modified); } catch { return []; } },
  save: async (name, meta, all) => {
    try {
      let tracks = null, sr = ctx ? ctx.sampleRate : 48000;
      if (all || state.dirty) { const m = await req({ cmd: 'dump' }); if (m) { tracks = m.tracks; sr = m.sr; } }
      if (!tracks) { const old = await idbDo('readonly', (s) => s.get(name)); tracks = old ? old.tracks : []; sr = old ? old.sr : sr; }
      await idbDo('readwrite', (s) => s.put({ name, meta, tracks, sr, modified: Date.now() }));
      return true;
    } catch { return false; }
  },
  load: async (name) => {
    try {
      const r = await idbDo('readonly', (s) => s.get(name)); if (!r) return null;
      BE.cmd('stop'); await req({ cmd: 'load', tracks: r.tracks.map((a) => (a ? new Int16Array(a) : null)), sr: r.sr });
      return r.meta;
    } catch { return null; }
  },
  del: async (name) => { try { await idbDo('readwrite', (s) => s.delete(name)); return true; } catch { return false; } },
  rename: async (a, b) => {
    try { const r = await idbDo('readonly', (s) => s.get(a)); if (!r || await idbDo('readonly', (s) => s.get(b))) return false; r.name = b; await idbDo('readwrite', (s) => { s.delete(a); return s.put(r); }); return true; } catch { return false; }
  },
  exportWav: async (name) => {
    const m = await req({ cmd: 'export' });
    if (!m || !m.data) { toast('Could not render the song'); return; }
    download(encodeWav([m.data], ctx.sampleRate), `${name.replace(/[^A-Za-z0-9 _-]/g, '').trim().replace(/ /g, '-') || 'song'}-${stamp()}.wav`);
  },
  notes: async () => { const m = await req({ cmd: 'notes' }); return m ? m.take : null; },
  playKeys: async (t, regions, keep) => { const m = await req({ cmd: 'playKeys', t, regions, keep: !!keep }); return !!(m && m.ok); },
  saveTracks: async (folder, parts) => {   // browsers only allow one download at a time: put them in one zip
    const files = [];
    for (let i = 0; i < parts.length; i++) {
      toast(`Saving track ${i + 1} of ${parts.length}…`, 4000);
      const m = await req({ cmd: 'export', only: parts[i].only }); if (!m || !m.data) { toast('Could not save the tracks'); return false; }
      files.push({ name: `${folder}/${parts[i].name}.wav`, data: new Uint8Array(await encodeWav([m.data], ctx.sampleRate).arrayBuffer()) });
    }
    download(zip(files), folder + '.zip'); toast(`${parts.length} files saved in ${folder}.zip`, 5000); return true;
  },
};
// a plain zip (stored, not squeezed: WAV hardly gets smaller)
function zip(files) {
  const T = new Uint32Array(256).map((_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
  const crc = (d) => { let c = 0xffffffff; for (let i = 0; i < d.length; i++) c = T[(c ^ d[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const now = new Date(), time = now.getHours() << 11 | now.getMinutes() << 5 | now.getSeconds() >> 1, date = (now.getFullYear() - 1980) << 9 | (now.getMonth() + 1) << 5 | now.getDate();
  const out = [], dir = []; let at = 0;
  for (const f of files) {
    const nm = new TextEncoder().encode(f.name), c = crc(f.data), n = f.data.length;
    const common = (v, o) => { v.setUint16(o, 20, true); v.setUint16(o + 2, 0x800, true); v.setUint16(o + 6, time, true); v.setUint16(o + 8, date, true); v.setUint32(o + 10, c, true); v.setUint32(o + 14, n, true); v.setUint32(o + 18, n, true); v.setUint16(o + 22, nm.length, true); };
    const h = new DataView(new ArrayBuffer(30)); h.setUint32(0, 0x04034b50, true); common(h, 4); out.push(h.buffer, nm, f.data);
    const d = new DataView(new ArrayBuffer(46)); d.setUint32(0, 0x02014b50, true); d.setUint16(4, 20, true); common(d, 6); d.setUint32(42, at, true); dir.push(d.buffer, nm);
    at += 30 + nm.length + n;
  }
  const size = dir.reduce((s, x) => s + x.byteLength, 0), e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, size, true); e.setUint32(16, at, true);
  return new Blob([...out, ...dir, e.buffer], { type: 'application/zip' });
}

// ------------------------------------------------------------------ song state
const S = {   // the song (saved as song.json)
  name: 'Song 1', bars: 16, style: 'Rock', pat: buildPatterns('Rock'), arr: autoArrange(16),
  tracks: Array.from({ length: TRACKS }, (_, i) => ({ name: 'Track ' + (i + 1), vol: 0.8 })),
  mute: 0, solo: 0, loop: false, drOn: true, drVol: 0.7, swing: 0, swingMode: 0, arm: 0, latAuto: true, latMs: 0,
};
const state = { st: 0, pos: 0, lens: new Array(TRACKS).fill(0), undo: false, recT: -1, dirty: 0, max: 0, prevSt: 0 };
const peaks = Array.from({ length: TRACKS }, () => '');
let keysBefore = null;   // a track's keys before the last change, for Undo
let open = false, uiRecStart = 0, saveTimer = 0, sr = 48000, autoLat = 0, editPat = 0, auditioning = false;

const fs_ = () => (ctx && ctx.sampleRate) || sr;
const beatLen = () => fs_() * 60 / params.bpm;
const barLen = () => beatLen() * (params.beatsPerBar | 0 || 4);
const proOk = () => isPro();
const allowedTracks = () => (proOk() ? TRACKS : FREE_TRACKS);

function meta() {
  return { v: 1, name: S.name, bars: S.bars, bpm: params.bpm, bpb: params.beatsPerBar, style: S.style, pat: Array.from(S.pat), arr: S.arr.slice(),
    tracks: S.tracks.map((t) => ({ ...t })), mute: S.mute, solo: S.solo, loop: S.loop, drOn: S.drOn, drVol: S.drVol, swing: S.swing, swingMode: S.swingMode, arm: S.arm, latAuto: S.latAuto, latMs: S.latMs };
}
function applyMeta(m) {
  S.name = m.name || S.name; S.bars = m.bars || 16; S.style = m.style || 'Rock';
  S.pat = new Uint8Array(m.pat && m.pat.length === PATS * INST * STEPS ? m.pat : buildPatterns(S.style));
  S.arr = Array.isArray(m.arr) ? m.arr.slice(0, MAX_BARS) : autoArrange(S.bars);
  S.tracks = Array.from({ length: TRACKS }, (_, i) => ({ name: 'Track ' + (i + 1), vol: 0.8, ...(m.tracks && m.tracks[i]) }));
  for (const k of ['mute', 'solo', 'loop', 'drOn', 'drVol', 'swing', 'swingMode', 'arm', 'latAuto', 'latMs']) if (m[k] != null) S[k] = m[k];
  keysBefore = null; renderQ();
  if (m.bpm) setParam('bpm', m.bpm); if (m.bpb) setParam('beatsPerBar', m.bpb);
  if (typeof setBpm === 'function' && m.bpm) setBpm(m.bpm);
  pushAll();
}
function pushParams() {
  S.tracks.forEach((t, i) => setParam('stVol' + i, t.vol));
  setParam('stMute', S.mute); setParam('stSolo', S.solo); setParam('stArm', S.arm); setParam('stLoop', S.loop ? 1 : 0);
  setParam('songBars', S.bars); setParam('drOn', S.drOn ? 1 : 0); setParam('drVol', S.drVol);
  setParam('swing', S.swing); setParam('swingMode', S.swingMode); setParam('stLat', S.latAuto ? autoLat : S.latMs);
}
function pushDrums() {
  while (S.arr.length < S.bars) S.arr.push(S.arr.length % 4 === 3 ? 1 : 0);
  BE.drums(S.pat, S.arr.slice(0, S.bars));
}
function pushAll() { if (!ctx) return; pushParams(); pushDrums(); }
function scheduleSave(all = false) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveSong(all), 1200);
}
async function saveSong(all = false) {
  clearTimeout(saveTimer);
  if (!ctx) return;
  if (state.st !== 0 && !all) { scheduleSave(); return; }   // never write while the tape is rolling
  await BE.save(S.name, meta(), all);
  store.set('gfx.song', S.name);
}

// ------------------------------------------------------------------ DOM
const H = (h) => { const t = document.createElement('template'); t.innerHTML = h.trim(); return t.content.firstChild; };
const root = H(`<div class="studio" id="studio" hidden>
  <div class="stbar">
    <button id="stBack" class="tb icon" aria-label="Back to the pedals"><svg viewBox="0 0 24 24" width="20" height="20"><path d="M15 5l-7 7 7 7" stroke="currentColor" stroke-width="2.4" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
    <button id="stSong" class="stsong"><span id="stSongName">Song 1</span> ▾</button>
    <div class="sttrans">
      <button id="stRew" aria-label="Back to start"><svg viewBox="0 0 24 24" width="18" height="18"><path d="M6 5v14M19 5l-10 7 10 7z" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg></button>
      <button id="stPlay" aria-label="Play or stop"><svg class="i-play" viewBox="0 0 24 24" width="20" height="20"><path d="M7 4l13 8-13 8z" fill="currentColor"/></svg><svg class="i-stop" viewBox="0 0 24 24" width="18" height="18"><rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor"/></svg></button>
      <button id="stRec" class="strec" aria-label="Record on the armed track"><i></i></button>
    </div>
    <div class="sttime"><b id="stTime">1.1</b><span id="stClock">0:00</span></div>
    <div class="sttempo"><button id="stBpmDn" aria-label="Slower">−</button><span id="stBpm">120</span><button id="stBpmUp" aria-label="Faster">+</button>
      <select id="stSig" aria-label="Time signature"><option value="2">2/4</option><option value="3">3/4</option><option value="4">4/4</option><option value="5">5/4</option><option value="6">6/4</option><option value="7">7/4</option></select></div>
    <button id="stLoopBtn" class="sttog">Loop</button>
    <button id="stClickBtn" class="sttog">Click</button>
    <button id="stUndo" class="sttog" disabled>Undo</button>
    <button id="stKeysBtn" class="sttog">🎹 Keys</button>
    <button id="stMore" class="tb icon" aria-label="Song menu"><svg viewBox="0 0 24 24" width="20" height="20"><circle cx="5" cy="12" r="2.2" fill="currentColor"/><circle cx="12" cy="12" r="2.2" fill="currentColor"/><circle cx="19" cy="12" r="2.2" fill="currentColor"/></svg></button>
  </div>
  <div class="stbody">
    <div class="stheads" id="stHeads"></div>
    <div class="stscroll" id="stScroll"><div class="stspacer" id="stSpacer"></div><canvas id="stCanvas"></canvas></div>
    <div class="stcount" id="stCount" hidden></div>
  </div>
  <div class="stkeys" id="stKeys" hidden>
    <div class="kbbar">
      <div class="kbsounds" id="kbSounds"></div>
      <button id="kbOctDn" aria-label="Octave down">◀</button><span id="kbOct" class="small">C3</span><button id="kbOctUp" aria-label="Octave up">▶</button>
      <label class="small dim">Vol <input type="range" id="kbVol" min="0" max="1.5" step="0.05"></label>
      <label class="small dim">Quantize <select id="kbQ" aria-label="Quantize the keys on this track"><option value="0">Off</option><option value="4">1/4</option><option value="8">1/8</option><option value="16">1/16</option></select></label>
      <button id="kbFeel" aria-label="How closely to quantize">Tight</button>
      <button id="kbClose" class="tb">✕</button>
    </div>
    <div class="kbkeys" id="kbKeys"></div>
  </div>
  <div class="stsheet" id="drumEd" hidden>
    <div class="dehead">
      <div class="destyles" id="deStyles"></div>
      <button id="deDone" class="tb">Done</button>
    </div>
    <div class="derow2">
      <div class="detabs" id="deTabs"></div>
      <button id="deTry" class="sttog">▶ Try</button>
      <label class="small dim">Swing <input type="range" id="deSwing" min="0" max="1" step="0.05"></label>
      <select id="deSwingMode" aria-label="Swing feel"><option value="0">16th swing</option><option value="1">Shuffle (8th)</option></select>
      <label class="small dim">Drums <input type="range" id="deVol" min="0" max="1.2" step="0.05"></label>
    </div>
    <div class="degrid" id="deGrid"></div>
  </div>
  <div class="stsheet stmenu" id="stMenu" hidden>
    <div class="dehead"><b>Songs</b><button id="stMenuClose" class="tb">Done</button></div>
    <div class="stmenubody">
      <div class="stcol">
        <div class="strowbtns"><button id="stNew">New song</button><button id="stRename">Rename</button><button id="stExport">Save as WAV</button><button id="stTracks">Save every track</button></div>
        <div class="strowbtns"><span class="dim small">Song length</span><button id="stLenDn">−</button><b id="stLen">16 bars</b><button id="stLenUp">+</button></div>
        <label class="small"><input type="checkbox" id="stLatAuto"> Line up recordings automatically <span class="dim" id="stLatInfo"></span></label>
        <label class="small dim" id="stLatRow">Recording delay fix <input type="range" id="stLatMs" min="0" max="300" step="1"> <span id="stLatVal">0 ms</span></label>
        <p class="dim small">Recordings are made through your current pedal settings. Tap a lane to pick the track to record on, tap a bar in the drum lane to change its beat, and tap the ruler to move the playhead. <b>Save every track</b> makes one WAV per track plus the drums, all the same length, for use in another music program. <b>Quantize</b> is in the 🎹 Keys bar and moves the keys you recorded on the chosen track onto the beat. Songs can be up to 5 minutes.</p>
      </div>
      <div class="stcol"><ul class="stsongs" id="stSongs"></ul></div>
    </div>
  </div>
</div>`);
document.body.appendChild(root);
const q = (id) => document.getElementById(id);
const cv = q('stCanvas'), g2 = cv.getContext('2d'), scroller = q('stScroll');
const RULER = 22, DRUMH = 34;
let laneH = 36, barW = 64, viewW = 0, viewH = 0;

function buildHeads() {
  const h = q('stHeads'); h.innerHTML = '';
  h.appendChild(H('<div class="sthr">BAR</div>'));
  const d = H(`<div class="sthd"><button class="stbeat" id="stBeatBtn">🥁 <span id="stStyle"></span></button><button class="stm" id="stDrMute">M</button></div>`);
  h.appendChild(d);
  for (let t = 0; t < TRACKS; t++) {
    const row = H(`<div class="sth" data-t="${t}"><button class="starm" aria-label="Record on this track"><i></i></button><div class="stname"><i class="stfill"></i><span></span></div><button class="stm">M</button><button class="sts">S</button></div>`);
    row.style.setProperty('--c', COLORS[t]);
    h.appendChild(row);
  }
  h.querySelector('#stBeatBtn').addEventListener('click', openDrumEd);
  h.querySelector('#stDrMute').addEventListener('click', () => { S.drOn = !S.drOn; setParam('drOn', S.drOn ? 1 : 0); renderHeads(); scheduleSave(); });
  h.querySelectorAll('.sth').forEach((row) => {
    const t = +row.dataset.t;
    row.querySelector('.starm').addEventListener('click', () => armTrack(t));
    row.querySelector('.stm').addEventListener('click', () => { S.mute ^= 1 << t; setParam('stMute', S.mute); renderHeads(); scheduleSave(); });
    row.querySelector('.sts').addEventListener('click', () => { S.solo ^= 1 << t; setParam('stSolo', S.solo); renderHeads(); scheduleSave(); });
    volDrag(row.querySelector('.stname'), t);
  });
}
function volDrag(elm, t) {   // drag sideways to set the volume, tap for the track menu
  let x0 = 0, v0 = 0, moved = false, id = null;
  elm.addEventListener('pointerdown', (e) => { id = e.pointerId; x0 = e.clientX; v0 = S.tracks[t].vol; moved = false; elm.setPointerCapture(id); });
  elm.addEventListener('pointermove', (e) => {
    if (e.pointerId !== id) return;
    const dx = e.clientX - x0; if (Math.abs(dx) > 6) moved = true;
    if (moved) { S.tracks[t].vol = Math.max(0, Math.min(1.2, v0 + dx / elm.clientWidth * 1.2)); setParam('stVol' + t, S.tracks[t].vol); renderHeads(); }
  });
  elm.addEventListener('pointerup', (e) => { if (e.pointerId !== id) return; id = null; if (moved) scheduleSave(); else trackMenu(t); });
  elm.addEventListener('pointercancel', () => { id = null; });
}
function renderHeads() {
  q('stStyle').textContent = S.style;
  q('stDrMute').classList.toggle('on', !S.drOn);
  document.querySelectorAll('#stHeads .sth').forEach((row) => {
    const t = +row.dataset.t, locked = t >= allowedTracks();
    row.classList.toggle('armed', S.arm === t); row.classList.toggle('locked', locked);
    row.querySelector('.stm').classList.toggle('on', !!((S.mute >> t) & 1));
    row.querySelector('.sts').classList.toggle('on', !!((S.solo >> t) & 1));
    row.querySelector('.stname span').textContent = (locked ? '🔒 ' : '') + S.tracks[t].name;
    row.querySelector('.stfill').style.width = Math.min(100, S.tracks[t].vol / 1.2 * 100) + '%';
  });
  q('stLoopBtn').classList.toggle('on', S.loop);
  q('stClickBtn').classList.toggle('on', !!params.metroOn);
  q('stBpm').textContent = Math.round(params.bpm);
  q('stSig').value = String(params.beatsPerBar | 0);
  q('stSongName').textContent = S.name;
}
function armTrack(t) {
  if (t >= allowedTracks()) { needPro('Recording on all 8 tracks is part of Pro'); return; }
  if (state.st === 2) { toast('Stop recording first'); return; }
  S.arm = t; setParam('stArm', t); renderHeads(); renderQ(); draw(); scheduleSave();
}
function trackMenu(t) {
  if (t >= allowedTracks()) { needPro('Recording on all 8 tracks is part of Pro'); return; }
  const has = state.lens[t] > 0;
  const choice = prompt(`${S.tracks[t].name}\n\nType a new name, or type DELETE to erase this track${has ? '' : ' (it is empty)'}:`, S.tracks[t].name);
  if (choice == null) return;
  if (choice.trim().toUpperCase() === 'DELETE') {
    if (!has) return;
    if (state.st === 2 && state.recT === t) { toast('Stop recording first'); return; }
    BE.cmd('clear', t); peaks[t] = ''; state.lens[t] = 0; S.tracks[t].keys = null; keysBefore = null; renderQ(); draw(); scheduleSave(true); toast(`${S.tracks[t].name} erased`);
  } else if (choice.trim()) { S.tracks[t].name = choice.trim().slice(0, 24); renderHeads(); scheduleSave(); }
}

// ------------------------------------------------------------------ timeline canvas
function songBarsShown() {
  const bl = barLen(); let last = S.bars;
  for (let t = 0; t < TRACKS; t++) last = Math.max(last, Math.ceil(state.lens[t] / bl));
  return Math.min(MAX_BARS, last + 4);
}
function layout() {
  if (!open) return;
  const r = scroller.getBoundingClientRect();
  viewW = Math.max(100, r.width); viewH = Math.max(100, r.height);
  laneH = Math.max(24, Math.floor((viewH - RULER - DRUMH) / TRACKS));
  root.style.setProperty('--laneH', laneH + 'px'); root.style.setProperty('--ruler', RULER + 'px'); root.style.setProperty('--drumh', DRUMH + 'px');
  barW = 16 * (params.beatsPerBar | 0 || 4);
  q('stSpacer').style.width = songBarsShown() * barW + 'px';
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  cv.width = Math.round(viewW * dpr); cv.height = Math.round(viewH * dpr);
  cv.style.width = viewW + 'px'; cv.style.height = viewH + 'px';
  g2.setTransform(dpr, 0, 0, dpr, 0, 0);
  draw();
}
const posToX = (p) => p / barLen() * barW;
function draw() {
  if (!open) return;
  const sx = scroller.scrollLeft, W = viewW, Hh = viewH, bpb = params.beatsPerBar | 0 || 4;
  const css = getComputedStyle(root), line = css.getPropertyValue('--line') || '#26303a', dim = css.getPropertyValue('--dim') || '#7f938f';
  g2.clearRect(0, 0, W, Hh);
  const b0 = Math.max(0, Math.floor(sx / barW)), b1 = Math.ceil((sx + W) / barW), shown = songBarsShown();
  // lanes background
  for (let t = 0; t < TRACKS; t++) {
    const y = RULER + DRUMH + t * laneH;
    g2.fillStyle = t === S.arm ? 'rgba(255,80,110,0.07)' : t % 2 ? 'rgba(255,255,255,0.015)' : 'rgba(255,255,255,0.03)';
    g2.fillRect(0, y, W, laneH);
    if (t >= allowedTracks()) { g2.fillStyle = 'rgba(0,0,0,0.35)'; g2.fillRect(0, y, W, laneH); }
  }
  // bars and beats
  g2.font = '11px system-ui, sans-serif'; g2.textBaseline = 'middle';
  for (let b = b0; b <= b1; b++) {
    const x = b * barW - sx;
    g2.fillStyle = b < S.bars ? line : 'rgba(255,255,255,0.06)'; g2.fillRect(x, 0, 1, Hh);
    g2.fillStyle = 'rgba(255,255,255,0.05)';
    for (let k = 1; k < bpb; k++) g2.fillRect(x + k * barW / bpb, RULER + DRUMH, 1, Hh);
    if (b < shown) { g2.fillStyle = b < S.bars ? dim : 'rgba(127,147,143,0.4)'; g2.fillText(String(b + 1), x + 4, RULER / 2); }
    // drum lane cell
    if (b < shown) {
      const pi = b < S.bars ? (S.arr[b] ?? 0) : 255;
      const y = RULER + 3, h = DRUMH - 6;
      if (b < S.bars && S.drOn && pi < PATS) {
        g2.fillStyle = ['rgba(52,240,200,0.28)', 'rgba(255,111,174,0.32)', 'rgba(243,199,107,0.32)', 'rgba(127,208,255,0.28)'][pi];
        g2.fillRect(x + 2, y, barW - 4, h);
        g2.fillStyle = '#e6f4f1'; g2.font = 'bold 13px system-ui, sans-serif'; g2.fillText(PAT_NAMES[pi], x + barW / 2 - 4, y + h / 2); g2.font = '11px system-ui, sans-serif';
      } else if (b < S.bars) { g2.strokeStyle = 'rgba(255,255,255,0.12)'; g2.strokeRect(x + 2.5, y + 0.5, barW - 5, h - 1); }
    }
  }
  g2.fillStyle = line; g2.fillRect(0, RULER, W, 1); g2.fillRect(0, RULER + DRUMH, W, 1);
  // song end marker
  const xe = S.bars * barW - sx; if (xe > 0 && xe < W) { g2.fillStyle = 'rgba(255,255,255,0.35)'; g2.fillRect(xe, 0, 2, Hh); }
  // waveforms
  const bl = barLen();
  for (let t = 0; t < TRACKS; t++) {
    const s = peaks[t]; if (!s) continue;
    const y = RULER + DRUMH + t * laneH, mid = y + laneH / 2, amp = laneH / 2 - 3;
    const blocksPerPx = bl / barW / PEAK_BLOCK;
    g2.fillStyle = COLORS[t]; g2.globalAlpha = (S.mute >> t) & 1 ? 0.3 : 0.85;
    const px0 = Math.max(0, Math.floor(sx)), px1 = Math.min(Math.ceil(sx + W), Math.ceil(s.length / blocksPerPx));
    for (let px = px0; px < px1; px++) {
      const a = Math.floor(px * blocksPerPx), e = Math.max(a + 1, Math.floor((px + 1) * blocksPerPx));
      let m = 0; for (let i = a; i < e && i < s.length; i++) { const v = ALPH.indexOf(s[i]); if (v > m) m = v; }
      if (!m) continue;
      const hh = Math.max(1, m / 63 * amp);
      g2.fillRect(px - sx, mid - hh, 1, hh * 2);
    }
    g2.globalAlpha = 1;
  }
  // playhead
  const x = posToX(Math.max(0, state.pos)) - sx;
  g2.fillStyle = state.st === 2 ? '#ff4d6d' : '#fff'; g2.fillRect(x - 1, 0, 2, Hh);
  g2.beginPath(); g2.moveTo(x - 6, 0); g2.lineTo(x + 6, 0); g2.lineTo(x, 8); g2.fill();
}
scroller.addEventListener('scroll', () => draw(), { passive: true });
let tapStart = null;
scroller.addEventListener('pointerdown', (e) => { tapStart = { x: e.clientX, y: e.clientY, sl: scroller.scrollLeft }; });
scroller.addEventListener('pointerup', (e) => {
  if (!tapStart || Math.abs(e.clientX - tapStart.x) > 8 || Math.abs(e.clientY - tapStart.y) > 8 || scroller.scrollLeft !== tapStart.sl) { tapStart = null; return; }
  tapStart = null;
  const r = cv.getBoundingClientRect(), x = e.clientX - r.left + scroller.scrollLeft, y = e.clientY - r.top;
  const bar = Math.floor(x / barW);
  if (y < RULER) {   // seek, snapped to the beat
    if (state.st === 2) return;
    const beats = Math.round(x / barW * (params.beatsPerBar | 0 || 4));
    const p = Math.round(beats * beatLen());
    state.pos = p; BE.cmd('seek', p); draw(); updateTime();
  } else if (y < RULER + DRUMH) {
    if (bar >= S.bars) { if (bar < MAX_BARS) { setLength(bar + 1); } return; }
    const cur = S.arr[bar] ?? 0; S.arr[bar] = cur >= PATS - 1 ? 255 : cur === 255 ? 0 : cur + 1;
    pushDrums(); draw(); scheduleSave();
  } else {
    const t = Math.floor((y - RULER - DRUMH) / laneH);
    if (t >= 0 && t < TRACKS) armTrack(t);
  }
});

// ------------------------------------------------------------------ transport
function ensureAudio() { if (!ctx) { toast('Power up first (top-right button)'); return false; } return true; }
function play() {
  if (!ensureAudio()) return;
  if (state.st !== 0) { stop(); return; }
  if (auditioning) stopAudition();
  BE.cmd('play'); state.st = 1; renderTransport();
}
function stop() { if (!ctx) return; if (auditioning) stopAudition(); BE.cmd('stop'); }
function rec() {
  if (!ensureAudio()) return;
  if (S.arm >= allowedTracks()) { needPro('Recording on all 8 tracks is part of Pro'); return; }
  if (auditioning) stopAudition();
  if (state.st === 0) uiRecStart = state.pos;
  if (kbOpen && /^Track \d$/.test(S.tracks[S.arm].name)) { S.tracks[S.arm].name = KB_SOUNDS[params.kbSound | 0] || 'Keys'; renderHeads(); }
  BE.cmd('rec', S.arm);
  markActive();
}
function updateTime() {
  const p = state.pos, bl = beatLen(), bpb = params.beatsPerBar | 0 || 4;
  if (state.st === 2 && p < uiRecStart) {
    const left = Math.ceil((uiRecStart - p) / bl);
    q('stTime').textContent = 'Count-in'; q('stCount').hidden = false; q('stCount').textContent = String(left);
  } else {
    q('stCount').hidden = true;
    const beats = Math.max(0, p) / bl;
    q('stTime').textContent = `${Math.floor(beats / bpb) + 1}.${Math.floor(beats % bpb) + 1}`;
  }
  const secs = Math.max(0, p) / fs_();
  q('stClock').textContent = `${Math.floor(secs / 60)}:${String(Math.floor(secs % 60)).padStart(2, '0')}`;
}
function renderTransport() {
  root.classList.toggle('playing', state.st !== 0); root.classList.toggle('recording', state.st === 2);
  q('stUndo').disabled = !state.undo || state.st !== 0;
}
function setLength(n) {
  S.bars = Math.max(1, Math.min(MAX_BARS, n)); setParam('songBars', S.bars);
  while (S.arr.length < S.bars) S.arr.push(S.arr.length % 4 === 3 ? 1 : S.arr.length % 4 === 0 ? 2 : 0);
  pushDrums(); q('stLen').textContent = S.bars + ' bars'; layout(); scheduleSave();
}
function tracksHaveAudio() { return state.lens.some((l) => l > 0); }
function changeTempo(bpm, bpb) {
  if (state.st === 2) { toast('Stop recording first'); return; }
  if (tracksHaveAudio() && !changeTempo.ok) {
    if (!confirm('Recorded tracks keep their speed, so changing the tempo moves the drums and click away from them. Change it anyway?')) { renderHeads(); return; }
    changeTempo.ok = true;
  }
  if (bpm != null) { if (typeof setBpm === 'function') setBpm(bpm); else setParam('bpm', bpm); }
  if (bpb != null) { setParam('beatsPerBar', bpb); const sel = document.getElementById('beatsPerBar'); if (sel) sel.value = String(bpb); }
  renderHeads(); layout(); scheduleSave();
}

// ------------------------------------------------------------------ peaks
let peakBusy = false;
async function refreshPeaks(t, full) {
  if (!ctx) return;
  const known = full ? 0 : Math.max(0, peaks[t].length - 2);
  const s = await BE.peaks(t, known);
  peaks[t] = (full ? '' : peaks[t].slice(0, known)) + (s || '');
}
async function refreshAll() { for (let t = 0; t < TRACKS; t++) await refreshPeaks(t, true); layout(); }
setInterval(async () => {
  if (!open || peakBusy || state.st !== 2 || state.recT < 0) return;
  peakBusy = true; try { await refreshPeaks(state.recT, false); draw(); } finally { peakBusy = false; }
}, 300);

// ------------------------------------------------------------------ engine meters
function onMeter(st, m) {
  if (!st) return;
  if (m && m.latencyMs && Math.abs(Math.round(m.latencyMs) - autoLat) > 2) { autoLat = Math.round(m.latencyMs); if (S.latAuto) setParam('stLat', autoLat); }
  const prev = state.st;
  state.st = st.state; state.pos = st.pos; state.lens = st.lens; state.undo = !!st.undo; state.recT = st.recT; state.dirty = st.dirty; state.max = st.max;
  if (!open) {
    state.prevSt = state.st;
    if (jam && state.st === 0 && performance.now() - jamT > 1500) jamStop();   // the audio was restarted
    return;
  }
  if (prev === 2 && state.st !== 2) {   // a take just finished
    const t = S.arm; refreshPeaks(t, true).then(() => { layout(); });
    takeDone(t);
  }
  if (state.st === 2 || state.st === 1) {
    const bl = barLen(), needBars = Math.ceil(Math.max(0, state.pos) / bl);
    if (state.st === 2 && needBars > S.bars) setLength(needBars);
    const x = posToX(Math.max(0, state.pos));
    if (x > scroller.scrollLeft + viewW - 40 || x < scroller.scrollLeft) scroller.scrollLeft = Math.max(0, x - 60);
  }
  renderTransport(); updateTime(); draw();
}
function onMsg(m) { if (m.id && pending.has(m.id)) { const r = pending.get(m.id); pending.delete(m.id); r(m); } }

// ------------------------------------------------------------------ drum editor
function openDrumEd() {
  const sty = q('deStyles'); sty.innerHTML = '';
  for (const name of Object.keys(BEATS)) {
    const b = el('button', 'chip' + (S.style === name ? ' sel' : ''), name);
    b.addEventListener('click', () => chooseStyle(name)); sty.appendChild(b);
  }
  const tabs = q('deTabs'); tabs.innerHTML = '';
  PAT_NAMES.forEach((n, i) => { const b = el('button', 'chip' + (editPat === i ? ' sel' : ''), `<b>${n}</b> <span class="small dim">${PAT_DESC[i]}</span>`); b.addEventListener('click', () => { editPat = i; openDrumEd(); if (auditioning) setParam('drAud', editPat + 1); }); tabs.appendChild(b); });
  q('deSwing').value = S.swing; q('deSwingMode').value = String(S.swingMode); q('deVol').value = S.drVol;
  renderGrid();
  q('drumEd').hidden = false;
}
function renderGrid() {
  const g = q('deGrid'); g.innerHTML = '';
  const bpb = params.beatsPerBar | 0 || 4, cols = Math.min(STEPS, bpb * 4);
  g.style.setProperty('--cols', cols);
  for (let inst = 0; inst < INST; inst++) {
    g.appendChild(el('div', 'delabel', INST_NAMES[inst]));
    for (let s = 0; s < cols; s++) {
      const i = (editPat * INST + inst) * STEPS + s, v = S.pat[i];
      const c = el('button', 'decell' + (v === 1 ? ' on' : v === 2 ? ' acc' : '') + (s % 4 === 0 ? ' beat' : ''));
      c.setAttribute('aria-label', `${INST_NAMES[inst]} step ${s + 1}`);
      c.addEventListener('click', () => {
        if (!proOk()) { needPro('Editing drum patterns is part of Pro — the ready-made beats are free'); return; }
        S.pat[i] = (S.pat[i] + 1) % 3; c.className = 'decell' + (S.pat[i] === 1 ? ' on' : S.pat[i] === 2 ? ' acc' : '') + (s % 4 === 0 ? ' beat' : '');
        pushDrums(); scheduleSave();
      });
      g.appendChild(c);
    }
  }
}
function chooseStyle(name) {
  const b = BEATS[name]; S.style = name; S.pat = buildPatterns(name); S.swing = b.swing; S.swingMode = b.mode;
  setParam('swing', S.swing); setParam('swingMode', S.swingMode);
  if (!tracksHaveAudio() && state.st === 0) { if (typeof setBpm === 'function') setBpm(b.bpm); else setParam('bpm', b.bpm); }
  pushDrums(); renderHeads(); openDrumEd(); layout(); scheduleSave();
}
function startAudition() {
  if (!ensureAudio()) return;
  if (state.st === 2) { toast('Stop recording first'); return; }
  if (state.st !== 0) BE.cmd('stop');
  auditioning = true; setParam('drAud', editPat + 1); BE.cmd('seek', 0); BE.cmd('play'); q('deTry').classList.add('on'); q('deTry').textContent = '■ Stop';
}
function stopAudition() {
  auditioning = false; setParam('drAud', 0); BE.cmd('stop'); BE.cmd('seek', uiRecStart = 0);
  q('deTry').classList.remove('on'); q('deTry').textContent = '▶ Try';
}
q('deTry').addEventListener('click', () => (auditioning ? stopAudition() : startAudition()));
q('deDone').addEventListener('click', () => { if (auditioning) stopAudition(); q('drumEd').hidden = true; });
q('deSwing').addEventListener('input', (e) => { S.swing = +e.target.value; setParam('swing', S.swing); scheduleSave(); });
q('deSwingMode').addEventListener('change', (e) => { S.swingMode = +e.target.value; setParam('swingMode', S.swingMode); scheduleSave(); });
q('deVol').addEventListener('input', (e) => { S.drVol = +e.target.value; setParam('drVol', S.drVol); scheduleSave(); });

// ------------------------------------------------------------------ songs menu
async function renderSongs() {
  const ul = q('stSongs'); ul.innerHTML = '';
  const list = await BE.list();
  if (!list.length) ul.appendChild(el('li', 'dim small', 'No saved songs yet'));
  for (const s of list) {
    const li = el('li', s.name === S.name ? 'cur' : '');
    li.appendChild(el('span', '', '')).textContent = s.name;
    const o = el('button', '', s.name === S.name ? 'Open now' : 'Open'); o.disabled = s.name === S.name;
    o.addEventListener('click', () => openSong(s.name));
    const d = el('button', 'danger', 'Delete');
    d.addEventListener('click', async () => {
      if (!confirm(`Delete "${s.name}"? This can't be undone.`)) return;
      await BE.del(s.name);
      if (s.name === S.name) await newSong(true);
      renderSongs();
    });
    li.append(o, d); ul.appendChild(li);
  }
}
async function nextName() { const names = new Set((await BE.list()).map((s) => s.name)); let i = 1; while (names.has('Song ' + i)) i++; return 'Song ' + i; }
async function newSong(skipSave = false) {
  if (state.st !== 0) stop();
  if (!skipSave) await saveSong(true);
  for (let t = 0; t < TRACKS; t++) { BE.cmd('clear', t); peaks[t] = ''; state.lens[t] = 0; }
  BE.cmd('seek', 0); state.pos = 0;
  const style = S.style;
  applyMeta({ name: await nextName(), bars: 16, style, pat: Array.from(buildPatterns(style)), arr: autoArrange(16), swing: BEATS[style].swing, swingMode: BEATS[style].mode, mute: 0, solo: 0, arm: 0 });
  changeTempo.ok = false;
  await saveSong(true); renderHeads(); layout(); renderSongs();
}
async function openSong(name) {
  if (state.st !== 0) stop();
  await saveSong(true);
  const m = await BE.load(name);
  if (!m) { toast('Could not open that song'); return; }
  applyMeta({ ...m, name });
  store.set('gfx.song', name); changeTempo.ok = false;
  state.pos = 0; renderHeads(); await refreshAll(); renderSongs();
  q('stMenu').hidden = true; toast(`Opened ${name}`);
}
q('stSong').addEventListener('click', () => { if (kbOpen) closeKeys(); q('stMenu').hidden = false; q('stLen').textContent = S.bars + ' bars'; renderLat(); renderSongs(); });
q('stMore').addEventListener('click', () => q('stSong').click());
q('stMenuClose').addEventListener('click', () => { q('stMenu').hidden = true; });
q('stNew').addEventListener('click', () => newSong());
q('stRename').addEventListener('click', async () => {
  const n = prompt('Song name', S.name); if (!n || !n.trim() || n.trim() === S.name) return;
  const name = n.trim().replace(/[^A-Za-z0-9 _.-]/g, '').slice(0, 40).trim(); if (!name) return;
  await saveSong(true);
  if (await BE.rename(S.name, name)) { S.name = name; store.set('gfx.song', name); await saveSong(); renderHeads(); renderSongs(); }
  else toast('That name is already used');
});
q('stExport').addEventListener('click', async () => {
  if (!ensureAudio()) return;
  if (!tracksHaveAudio() && !S.drOn) { toast('Nothing to save yet'); return; }
  toast('Mixing the song…', 1500); await BE.exportWav(S.name);
});
q('stTracks').addEventListener('click', async () => {
  if (!ensureAudio()) return;
  if (state.st === 2) { toast('Stop recording first'); return; }
  const clean = (s) => s.replace(/[^A-Za-z0-9 _-]/g, '').trim().replace(/ /g, '-'), parts = [];
  S.tracks.forEach((t, i) => { if (state.lens[i] > 0) parts.push({ only: i, name: `${i + 1}-${clean(t.name) || 'Track'}` }); });
  if (S.drOn && S.drVol > 0) parts.push({ only: TRACKS, name: 'Drums' });
  if (!parts.length) { toast('Nothing to save yet'); return; }
  const b = q('stTracks'); b.disabled = true;
  try { await BE.saveTracks(`${clean(S.name) || 'song'}-${Math.round(params.bpm)}bpm-tracks-${stamp().slice(0, 16)}`, parts); } finally { b.disabled = false; }
});
q('stLenDn').addEventListener('click', () => setLength(S.bars - 1));
q('stLenUp').addEventListener('click', () => setLength(S.bars + 1));
function renderLat() {
  q('stLatAuto').checked = S.latAuto; q('stLatMs').value = S.latMs; q('stLatVal').textContent = S.latMs + ' ms';
  q('stLatInfo').textContent = autoLat ? `(${autoLat} ms)` : ''; q('stLatRow').style.opacity = S.latAuto ? 0.45 : 1; q('stLatMs').disabled = S.latAuto;
}
q('stLatAuto').addEventListener('change', (e) => { S.latAuto = e.target.checked; if (!S.latAuto && !S.latMs) S.latMs = autoLat; setParam('stLat', S.latAuto ? autoLat : S.latMs); renderLat(); scheduleSave(); });
q('stLatMs').addEventListener('input', (e) => { S.latMs = +e.target.value; setParam('stLat', S.latMs); renderLat(); scheduleSave(); });

// ------------------------------------------------------------------ top bar
q('stPlay').addEventListener('click', play);
q('stRec').addEventListener('click', rec);
q('stRew').addEventListener('click', () => { if (state.st === 2) return; if (state.st !== 0) BE.cmd('stop'); BE.cmd('seek', 0); state.pos = 0; scroller.scrollLeft = 0; draw(); updateTime(); });
q('stUndo').addEventListener('click', async () => {
  if (!state.undo || state.st !== 0) return;
  BE.cmd('undo'); const t = S.arm;
  setTimeout(async () => { for (let k = 0; k < TRACKS; k++) await refreshPeaks(k, true); layout(); scheduleSave(); }, 120);
  if (keysBefore) { S.tracks[keysBefore.t].keys = keysBefore.keys; S.tracks[keysBefore.t].q = keysBefore.q; S.tracks[keysBefore.t].loose = keysBefore.loose; keysBefore = null; renderQ(); }
  toast('Undone', 1500); void t;
});
q('stLoopBtn').addEventListener('click', () => { S.loop = !S.loop; setParam('stLoop', S.loop ? 1 : 0); renderHeads(); scheduleSave(); });
q('stClickBtn').addEventListener('click', () => { const c = document.getElementById('metroOn'); if (c) { c.checked = !c.checked; c.dispatchEvent(new Event('change')); } else setParam('metroOn', !params.metroOn); renderHeads(); });
q('stBpmDn').addEventListener('click', () => changeTempo(Math.max(40, Math.round(params.bpm) - 1)));
q('stBpmUp').addEventListener('click', () => changeTempo(Math.min(240, Math.round(params.bpm) + 1)));
q('stSig').addEventListener('change', (e) => changeTempo(null, +e.target.value));
q('stBack').addEventListener('click', close);
window.addEventListener('resize', () => setTimeout(layout, 60));

// ------------------------------------------------------------------ open / close
let loadedOnce = false;
async function openStudio() {
  jamStop();
  open = true; root.hidden = false;
  buildHeads(); renderHeads(); layout();
  if (!ctx) { toast('Power up first (top-right button) to record and play', 3500); return; }
  sr = ctx.sampleRate; kbPrepare(DRUMS); if (NATIVE) kbPrepare(params.kbSound | 0);   // ready before the keyboard opens
  if (!NATIVE) autoLat = Math.round(((ctx.baseLatency || 0.01) + (ctx.outputLatency || 0.02)) * 1000 + 12);
  if (!loadedOnce) {
    loadedOnce = true;
    const last = store.get('gfx.song', null), list = await BE.list();
    if (last && list.some((s) => s.name === last)) { const m = await BE.load(last); if (m) applyMeta({ ...m, name: last }); else pushAll(); }
    else { S.name = await nextName(); pushAll(); await saveSong(true); }
  } else pushAll();
  renderHeads(); await refreshAll();
}
function close() {
  if (auditioning) stopAudition();
  if (kbOpen) closeKeys();
  if (state.st !== 0) BE.cmd('stop');
  q('drumEd').hidden = true; q('stMenu').hidden = true;
  open = false; root.hidden = true;
  saveSong();
}
document.addEventListener('visibilitychange', () => { if (document.hidden && open) saveSong(); });

// ------------------------------------------------------------------ keyboards
const KB_SOUNDS = ['Piano', 'Organ', 'E-piano', 'Synth', 'Bass', 'Strings'], KB_FREE = 1;
const KB_KEYS = ['piano', 'organ', 'epiano', 'synth', 'bass', 'strings', 'drums'], DRUMS = 6;   // 6 = the recorded drum kit
// recorded instrument notes (sources: see the credits in the menu); the synth plays until a sound has loaded
const kbState = [0, 0, 0, 0, 0, 0, 0];   // 0 not loaded, 1 loading, 2 ready
let kbCtx = null;
window.onKbLoaded = (i, ok) => { kbState[i] = ok ? 2 : 0; if (kbOpen) renderKbSounds(); };
// decode at the files' own rate (older Safari only has the callback form)
function decodeAt(bytes, sr) {
  const Off = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const oc = new Off(1, 1, sr);
  return new Promise((res, rej) => { const p = oc.decodeAudioData(bytes, res, rej); if (p && p.then) p.then(res, rej); });
}
// decoders can add or drop a few samples at the start: find where the first note's fingerprint really is
function alignShift(data, fp, at) {
  if (!fp || !fp.length) return 0;
  let rn = 0; for (const v of fp) rn += v * v; rn = Math.sqrt(rn) + 1e-9;
  let best = -2, bs = 0;
  for (let sh = -2048; sh <= 2048; sh++) {
    const a = at + sh; if (a < 0 || a + fp.length > data.length) continue;
    let dot = 0, sn = 0;
    for (let k = 0; k < fp.length; k++) { const x = data[a + k]; dot += x * fp[k]; sn += x * x; }
    const c = dot / (Math.sqrt(sn) * rn + 1e-12);
    if (c > best) { best = c; bs = sh; }
  }
  return bs;
}
async function kbPrepare(i) {
  if (!ctx || i < 0 || i > DRUMS) return;
  if (NATIVE) {
    if (!NativeAudio.kbPrepare) return;
    if (NativeAudio.kbLoaded(i)) { kbState[i] = 2; return; }
    if (kbState[i] === 1) return;
    kbState[i] = 1; NativeAudio.kbPrepare(i); return;
  }
  if (kbCtx !== ctx) { kbCtx = ctx; kbState.fill(0); }   // a new audio engine starts empty
  if (kbState[i]) return;
  kbState[i] = 1; if (kbOpen) renderKbSounds();
  try {
    const idx = await fetch(`samples/${KB_KEYS[i]}.json`).then((r) => r.json());
    // Ogg where the browser plays it, AAC (.m4a) otherwise (Safari on older iPhones)
    const probe = document.createElement('audio');
    const order = probe.canPlayType && probe.canPlayType('audio/ogg; codecs="vorbis"') ? ['ogg', 'm4a'] : ['m4a', 'ogg'];
    let buf = null;
    for (const ext of order) {
      try { const bytes = await fetch(`samples/${KB_KEYS[i]}.${ext}`).then((r) => { if (!r.ok) throw new Error(r.status); return r.arrayBuffer(); }); buf = await decodeAt(bytes, idx.sr); break; } catch (e) { /* try the other format */ }
    }
    if (!buf) throw new Error('no format decoded');
    const f = buf.getChannelData(0), sf = alignShift(f, idx.fp, idx.fpAt), data = new Int16Array(f.length);   // 16-bit: half the memory
    for (let k = 0; k < f.length; k++) data[k] = Math.max(-32768, Math.min(32767, Math.round(f[k] * 32768)));
    const notes = idx.notes.map((n) => ({ ...n, s: n.s + sf }));
    send({ type: i === DRUMS ? 'drumLoad' : 'kbLoad', i, data, sr: buf.sampleRate, notes }, [data.buffer]);
    kbState[i] = 2;
  } catch (e) { kbState[i] = 0; }
  if (kbOpen) renderKbSounds();
}
// ------------------------------------------------------------------ quantize: keys are kept as notes next to their sound
// S.tracks[t].keys = [{ a, b, step, vol, n: [[start, length, note, velocity, sound], ...] }], all times in seconds as they were played.
// S.tracks[t].q = 0 / 4 / 8 / 16 and .loose say how they sound now; the notes themselves never change, so Off brings the playing back.
const r5 = (x) => Math.round(x * 1e5) / 1e5;
// cut [A, B) out of a track's keys: something else was recorded there
function cutKeys(keys, A, B) {
  const out = [];
  for (const r of keys || []) {
    if (r.b <= A || r.a >= B) { out.push(r); continue; }
    if (r.a < A - 0.02) out.push({ ...r, b: A, n: r.n.filter((e) => e[0] < A) });
    if (r.b > B + 0.02) out.push({ ...r, a: B, n: r.n.filter((e) => e[0] + e[1] > B) });
  }
  return out.filter((r) => r.n.length);
}
async function takeDone(t) {
  const tr = S.tracks[t]; keysBefore = { t, keys: tr.keys || null, q: tr.q || 0, loose: !!tr.loose };
  const k = await BE.notes();
  if (k && k.t === t) {
    const f = fs_(), a = k.a / f, b = k.b / f, step = beatLen() / 4 / f, notes = [], on = new Map();
    const end = (n, at) => { const e = on.get(n); if (e) { e[1] = r5(Math.max(0.005, at - e[0])); on.delete(n); } };
    for (const [w, n, v, s] of k.ev) {
      const at = w / f;
      if (n < 0) { for (const m of [...on.keys()]) end(m, at); continue; }
      end(n, at); if (v > 0) { const e = [r5(at), 0, n, v, s]; on.set(n, e); notes.push(e); }
    }
    for (const n of [...on.keys()]) end(n, b);
    const mine = notes.filter((e) => e[0] + e[1] > a && e[0] > a - 2 * step);   // a key pressed just before bar one still counts
    tr.keys = cutKeys(tr.keys, a, b);
    if (mine.length) {
      tr.keys.push({ a: r5(a), b: r5(b), step, vol: params.kbVol, n: mine });
      if (tr.q) { const undo = keysBefore; await applyQ(t, true); keysBefore = undo; toast(`Quantized to 1/${tr.q}`, 1500); }
    }
    renderQ();
  }
  scheduleSave();
}
function quantized(r, q, loose) {
  const span = 16 / q, amt = loose ? 0.6 : 1, L = r.step;
  let n = r.n.map(([on, len, m, v, s]) => {
    if (q && on > r.a - span / 2 * L) {
      const k0 = Math.round(on / L / span) * span; let best = k0;   // the grid swings along with the drums
      for (const k of [k0 - span, k0 + span]) if (k >= 0 && Math.abs(swung(k) * L - on) < Math.abs(swung(best) * L - on)) best = k;
      let to = on + (swung(best) * L - on) * amt; if (to < r.a) to = r.a; if (to > r.b - 0.03) to = on;
      on = to;
    }
    return [on, len, m, v, s];
  }).sort((x, y) => x[0] - y[0]);
  if (q) n = n.filter((e, i) => !n.some((o, j) => j !== i && o[2] === e[2] && Math.abs(o[0] - e[0]) < 0.004 && (o[3] > e[3] || (o[3] === e[3] && j < i))));   // the same key twice on one spot
  const ev = [], f = fs_();
  n.forEach((e, i) => {
    let off = e[0] + e[1]; const nx = n.find((o, j) => j > i && o[2] === e[2]); if (nx && off > nx[0]) off = nx[0];
    ev.push([Math.round(e[0] * f), e[2], e[3], e[4]], [Math.round(off * f), e[2], 0, e[4]]);
  });
  return ev.sort((x, y) => x[0] - y[0] || (x[2] > 0) - (y[2] > 0));
}
// where 16th number k falls with the song's swing (as in the engine)
function swung(k) {
  if (S.swing <= 0) return k;
  const r = 0.5 + S.swing / 6, span = S.swingMode ? 4 : 2, base = Math.floor(k / span) * span, u = (k - base) / span;
  return base + (u < 0.5 ? u * 2 * r : r + (u - 0.5) * 2 * (1 - r)) * span;
}
async function applyQ(t, quiet) {
  const tr = S.tracks[t], f = fs_(); if (!tr.keys || !tr.keys.length) return false;
  for (const s of new Set(tr.keys.flatMap((r) => r.n.map((e) => e[4])))) for (let i = 0; i < 40 && kbState[s] !== 2; i++) { kbPrepare(s); if (kbState[s] === 2) break; await new Promise((r) => setTimeout(r, 150)); }
  const ok = await BE.playKeys(t, tr.keys.map((r) => ({ a: Math.round(r.a * f), b: Math.round(r.b * f), vol: r.vol, ev: quantized(r, tr.q || 0, tr.loose) })), quiet);
  if (!ok) { if (!quiet) toast('Could not quantize that track'); return false; }
  await refreshPeaks(t, true); layout(); scheduleSave(); return true;
}
function renderQ() {
  const e = document.getElementById('kbQ'); if (!e) return;
  const t = S.tracks[S.arm] || {}; e.value = String(t.q || 0);
  const b = document.getElementById('kbFeel'); b.textContent = t.loose ? 'Natural' : 'Tight'; b.disabled = !t.q;
}
let qBusy = false;
async function setQ(q_, loose) {
  const t = S.arm, tr = S.tracks[t];
  if (qBusy) { renderQ(); return; }
  if (state.st === 2) { toast('Stop recording first'); renderQ(); return; }
  const before = { t, keys: tr.keys || null, q: tr.q || 0, loose: !!tr.loose };
  tr.q = q_; tr.loose = loose; renderQ();
  if (!tr.keys || !tr.keys.length) { toast(q_ ? (state.lens[t] > 0 ? `${tr.name} has no keys to move. New keys you record on it will snap to 1/${q_}` : `Keys you record on ${tr.name} will snap to 1/${q_}`) : 'Quantize is off for this track', 3500); scheduleSave(); return; }
  qBusy = true;
  try {
    if (await applyQ(t)) { keysBefore = before; toast(q_ ? `${tr.name} snapped to 1/${q_}${loose ? ', keeping some of your feel' : ''}` : `${tr.name} is back to how you played it`, 2500); }
    else { tr.q = before.q; tr.loose = before.loose; renderQ(); }
  } finally { qBusy = false; }
}
q('kbQ').addEventListener('change', (e) => setQ(+e.target.value, !!S.tracks[S.arm].loose));
q('kbFeel').addEventListener('click', () => setQ(S.tracks[S.arm].q || 0, !S.tracks[S.arm].loose));

let kbOpen = false, kbOct = store.get('gfx.kbOct', 4);
const held = new Map();   // pointerId -> note
function kbSend(note, vel) {
  if (!ctx) return;
  if (NATIVE && NativeAudio.kbNote) NativeAudio.kbNote(note, vel); else send({ type: 'kb', note, vel });
}
function kbAllOff() { held.clear(); document.querySelectorAll('.kbk.down').forEach((k) => k.classList.remove('down')); if (!ctx) return; if (NATIVE && NativeAudio.kbAllOff) NativeAudio.kbAllOff(); else send({ type: 'kb', all: true }); }
function noteName(n) { return ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'][n % 12] + (Math.floor(n / 12) - 1); }
function buildKeys() {
  const box = q('kbKeys'); box.innerHTML = '';
  const whites = [0, 2, 4, 5, 7, 9, 11], base = kbOct * 12 + 12;   // kbOct 4 -> C4 (60)? kbOct 3 -> C3
  const nW = 15;   // two octaves + top C
  for (let i = 0; i < nW; i++) {
    const n = base - 12 + Math.floor(i / 7) * 12 + whites[i % 7];
    const k = el('div', 'kbk white'); k.dataset.n = n; k.style.left = (i / nW * 100) + '%'; k.style.width = (100 / nW) + '%';
    if (n % 12 === 0) k.appendChild(el('span', '', noteName(n)));
    box.appendChild(k);
    if ([0, 1, 3, 4, 5].includes(i % 7) && i < nW - 1) {
      const b = el('div', 'kbk black'); b.dataset.n = n + 1; b.style.left = ((i + 0.68) / nW * 100) + '%'; b.style.width = (0.64 / nW * 100) + '%';
      box.appendChild(b);
    }
  }
  q('kbOct').textContent = noteName(base - 12) + '–' + noteName(base + 12);
}
function keyAt(x, y) { const e = document.elementFromPoint(x, y); return e && e.classList && e.classList.contains('kbk') ? e : e && e.parentElement && e.parentElement.classList.contains('kbk') ? e.parentElement : null; }
function velFrom(k, y) { const r = k.getBoundingClientRect(); return Math.max(30, Math.min(127, Math.round(50 + 77 * (y - r.top) / r.height))); }
function press(pid, k, y) {
  const n = +k.dataset.n; held.set(pid, n); k.classList.add('down'); kbSend(n, velFrom(k, y)); markActive();
}
function release(pid) {
  const n = held.get(pid); if (n == null) return; held.delete(pid);
  if (![...held.values()].includes(n)) { kbSend(n, 0); const k = q('kbKeys').querySelector(`.kbk[data-n="${n}"]`); if (k) k.classList.remove('down'); }
}
const kbBox = q('kbKeys');
kbBox.addEventListener('pointerdown', (e) => { e.preventDefault(); const k = keyAt(e.clientX, e.clientY); if (!k) return; kbBox.setPointerCapture(e.pointerId); press(e.pointerId, k, e.clientY); });
kbBox.addEventListener('pointermove', (e) => {
  if (!held.has(e.pointerId)) return;
  const k = keyAt(e.clientX, e.clientY); if (!k || +k.dataset.n === held.get(e.pointerId)) return;
  release(e.pointerId); press(e.pointerId, k, e.clientY);   // slide across the keys
});
for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) kbBox.addEventListener(ev, (e) => release(e.pointerId));
kbBox.addEventListener('contextmenu', (e) => e.preventDefault());
function renderKbSounds() {
  const box = q('kbSounds'); box.innerHTML = '';
  KB_SOUNDS.forEach((name, i) => {
    const locked = i >= KB_FREE && !proOk();
    const b = el('button', 'chip' + ((params.kbSound | 0) === i ? ' sel' : '') + (kbState[i] === 1 ? ' loading' : ''), (locked ? '🔒 ' : '') + name + (kbState[i] === 1 ? ' …' : ''));
    b.addEventListener('click', () => {
      if (locked) { needPro('All the keyboard sounds are part of Pro — the piano is free'); return; }
      kbAllOff(); setParam('kbSound', i); kbPrepare(i); renderKbSounds();
    });
    box.appendChild(b);
  });
}
function openKeys() {
  if (!open) return;
  kbOpen = true; q('stKeys').hidden = false; q('stKeysBtn').classList.add('on');
  if ((params.kbSound | 0) >= KB_FREE && !proOk()) setParam('kbSound', 0);
  setParam('recSrc', 1); q('kbVol').value = params.kbVol;
  if (NATIVE && NativeAudio.kbLoaded) kbState.forEach((s, i) => { if (s === 2 && !NativeAudio.kbLoaded(i)) kbState[i] = 0; });
  kbPrepare(params.kbSound | 0);
  renderKbSounds(); buildKeys(); renderQ();
  root.classList.add('keys');
}
function closeKeys() {
  kbOpen = false; kbAllOff(); q('stKeys').hidden = true; q('stKeysBtn').classList.remove('on');
  setParam('recSrc', 0); root.classList.remove('keys');
}
q('stKeysBtn').addEventListener('click', () => (kbOpen ? closeKeys() : openKeys()));
q('kbClose').addEventListener('click', closeKeys);
q('kbOctDn').addEventListener('click', () => { kbAllOff(); kbOct = Math.max(1, kbOct - 1); store.set('gfx.kbOct', kbOct); buildKeys(); });
q('kbOctUp').addEventListener('click', () => { kbAllOff(); kbOct = Math.min(7, kbOct + 1); store.set('gfx.kbOct', kbOct); buildKeys(); });
q('kbVol').addEventListener('input', (e) => setParam('kbVol', +e.target.value));
// computer keyboard (web): A W S E D F T G Y H U J K = one octave from C
const QWERTY = 'awsedftgyhujkolp;';
const qDown = new Set();
document.addEventListener('keydown', (e) => {
  if (!kbOpen || e.repeat || e.ctrlKey || e.metaKey || /INPUT|SELECT|TEXTAREA/.test(document.activeElement && document.activeElement.tagName)) return;
  const i = QWERTY.indexOf(e.key.toLowerCase()); if (i < 0) return;
  const n = kbOct * 12 + i; qDown.add(e.key.toLowerCase()); kbSend(n, 100);
  const k = q('kbKeys').querySelector(`.kbk[data-n="${n}"]`); if (k) k.classList.add('down');
});
document.addEventListener('keyup', (e) => {
  const key = e.key.toLowerCase(); if (!qDown.has(key)) return; qDown.delete(key);
  const n = kbOct * 12 + QWERTY.indexOf(key); kbSend(n, 0);
  const k = q('kbKeys').querySelector(`.kbk[data-n="${n}"]`); if (k) k.classList.remove('down');
});
// MIDI keyboards: notes that aren't programmed as footswitches play the synth
function midiNote(n, vel) {
  if ((params.kbSound | 0) >= KB_FREE && !proOk()) setParam('kbSound', 0);
  if (open && !kbOpen && vel > 0) openKeys();
  if (vel > 0 && kbState[params.kbSound | 0] !== 2) kbPrepare(params.kbSound | 0);
  kbSend(n, vel); markActive();
  const k = kbOpen && q('kbKeys').querySelector(`.kbk[data-n="${n}"]`); if (k) k.classList.toggle('down', vel > 0);
}

// ------------------------------------------------------------------ jam beat on the pedal screen
// A ready-made beat (three bars + a fill, looping) to play along with; it keeps time with the looper.
let jam = false, jamT = 0;
const jamSel = q('jamStyle'), jamVol = q('jamVol'), jamChk = q('jamOn');
for (const name of Object.keys(BEATS)) { const o = document.createElement('option'); o.value = name; o.textContent = '🥁 ' + name; jamSel.appendChild(o); }
jamSel.value = BEATS[store.get('gfx.jamStyle', 'Rock')] ? store.get('gfx.jamStyle', 'Rock') : 'Rock';
jamVol.value = store.get('gfx.jamVol', 0.7);
const loopEmpty = () => !document.getElementById('looper') || document.getElementById('looper').classList.contains('empty');
function jamSend() {
  const b = BEATS[jamSel.value];
  setParam('swing', b.swing); setParam('swingMode', b.mode); setParam('drVol', +jamVol.value);
  BE.drums(buildPatterns(jamSel.value), [0, 0, 0, 1]);
}
function jamStart() {
  if (jam) return;
  if (!ensureAudio()) { jamChk.checked = false; return; }
  kbPrepare(DRUMS);
  jam = true; jamT = performance.now(); jamChk.checked = true; root.classList.add('jam');
  if (state.st !== 0) BE.cmd('stop');
  jamSend(); setParam('drAud', 5); BE.cmd('seek', 0); BE.cmd('play');
}
function jamStop() {
  jamChk.checked = false; setParam('drAud', 0);
  if (!jam) return;
  jam = false; root.classList.remove('jam');
  if (ctx) { BE.cmd('stop'); BE.cmd('seek', 0); pushAll(); }   // give the drum machine back to the song
  if (!params.metroOn && typeof setBeat === 'function') setBeat(-1);
}
jamChk.addEventListener('change', () => (jamChk.checked ? jamStart() : jamStop()));
jamSel.addEventListener('change', () => {
  store.set('gfx.jamStyle', jamSel.value);
  if (loopEmpty()) setBpm(BEATS[jamSel.value].bpm);   // a recorded loop keeps its tempo
  if (jam) jamSend();
});
jamVol.addEventListener('input', () => { store.set('gfx.jamVol', +jamVol.value); if (jam) setParam('drVol', +jamVol.value); });

window.StudioUI = {
  get jamOn() { return jam; }, jamToggle() { if (open) { play(); return; } if (jam) jamStop(); else jamStart(); },
  open: openStudio, close, onMeter, onMsg, get isOpen() { return open; },
  midiNote, get keysOpen() { return kbOpen; },
  foot(action) { if (!open) openStudio(); if (action === 'rec') rec(); else play(); },
  _S: S, _state: state, _peaks: peaks, BEATS, buildPatterns,
};
})();
