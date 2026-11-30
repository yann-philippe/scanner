/* FLOWIM Scan - service worker
 * Met en cache UNIQUEMENT les fichiers statiques (assets, vendor).
 * Jamais les pages PHP, l'API ni les documents.
 */
const VERSION = '2.5.6';
const CACHE = 'fscan-' + VERSION;
// v2.4.3 : moteurs tiers (vendor/ : OpenCV, Tesseract, modèles IA...) = fichiers immuables, ~20 Mo :
// cache persistant conservé d'une version de l'app à l'autre (plus de retéléchargement à chaque mise à jour).
// Si un fichier de vendor/ change un jour : incrémenter VENDOR.
const VENDOR = 'fscan-vendor-2'; // v2.5.3 : glue ONNX Runtime modifié (mémoire WASM plafonnée)
const VENDOR_RE = /^vendor\//;

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('fscan-') && k !== CACHE && k !== VENDOR) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.origin !== self.location.origin) return;
  const scope = new URL(self.registration.scope).pathname;
  if (!u.pathname.startsWith(scope)) return;
  const rel = u.pathname.slice(scope.length);
  if (!/^(assets|vendor)\//.test(rel) && rel !== 'manifest.webmanifest') return;
  const isVendor = VENDOR_RE.test(rel);
  e.respondWith((async () => {
    const cache = await caches.open(isVendor ? VENDOR : CACHE);
    const hit = await cache.match(req, { ignoreSearch: isVendor });
    if (hit) return hit;
    const res = await fetch(req);
    if (res.ok && res.type === 'basic') cache.put(req, res.clone());
    return res;
  })());
});
