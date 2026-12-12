const CACHE_NAME = 'omnilink-pwa-v2';
const PRECACHE_ASSETS = [
  '/',
  '/index.html',
  '/manifest.json',
  '/icon.svg',
];

// Install Event
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(PRECACHE_ASSETS);
    }).then(() => self.skipWaiting())
  );
});

// Activate Event
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key.startsWith('omnilink-pwa-') && key !== CACHE_NAME) {
            return caches.delete(key);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

// Fetch Event
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Cache only the public shell and hashed build assets. Session responses,
  // API data, share URLs and provider callbacks must never enter CacheStorage.
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.search ||
      (!PRECACHE_ASSETS.includes(url.pathname) && !url.pathname.startsWith('/assets/'))) return;

  const cache = caches.open(CACHE_NAME);
  const hit = cache.then(store => store.match(event.request)).catch(() => undefined);
  const network = fetch(event.request);
  const refresh = network.then(response => {
    if (response.ok && response.type === 'basic' && !response.redirected) {
      const copy = response.clone();
      return cache.then(store => store.put(event.request, copy));
    }
  });
  event.waitUntil(refresh.catch(error => console.warn('Static refresh failed', error)));
  event.respondWith(hit.then(cached => cached || network));
});
