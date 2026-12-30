// Offline cache for the app shell. Bump VERSION whenever you change any file.
const VERSION = 'lobotone-v64';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'holo.js', 'engine.js', 'studio.js', 'nam.js', 'manifest.webmanifest', 'icon-192.png', 'apple-touch-icon.png', 'icon-512.png', 'icon-maskable-512.png', 'fonts/michroma.woff2', 'bismuth.mp4', 'bismuth.jpg', 'awake.mp4', 'brain.bin'];
self.addEventListener('install', (e) => {
  // 'reload' skips the browser's HTTP cache so a new version never installs stale files
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))));
  self.skipWaiting();
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION && k !== 'gfx-savers').map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  if (/\/screensaver\//.test(e.request.url)) return;   // the app keeps these itself
  if (/\.mp4$/.test(e.request.url)) {   // iPhones ask for videos in pieces and won't play one that comes back whole
    e.respondWith(fetch(e.request).catch(async () => {
      const r = await caches.match(e.request.url, { ignoreSearch: true }), m = /bytes=(\d+)-(\d*)/.exec(e.request.headers.get('range') || '');
      if (!r || !m) return r || Response.error();
      const b = await r.blob(), a = +m[1], z = m[2] ? Math.min(+m[2], b.size - 1) : b.size - 1;
      return new Response(b.slice(a, z + 1), { status: 206, headers: { 'Content-Type': 'video/mp4', 'Content-Range': `bytes ${a}-${z}/${b.size}`, 'Content-Length': z - a + 1, 'Accept-Ranges': 'bytes' } });
    }));
    return;
  }
  // network first, always revalidating with the server (no stale HTTP cache); offline -> cached copy
  e.respondWith(fetch(e.request.url, { cache: 'no-cache' }).then((r) => {
    if (r.ok && r.status === 200) { const copy = r.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); }
    return r;
  }).catch(() => caches.match(e.request, { ignoreSearch: true })));
});
