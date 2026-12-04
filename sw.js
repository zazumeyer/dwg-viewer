// Offline support: cache the app shell + DWG engine on install, serve cache-first.
const VERSION = 'v2';
const CACHE = 'dwg-viewer-' + VERSION;
const ASSETS = [
  './', './index.html', './manifest.webmanifest',
  './js/app.js', './js/viewer.js', './js/scene.js', './js/worker.js', './js/engine.js', './js/aci.js', './js/text.js', './js/units.js', './js/store.js',
  './vendor/dist/libredwg-web.js', './vendor/wasm/libredwg-web.js', './vendor/wasm/libredwg-web.wasm',
  './icons/icon-192.png', './icons/icon-512.png', './icons/apple-touch-icon.png',
];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith('dwg-viewer-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then((hit) => hit || fetch(e.request)));
});
