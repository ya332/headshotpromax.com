// On-device image cache: result headshots + style examples are fetched
// once, stored as blobs in IndexedDB, and reused as object URLs across
// preview / order details / My creations — no repeat backend requests.
// Keys are stable (order+index+locked-state), unlike expiring signed URLs.
// The service worker (public/sw.js) adds a second cache-first layer.
const DB_NAME = 'headshotpromax-images';
const STORE = 'images';
const MAX_ENTRIES = 240;

const memory = new Map(); // key -> Promise<objectURL>

function openDb() {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) return reject(new Error('IndexedDB unavailable'));
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(STORE, { keyPath: 'key' }); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idb(mode, run) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const req = run(t.objectStore(STORE));
      t.oncomplete = () => resolve(req?.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally { db.close(); }
}

async function prune() {
  try {
    const all = await idb('readonly', (s) => s.getAll());
    if (!all || all.length <= MAX_ENTRIES) return;
    const stale = all.sort((a, b) => (a.savedAt || 0) - (b.savedAt || 0))
      .slice(0, all.length - MAX_ENTRIES);
    for (const row of stale) {
      memory.delete(row.key);
      await idb('readwrite', (s) => s.delete(row.key));
    }
  } catch { /* best effort */ }
}

export function resultCacheKey(orderId, index, locked) {
  return `result:${orderId}:${index}:${locked ? 'locked' : 'full'}`;
}

// Returns a Promise<objectURL>. Concurrent callers share one fetch;
// later visits hit memory, then IndexedDB, then HTTP/SW cache.
export function getCachedImageUrl(key, url, headers = {}) {
  if (!key || !url) return Promise.resolve(url || '');
  if (memory.has(key)) return memory.get(key);
  const promise = (async () => {
    try {
      const hit = await idb('readonly', (s) => s.get(key));
      // Validate: an earlier SPA HTML fallback (200 text/html) was cached as
      // the LinkedIn style image and rendered broken forever. Never reuse
      // a non-image blob; drop it and refetch.
      if (hit?.blob && hit.blob.type.startsWith('image/')) return URL.createObjectURL(hit.blob);
      if (hit?.blob) await idb('readwrite', (s) => s.delete(key));
    } catch { /* fall through to network */ }
    const res = await fetch(url, { headers, credentials: 'same-origin', cache: 'force-cache' });
    if (!res.ok) throw new Error(`Image request failed (${res.status})`);
    const blob = await res.blob();
    if (!blob.type.startsWith('image/')) throw new Error(`Not an image (${blob.type || 'unknown type'})`);
    try {
      await idb('readwrite', (s) => s.put({ key, blob, savedAt: Date.now() }));
      prune();
    } catch { /* quota/unavailable: object URL still works this session */ }
    return URL.createObjectURL(blob);
  })();
  memory.set(key, promise);
  promise.catch(() => memory.delete(key));
  return promise;
}

function notifySw(message) {
  try { navigator.serviceWorker?.controller?.postMessage(message); } catch { /* no SW */ }
}

async function deleteMatching(match) {
  for (const key of [...memory.keys()]) if (match(key)) memory.delete(key);
  try {
    const all = await idb('readonly', (s) => s.getAllKeys());
    for (const key of all || []) {
      if (match(String(key))) await idb('readwrite', (s) => s.delete(key));
    }
  } catch { /* best effort */ }
}

// Creation deleted (or account data cleared): drop every cached copy.
export async function invalidateOrderImages(orderId) {
  await deleteMatching((k) => k.startsWith(`result:${orderId}:`));
  notifySw({ type: 'hpm-invalidate-order', orderId });
}

// Unlock: blurred previews must never be reused as the full images.
export async function invalidateLockedImages(orderId) {
  await deleteMatching((k) => k.startsWith(`result:${orderId}:`) && k.endsWith(':locked'));
  notifySw({ type: 'hpm-invalidate-locked', orderId });
}

// Logout: private headshots leave the device cache (style examples stay).
export async function clearResultImageCache() {
  await deleteMatching((k) => k.startsWith('result:'));
  notifySw({ type: 'hpm-clear-results' });
}

// Drop one cached image (e.g. it failed to render) so next load refetches.
export async function invalidateCachedImage(key) {
  memory.delete(key);
  try { await idb('readwrite', (s) => s.delete(key)); } catch { /* best effort */ }
}
