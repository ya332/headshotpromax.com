// HeadshotProMax service worker: cache-first for images and hashed static
// assets so previews/details/My creations don't re-hit the backend.
// Never caches API JSON, auth, or navigations.
const VERSION = 'v3'; // v3 purges v1/v2 caches (HTML-as-image, stale assets)
const IMAGE_CACHE = `hpm-images-${VERSION}`;
const STATIC_CACHE = `hpm-static-${VERSION}`;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keep = new Set([IMAGE_CACHE, STATIC_CACHE]);
    for (const name of await caches.keys()) {
      if (name.startsWith('hpm-') && !keep.has(name)) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

const RESULT_RE = /^\/api\/orders\/[^/]+\/results\/\d+\/image$/;

// Cache key without the guest token: the token stays out of Cache Storage,
// and locked (?v=locked) vs full (?v=full) stay separate entries.
function normalizedKey(url) {
  const u = new URL(url);
  u.searchParams.delete('token');
  return u.toString();
}

// A cached/served response must match its URL kind, else it's the SPA HTML
// fallback poisoning the cache (broken image / unstyled flash).
function expectedTypeOk(url, type) {
  const { pathname } = new URL(url);
  if (pathname.startsWith('/assets/styles/') || RESULT_RE.test(pathname)) return type.startsWith('image/');
  if (pathname.endsWith('.js')) return type.includes('javascript');
  if (pathname.endsWith('.css')) return type.includes('text/css');
  return !type.startsWith('text/html');
}

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const key = normalizedKey(request.url);
  const hit = await cache.match(key);
  if (hit) {
    // Never serve a cached non-image for an image URL (SPA HTML fallback
    // was once cached as a style JPG); evict and refetch instead.
    const type = hit.headers.get('content-type') || '';
    if (expectedTypeOk(request.url, type)) return hit;
    await cache.delete(key); // poisoned entry (e.g. HTML cached as asset)
  }
  const res = await fetch(request);
  const type = res.headers.get('content-type') || '';
  if (res.ok && expectedTypeOk(request.url, type)) cache.put(key, res.clone()).catch(() => {});
  return res;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === 'navigate' || request.destination === 'document') {
    // HTML: network-first, never cached — stale HTML would point at
    // deleted hashed JS/CSS and flash unstyled prerender text.
    event.respondWith(fetch(request));
    return;
  }
  if (RESULT_RE.test(url.pathname) || url.pathname.startsWith('/assets/styles/')) {
    event.respondWith(cacheFirst(request, IMAGE_CACHE));
  } else if (url.pathname.startsWith('/assets/')) {
    // Vite hashed JS/CSS: immutable by filename.
    event.respondWith(cacheFirst(request, STATIC_CACHE));
  }
  // Everything else (HTML, /api/* JSON, guides): network, untouched.
});

self.addEventListener('message', (event) => {
  const msg = event.data || {};
  event.waitUntil((async () => {
    const cache = await caches.open(IMAGE_CACHE);
    for (const req of await cache.keys()) {
      const { pathname, searchParams } = new URL(req.url);
      const isResult = RESULT_RE.test(pathname);
      if (!isResult) continue;
      const orderId = pathname.split('/')[3];
      if (msg.type === 'hpm-clear-results') await cache.delete(req);
      else if (msg.type === 'hpm-invalidate-order' && orderId === msg.orderId) await cache.delete(req);
      else if (msg.type === 'hpm-invalidate-locked' && orderId === msg.orderId
        && searchParams.get('v') === 'locked') await cache.delete(req);
    }
  })());
});
