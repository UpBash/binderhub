/* Binderhub service worker: lets the installed app open quickly and work offline with what it has seen.
   Network first, so prices and listings are always current when online; the saved copy is used only offline.
   Other sites (the database, card images, payments) are never touched. */
const CACHE = 'bh-v1', SHELL = ['./', 'index.html', 'config.js', 'js/i18n.js', 'js/backend.js', 'manifest.webmanifest', 'icons/icon-192.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).catch(() => {}).then(() => self.skipWaiting())) });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())) });
self.addEventListener('fetch', e => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET' || u.origin !== location.origin || u.pathname.includes('/hist/')) return;
  e.respondWith(fetch(r).then(res => {
    if (res.ok && res.type === 'basic') { const copy = res.clone(); caches.open(CACHE).then(c => c.put(r.mode === 'navigate' ? 'index.html' : r, copy)) }
    return res;
  }).catch(() => caches.match(r.mode === 'navigate' ? 'index.html' : r, { ignoreSearch: r.mode === 'navigate' }).then(m => m || Response.error())));
});
