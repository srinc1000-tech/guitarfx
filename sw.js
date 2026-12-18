// Offline cache for the app shell. Bump VERSION whenever you change any file.
const VERSION = 'brainjar-v17';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'holo.js', 'engine.js', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'fonts/michroma.woff2', 'bismuth-1.jpg', 'bismuth-2.jpg', 'bismuth-3.jpg', 'bismuth-4.jpg', 'bismuth-5.jpg', 'bismuth-6.jpg', 'bismuth-7.jpg', 'bismuth-8.jpg', 'brain.bin'];
self.addEventListener('install', (e) => {
  // 'reload' skips the browser's HTTP cache so a new version never installs stale files
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))));
  self.skipWaiting();
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  // network first, always revalidating with the server (no stale HTTP cache); offline -> cached copy
  e.respondWith(fetch(e.request.url, { cache: 'no-cache' }).then((r) => {
    if (r.ok) { const copy = r.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); }
    return r;
  }).catch(() => caches.match(e.request, { ignoreSearch: true })));
});
