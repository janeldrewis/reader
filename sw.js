// Offline support: always try the network first, and keep a copy of every
// successful GET so the app (and your stories and articles) work offline.
const CACHE = 'reader-v1';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

// Cache key without cache-busting/version query bits, so the offline copy is found.
function keyFor(request) {
  const url = new URL(request.url);
  if (url.origin === self.location.origin) {
    url.search = '';
    if (url.pathname.endsWith('/')) url.pathname += 'index.html';
  } else {
    url.searchParams.delete('t');
  }
  return new Request(url.href, { headers: { Accept: request.headers.get('Accept') || '' } });
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const ours = url.origin === self.location.origin;
  const api = url.hostname === 'api.github.com' && url.pathname.includes('/contents/');
  if (!ours && !api) return; // images, favicons etc. go straight to the network
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const key = keyFor(req);
    try {
      const res = await fetch(req);
      if (res.ok) cache.put(key, res.clone());
      return res;
    } catch (err) {
      const hit = await cache.match(key, { ignoreVary: true });
      if (hit) return hit;
      throw err;
    }
  })());
});
