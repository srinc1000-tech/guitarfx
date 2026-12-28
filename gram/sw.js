// Lets Loboto-Gram open without internet. The videos are kept by the page itself.
const V = 'lobotogram-v4';
const FILES = ['./', 'gram.css', 'gram.js', 'michroma.woff2', 'icon-192.png', 'manifest.webmanifest'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(V).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' }))))); self.skipWaiting(); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith('lobotogram-') && k !== V).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || !u.pathname.includes('/gram/') || u.pathname.endsWith('.mp4')) return;
  e.respondWith(fetch(e.request.url, { cache: 'no-cache' }).then((r) => { if (r.status === 200) { const c = r.clone(); caches.open(V).then((b) => b.put(e.request, c)); } return r; }).catch(() => caches.match(e.request, { ignoreSearch: true })));
});
