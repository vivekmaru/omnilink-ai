const CACHE_NAME = 'omnilink-pwa-v3';
const SHELL = '/index.html';
const PUBLIC_FILES = ['/manifest.json', '/icon.svg'];

// Missing hashed files can receive the app's HTML fallback with HTTP 200.
// Keep the working bundle until every replacement is usable.
function validStatic(path, response) {
  if (!response?.ok || response.type !== 'basic' || response.redirected ||
      !response.url || new URL(response.url).origin !== self.location.origin) return false;
  const type = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
  if (path.endsWith('.js')) return type === 'text/javascript' || type === 'application/javascript';
  if (path.endsWith('.css')) return type === 'text/css';
  if (path === SHELL || path === '/') return type === 'text/html';
  return true;
}

// On the first visit, scripts and styles were requested before installation.
// Save the Vite entry assets and module preloads before publishing that shell.
async function cacheShell(cache, response) {
  if (!validStatic(SHELL, response)) throw new Error('Invalid app shell');
  const html = await response.clone().text();
  const paths = new Set(Array.from(
    html.matchAll(/(?:src|href)="(\/assets\/[\w.-]+\.(?:js|css))"/g),
    match => match[1],
  ));
  if (!paths.size) return; // Development HTML has no built entry assets.
  const assets = await Promise.all(Array.from(paths, async path => {
    if (validStatic(path, await cache.match(path))) return;
    const asset = await fetch(path, { cache: 'no-store' });
    if (!validStatic(path, asset)) throw new Error('Invalid shell asset');
    return { path, asset };
  }));
  await Promise.all(assets.map(entry => entry && cache.put(entry.path, entry.asset)));
  await cache.put(SHELL, response);
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(PUBLIC_FILES);
    await cacheShell(cache, await fetch(SHELL, { cache: 'no-store' }));
    await self.skipWaiting();
  })());
});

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

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.search) return;

  // Never store article URLs, API data, sign-in responses or share targets.
  // Deep links can reuse the public shell only when navigation fails.
  if (event.request.mode === 'navigate' && /^\/link\/[^/]+\/?$/.test(url.pathname)) {
    event.respondWith(fetch(event.request).catch(async error => {
      const shell = await (await caches.open(CACHE_NAME)).match(SHELL);
      if (!shell) throw error;
      return shell;
    }));
    return;
  }

  const shell = url.pathname === '/' || url.pathname === SHELL;
  if (!shell && !PUBLIC_FILES.includes(url.pathname) && !url.pathname.startsWith('/assets/')) return;
  const cache = caches.open(CACHE_NAME);
  const hit = cache.then(store => store.match(shell ? SHELL : event.request)).catch(() => undefined);
  const network = fetch(event.request);
  const refresh = network.then(response => {
    if (validStatic(url.pathname, response)) {
      const copy = response.clone();
      return cache.then(store => shell ? cacheShell(store, copy) : store.put(event.request, copy));
    }
  });
  event.waitUntil(refresh.catch(error => console.warn('Static refresh failed', error)));
  event.respondWith(hit.then(cached => cached || network));
});
