/* Loboto-Tone neural amp: pick, add and remove Neural Amp Modeler captures (Android app only). */
'use strict';
(() => {
if (!(NATIVE && NativeAudio.namLoad)) return;
const DEMO = { name: '', title: 'Built-in capture', gear: 'example amp by the maker of NAM', type: '' };
let cur = store.get('gfx.nam', ''), light = !!store.get('gfx.namLight', false), state = 0, open = false, hot = 0;   // state 0 none, 1 loading, 2 ready
let list = [], slim = false;
const ampM = MODULES.find((m) => m.id === 'amp'), chip = document.getElementById('namChan');
chip.hidden = false;
const active = () => (params.ampModel | 0) === 3;
const title = (n) => (n ? n : DEMO.title);
const refresh = () => { try { list = JSON.parse(NativeAudio.namList()); } catch { list = []; } };

function load(force) {
  if (!ctx || (!force && state)) return;
  // if the app died while reading a file, don't try that file again by itself
  // (twice in a row, because being closed at that moment is usually not the file's fault)
  const tries = store.get('gfx.namTrying', null) === cur ? store.get('gfx.namTries', 1) : 0;
  if (!force && cur && tries >= 2) { cur = ''; store.set('gfx.nam', ''); toast('That capture could not be loaded, so the built-in one is on', 4000); }
  store.set('gfx.namTrying', cur); store.set('gfx.namTries', cur && !force ? tries + 1 : 1); state = 1; NativeAudio.namLoad(cur, light); label(); render();
}
function select(name) {
  if (name !== '' && !isPro()) name = '';
  if (name === cur && state) return;
  cur = name; store.set('gfx.nam', cur); state = 0; hot = 0; if (active()) load(true); else label();
}
function label() {   // the capture's name takes the place of the amp's subtitle
  const s = ampM.$ && ampM.$.sub; if (!s) return;
  s.classList.toggle('nam', active());
  if (active()) s.textContent = `${title(cur)}${state === 1 ? ' …' : ''} ▾`;
  else { const t = THEMES[theme].mods && THEMES[theme].mods.amp; s.textContent = (t && t.sub) || ampM.sub; }
}
function changed(again) { if (active()) load(false); label(); if (again) show(); }
function show() { open = true; refresh(); render(); $('namScreen').hidden = false; }
function hide() { open = false; $('namScreen').hidden = true; }

function render() {
  if (!open) return;
  const box = $('namList'); box.innerHTML = '';
  for (const c of [DEMO, ...list]) {
    const row = el('div', 'namrow' + (c.name === cur ? ' cur' : ''));
    const b = el('button', 'nm'), t = el('b'), d = el('span');
    t.textContent = c.title || c.name;
    const kind = { amp: 'amp only', 'full-rig': 'amp + speaker', amp_cab: 'amp + speaker', 'amp-cab': 'amp + speaker', pedal: 'pedal', pedal_amp: 'pedal + amp', amp_pedal_cab: 'full rig', preamp: 'preamp' }[c.type] || c.type;
    d.textContent = [c.gear, kind, c.by && 'by ' + c.by].filter(Boolean).join(' · ') || 'no details in the file';
    b.append(t, d); b.addEventListener('click', () => { setParam('ampModel', 3); select(c.name); refreshUI(); label(); render(); });
    row.appendChild(b);
    if (c.name) {
      const x = el('button', 'del', '✕'); x.setAttribute('aria-label', 'Delete ' + c.name);
      x.addEventListener('click', () => { if (!confirm(`Delete "${c.name}"?`)) return; NativeAudio.namDelete(c.name); if (cur === c.name) select(''); refresh(); render(); });
      row.appendChild(x);
    }
    box.appendChild(row);
  }
  status();
}
let inP = 0, outP = 0;
const sig = () => (inP < 0.002 && outP < 0.002 ? 'no guitar signal coming in' : outP < 0.002 ? 'guitar in, but nothing out' : 'sound is playing');
function meter(m) { inP = Math.max(m.inPeak || 0, inP * 0.9); outP = Math.max(m.outPeak || 0, outP * 0.9); }
function status() {
  let i = {}; try { i = JSON.parse(NativeAudio.namInfo()); } catch { /* not running */ }
  slim = !!i.slim;
  $('namQ').hidden = state === 2 && !slim;
  $('namQ').querySelectorAll('button').forEach((b) => b.classList.toggle('sel', (b.dataset.q === '1') === light));
  $('namStatus').textContent = !ctx ? 'Power up to hear it' : state === 1 ? 'Loading…' : !active() ? 'Tap a capture to play through it'
    : `Using ${Math.round(i.load || 0)}% of a processor core · ${sig()}` + (i.rate && Math.abs(i.rate - ctx.sampleRate) > 1 ? ` · made for ${i.rate / 1000} kHz, so it will sound slightly different` : '');
  return i;
}
// keep an eye on the processor: go light (or say so) before the sound starts to crackle
setInterval(() => {
  if (!ctx) { state = 0; return; }
  if (!active()) return;
  if (!state) { load(false); return; }
  if (state !== 2) return;
  const i = open ? status() : JSON.parse(NativeAudio.namInfo());
  if (!i.loaded) { state = 0; return; }   // the audio engine was rebuilt
  hot = i.load > 55 ? hot + 1 : 0;
  if (hot === 4) {
    if (i.slim && !light) { setLight(true); toast('This capture is heavy for the phone, so it switched to Light quality', 4000); }
    else toast('This capture is heavy for the phone. If you hear crackles, try an A2 capture', 4500);
  }
}, 1000);
function setLight(v) { light = v; store.set('gfx.namLight', v); hot = 0; if (state) load(true); else render(); }

window.onNam = (o) => {
  if (o.ev === 'imported') {
    refresh();
    if (o.added.length) { toast(o.added.length === 1 ? `Added ${o.added[0]}` : `Added ${o.added.length} captures`); setParam('ampModel', 3); select(o.added[0]); refreshUI(); label(); }
    if (o.failed) toast(o.added.length ? `Added ${o.added.length}; ${o.failed} could not be used` : "That isn't a NAM capture. Pick a .nam file, or a .zip with .nam files in it", 4500);
    render(); return;
  }
  if (o.name !== cur) return;   // an older request finished late
  if (o.error === 'retry') { load(true); return; }
  store.set('gfx.namTrying', null);
  if (o.error) {
    const bad = cur; state = 0; toast(`${title(bad)} could not be loaded`, 4000);
    if (cur) { cur = ''; store.set('gfx.nam', ''); load(true); } else state = 3;
  } else state = 2;
  label(); render();
};
$('namBack').addEventListener('click', hide);
$('namImport').addEventListener('click', () => { if (!needPro('Adding your own amp captures is part of Pro. The built-in one is free')) NativeAudio.namImport(); });
$('namQ').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setLight(b.dataset.q === '1'); });
document.addEventListener('click', (e) => { if (e.target === (ampM.$ && ampM.$.sub) && active()) show(); });
$('namTest').hidden = !NativeAudio.namTest;
$('namTest').addEventListener('click', () => { if (!ensurePower()) return; setParam('ampModel', 3); if (!params.ampOn) setParam('ampOn', true); refreshUI(); changed(false); NativeAudio.namTest(); });
function ensurePower() { if (ctx) return true; toast('Power up first (top-right button)'); return false; }
window.NamUI = { meter, changed, select, label, show, get current() { return cur; } };
label();
})();
