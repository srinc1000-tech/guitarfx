// Offline cache for the app shell. Bump VERSION whenever you change any file.
const VERSION = 'lobotone-v59';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'holo.js', 'engine.js', 'studio.js', 'nam.js', 'manifest.webmanifest', 'icon-192.png', 'apple-touch-icon.png', 'icon-512.png', 'icon-maskable-512.png', 'fonts/michroma.woff2', 'crystal.mp4', 'awake.mp4', 'brain.bin'];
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
  // network first, always revalidating with the server (no stale HTTP cache); offline -> cached copy
  e.respondWith(fetch(e.request.url, { cache: 'no-cache' }).then((r) => {
    if (r.ok && r.status === 200) { const copy = r.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); }
    return r;
  }).catch(() => caches.match(e.request, { ignoreSearch: true })));
});
