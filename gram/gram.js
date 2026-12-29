// Loboto-Gram: the hologram videos, full screen, one after another.
// The videos are the ones in ../screensaver/list.json (the same list Loboto-Tone's screensaver uses), newest first.
// New ones are looked for while it plays, kept on the device, and the built-in video covers the first minutes and offline starts.
'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const NATIVE = window.GramApp || null;
  const BASE = NATIVE ? 'https://srinc1000-tech.github.io/guitarfx/screensaver/' : '../screensaver/';
  const BUILTIN = 'screensaver.mp4';
  const MAX = 400e6;      // most it keeps on the device; less when the device is short of space
  const store = { get(k, d) { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch { return d; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* full or private */ } } };
  const box = () => caches.open('gfx-savers');   // on the website this is shared with Loboto-Tone, so nothing downloads twice
  const SPEEDS = [[1, 'normal'], [0.75, 'slow'], [0.5, 'slower']];   // the videos have 24 pictures a second, so below half it would stutter
  const S = { flip: store.get('gram.flip', null), one: false, speed: store.get('gram.speed', 0.75) };
  if (!SPEEDS.some((s) => s[0] === S.speed)) S.speed = 0.75;
  let have = store.get('gfx.savers', []); if (!Array.isArray(have)) have = [];
  have = have.filter((n) => typeof n === 'string');
  let name = null, upNext = null, paused = false, busy = false, checked = -1e9, getting = 0, turn = 0;
  const saveHave = () => store.set('gfx.savers', have);
  const list = () => [...have, ''];              // '' is the built-in video

  // ---- two players take turns: the next video loads unseen, then fades in over the last picture of the one before
  const pair = [0, 1].map(() => {
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.preload = 'auto'; v.tabIndex = -1; v.disableRemotePlayback = true;
    v.setAttribute('muted', ''); v.setAttribute('playsinline', '');
    v.addEventListener('ended', () => { if (v === cur) step(1, true); });
    v.addEventListener('timeupdate', () => { if (v.currentTime > 0 && !v.paused) reveal(v); });
    v.addEventListener('playing', () => { if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(() => reveal(v)); });
    v.addEventListener('error', () => { if (v === cur && v.getAttribute('src')) bad(); });
    $('stage').appendChild(v); return v;
  });
  let cur = pair[0];
  function unload(v) {
    v.classList.remove('live'); v.pause(); if (v.getAttribute('src')) { v.removeAttribute('src'); v.load(); }
    if (v.url) { URL.revokeObjectURL(v.url); v.url = ''; }
  }
  function reveal(v) {
    if (v !== cur || v.classList.contains('live')) return;
    const o = pair[v === pair[0] ? 1 : 0];
    v.style.zIndex = 2; o.style.zIndex = 1; v.classList.add('live');
    setTimeout(() => { if (o !== cur) unload(o); }, 900);
  }
  function pace(v) { v.defaultPlaybackRate = S.speed; v.playbackRate = S.speed; }   // both: loading a video goes back to the default
  function start() { if (paused) return; const p = cur.play(); if (p && p.catch) p.catch(() => {}); }
  async function show(n) {
    const t = ++turn; let src = BUILTIN, url = '';
    if (n) {
      let r = null; try { r = await (await box()).match('/savers/' + n); if (r) r = await r.blob(); } catch { r = null; }
      if (t !== turn) return;
      if (!r) { have = have.filter((x) => x !== n); saveHave(); checked = -1e9; return show(have[0] || ''); }   // cleaned up by the phone
      src = url = URL.createObjectURL(r);
    }
    name = n;
    if (cur.getAttribute('src')) cur = pair[cur === pair[0] ? 1 : 0];
    unload(cur); cur.url = url; cur.loop = S.one; cur.src = src; pace(cur); lastAt = -1; still = 0;
    start(); paint();
  }
  function step(d, auto) {
    const l = list(), i = l.indexOf(name);
    if (auto && upNext !== null && l.includes(upNext)) { const n = upNext; upNext = null; return show(n); }
    if (d > 0) upNext = null;
    if (l.length === 1) { cur.currentTime = 0; return start(); }
    show(l[(i + d + l.length) % l.length]);
  }
  function bad() {   // this file won't play: drop it (it downloads again later) and go on
    if (!name) return;
    const n = name; have = have.filter((x) => x !== n); saveHave();
    box().then((b) => b.delete('/savers/' + n)).catch(() => {}); show(have[0] || '');
  }
  // It may run for days: if the picture stands still although it should play, start it again.
  let lastAt = -1, still = 0;
  setInterval(() => {
    if (paused || document.hidden || (!$('ask').hidden && !NATIVE)) return;
    if (cur.currentTime !== lastAt) { lastAt = cur.currentTime; still = 0; return; }
    if (++still === 2) start(); else if (still >= 5) { still = 0; show(name || ''); }
  }, 3000);

  // ---- new videos
  async function space(all) {   // the videos already here plus most of what is still free
    try {
      const e = await navigator.storage.estimate(), here = all.reduce((n, v) => n + (have.includes(v.file) ? v.size : 0), 0);
      return e.quota > 0 ? Math.min(MAX, here + Math.max(0, e.quota - e.usage) * 0.8) : MAX;
    } catch { return MAX; }
  }
  async function look() {
    if (busy || !window.caches || performance.now() - checked < 600000) return;
    if (navigator.connection && navigator.connection.saveData) return;   // the phone's Data Saver is on
    busy = true;
    try {
      const r = await fetch(BASE + 'list.json', { cache: 'no-cache' }); if (!r.ok) return;
      const all = (await r.json()).videos;
      let room = await space(all);
      const want = all.filter((v) => /^[\w-]+\.mp4$/.test(v.file) && v.size > 0 && (room -= v.size) >= 0);
      const names = want.map((v) => v.file), b = await box();
      for (const n of have.filter((n) => !names.includes(n) && n !== name)) await b.delete('/savers/' + n);   // taken off the list
      have = names.filter((n) => have.includes(n)); saveHave();
      const todo = want.filter((v) => !have.includes(v.file)); getting = todo.length; paint();
      let ok = true;
      for (const v of todo) {
        const d = await fetch(BASE + v.file, { cache: 'no-store' }), f = d.ok ? await d.blob() : null;
        if (!f || f.size !== v.size) { ok = false; continue; }   // cut off: again next time
        await b.put('/savers/' + v.file, new Response(new Blob([f], { type: 'video/mp4' }), { headers: { 'Content-Type': 'video/mp4' } }));
        const newest = !have.length || names.indexOf(v.file) < names.indexOf(have[0]);
        have = names.filter((n) => n === v.file || have.includes(n)); saveHave();
        if (newest) upNext = v.file;       // plays as soon as the one on screen is over
        getting--; paint();
      }
      if (ok) checked = performance.now();
    } catch (e) { if (e && e.name === 'QuotaExceededError') checked = performance.now(); /* full: no new try for 10 minutes. Offline: what is here keeps playing */ } finally { busy = false; getting = 0; paint(); }
  }
  setInterval(look, 60000);

  // ---- controls
  let hide = 0;
  function bar(on) {
    $('bar').hidden = !on; document.body.classList.toggle('idle', !on); clearTimeout(hide);
    if (on) { paint(); hide = setTimeout(() => bar(false), 6000); }
  }
  const title = (n) => n ? n.replace(/\.mp4$/, '').replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase()) : 'Built-in video';
  function paint() {
    $('stage').classList.toggle('flip', !!S.flip);
    $('flip').setAttribute('aria-pressed', !!S.flip); $('one').setAttribute('aria-pressed', S.one);
    $('speed').textContent = 'Speed: ' + SPEEDS.find((s) => s[0] === S.speed)[1];
    $('play').setAttribute('aria-label', paused ? 'Play' : 'Pause');
    $('playIcon').setAttribute('d', paused ? 'M8 5v14l11-7z' : 'M7 5h3.600v14H7zM13.400 5H17v14h-3.600z');
    const l = list();
    $('info').textContent = `${title(name)} · ${Math.max(0, l.indexOf(name)) + 1} of ${l.length}` + (getting ? ` · getting ${getting} more` : '');
  }
  $('tap').addEventListener('click', () => { awake(); full(); bar($('bar').hidden); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight') step(1); else if (e.key === 'ArrowLeft') step(-1);
    else if (e.target === $('tap') && (e.key === 'Enter' || e.key === ' ')) bar($('bar').hidden);
  });
  $('bar').addEventListener('click', () => { if (!$('bar').hidden) bar(true); });
  $('prev').addEventListener('click', () => { step(-1); });
  $('next').addEventListener('click', () => { step(1); });
  $('play').addEventListener('click', () => { paused = !paused; if (paused) cur.pause(); else start(); paint(); });
  $('flip').addEventListener('click', () => { S.flip = !S.flip; store.set('gram.flip', S.flip); paint(); });
  $('speed').addEventListener('click', () => { S.speed = SPEEDS[(SPEEDS.findIndex((s) => s[0] === S.speed) + 1) % SPEEDS.length][0]; store.set('gram.speed', S.speed); pace(cur); paint(); });
  $('one').addEventListener('click', () => { S.one = !S.one; cur.loop = S.one; paint(); });
  for (const b of $('ask').querySelectorAll('button')) b.addEventListener('click', () => {
    S.flip = b.dataset.flip === '1'; store.set('gram.flip', S.flip); $('ask').hidden = true; paint(); awake(); full(); start();
  });

  // ---- music: whatever music app the person has plays behind the videos, which are silent
  const HINT = 'Pick something and press play there, then come back here. The music keeps going.';
  let musTimer = 0;
  function musPaint() {
    if (!NATIVE) return;
    const on = NATIVE.musicOn();
    $('musIcon').setAttribute('d', on ? 'M7 5h3.6v14H7zM13.4 5H17v14h-3.6z' : 'M8 5v14l11-7z');
    $('musIcon').closest('button').setAttribute('aria-label', on ? 'Pause music' : 'Play music');
  }
  function music(on) {
    $('mus').hidden = !on; clearInterval(musTimer); if (!on) return;
    bar(false);
    let apps = [];
    if (NATIVE) { try { apps = JSON.parse(NATIVE.musicApps()); } catch { /* none */ } musPaint(); musTimer = setInterval(musPaint, 1000); }
    else apps = [{ name: 'Spotify', url: 'https://open.spotify.com/' }, { name: 'Apple Music', url: 'https://music.apple.com/' }, { name: 'YouTube Music', url: 'https://music.youtube.com/' }, { name: 'Pandora', url: 'https://www.pandora.com/' }];
    $('musKeys').hidden = !NATIVE || !apps.length;
    $('musAuto').hidden = !NATIVE || !apps.length;
    $('musHint').textContent = apps.length ? HINT : 'No music app found on this device. Install Spotify or another one, then open this again.';
    $('musApps').replaceChildren(...apps.map((a) => {
      const b = document.createElement('button');
      if (a.icon) { const i = new Image(); i.src = a.icon; i.alt = ''; b.append(i); } else b.className = 'plain';
      b.append(a.name);
      b.addEventListener('click', () => { if (NATIVE) NATIVE.musicOpen(a.id); else window.open(a.url, '_blank', 'noopener'); });
      return b;
    }));
  }
  $('music').addEventListener('click', (e) => { e.stopPropagation(); music(true); });
  $('musClose').addEventListener('click', () => music(false));
  $('mus').addEventListener('click', (e) => { if (e.target === $('mus')) music(false); });
  for (const b of $('musKeys').querySelectorAll('button')) b.addEventListener('click', () => { NATIVE.musicKey(b.dataset.key); setTimeout(musPaint, 400); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') music(false); });
  if (NATIVE) {
    let on = NATIVE.musicAuto(); $('musAuto').setAttribute('aria-pressed', on);
    $('musAuto').addEventListener('click', () => { on = !on; NATIVE.setMusicAuto(on); $('musAuto').setAttribute('aria-pressed', on); });
  }
  window.onBack = () => { if (!$('mus').hidden) { music(false); return true; } if (!$('bar').hidden) { bar(false); return true; } return false; };

  // ---- Android app only: brightness and updates
  if (NATIVE) {
    let b = NATIVE.bright(); $('bright').hidden = false; $('bright').setAttribute('aria-pressed', b);
    $('bright').addEventListener('click', () => { b = !b; NATIVE.setBright(b); $('bright').setAttribute('aria-pressed', b); });
    window.onUpdate = (o) => { $('upd').hidden = o.status !== 'ready'; $('upd').textContent = o.allowed ? 'Update the app' : 'Turn on app updates'; };
    $('upd').addEventListener('click', () => NATIVE.updInstall());
    try { window.onUpdate(JSON.parse(NATIVE.updState())); } catch { /* old shell */ }
  }

  // ---- website: full screen and keeping the screen on (both need a tap)
  function full() {
    const e = document.documentElement;
    if (NATIVE || document.fullscreenElement || !e.requestFullscreen) return;
    e.requestFullscreen({ navigationUI: 'hide' }).then(() => screen.orientation && screen.orientation.lock && screen.orientation.lock('landscape').catch(() => {})).catch(() => {});
  }
  const IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  let lock = null, av = null;
  // play alongside Spotify and the like instead of stopping them (iOS 16.4 and later)
  if (!NATIVE && navigator.audioSession) try { navigator.audioSession.type = 'ambient'; } catch { /* old */ }
  if (!NATIVE && IOS) {   // iPhones refuse the screen lock in home-screen apps before iOS 18.4; a silent video with a sound track does it
    av = document.createElement('video'); av.className = 'awake'; av.playsInline = true; av.setAttribute('playsinline', ''); av.src = '../awake.mp4'; av.preload = 'auto';
    av.addEventListener('timeupdate', () => { if (av.currentTime > 50) av.currentTime = 1; });
    document.body.appendChild(av);
  }
  async function awake() {
    if (NATIVE) return;
    if (av && av.paused) av.play().catch(() => {});
    if (navigator.wakeLock && (!lock || lock.released)) try { lock = await navigator.wakeLock.request('screen'); } catch { /* not available */ }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { start(); awake(); look(); } });
  if (!NATIVE && 'serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

  $('ask').hidden = S.flip !== null;
  document.body.classList.add('idle');
  window.Gram = { get have() { return have; }, get name() { return name; }, get cur() { return cur; }, get upNext() { return upNext; }, get getting() { return getting; }, step, look, music, recheck() { checked = -1e9; return look(); } };
  show(have[0] || '').then(look);
})();
