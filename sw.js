// Tarneema service worker.
// - Versioned cache: bump CACHE_VERSION when the shell changes.
// - App shell: precached on install, cache-first afterwards.
// - data/library.json + config.json: stale-while-revalidate — serve the
//   cached copy immediately (works offline), fetch a fresh copy in the
//   background, and tell open pages when the library changed.
// - Navigations: network-first, falling back to the cached shell offline.
// - Cross-origin (GitHub API) requests are never intercepted.

const CACHE_VERSION = 'v1';
const CACHE = `tarneema-${CACHE_VERSION}`;

const SHELL = [
  './',
  'index.html',
  'css/app.css',
  'js/app.js',
  'js/ui.js',
  'js/render.js',
  'js/editor.js',
  'js/stage.js',
  'js/search.js',
  'js/music.js',
  'js/store.js',
  'js/github.js',
  'manifest.webmanifest',
  'config.json',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/maskable-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      // Shell files must all cache; data/library.json is best-effort so a
      // deploy without the data file yet still installs.
      await cache.addAll(SHELL);
      try {
        await cache.add('data/library.json');
      } catch {
        /* library not deployed yet — it will cache on first fetch */
      }
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((k) => k.startsWith('tarneema-') && k !== CACHE).map((k) => caches.delete(k)),
      );
      await self.clients.claim();
    })(),
  );
});

function isDataRequest(url) {
  return url.pathname.endsWith('/data/library.json') || url.pathname.endsWith('/config.json');
}

async function staleWhileRevalidate(request, { notifyOnChange = false } = {}) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request, { ignoreSearch: true });
  const network = fetch(request)
    .then(async (response) => {
      if (response && response.ok) {
        let changed = false;
        if (notifyOnChange) {
          const [freshText, cachedText] = await Promise.all([
            response.clone().text(),
            cached ? cached.clone().text() : Promise.resolve(null),
          ]);
          changed = cachedText !== null && freshText !== cachedText;
        }
        await cache.put(request, response.clone());
        if (changed) {
          const clients = await self.clients.matchAll({ type: 'window' });
          for (const client of clients) client.postMessage({ type: 'library-updated' });
        }
      }
      return response;
    })
    .catch(() => null);
  // Cached copy wins immediately; network only if we have nothing cached.
  return cached || (await network) || Response.error();
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request, { ignoreSearch: true });
  if (cached) {
    // Refresh in the background for next time.
    fetch(request)
      .then((response) => {
        if (response && response.ok) cache.put(request, response.clone());
      })
      .catch(() => {});
    return cached;
  }
  const response = await fetch(request);
  if (response && response.ok) cache.put(request, response.clone());
  return response;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // e.g. api.github.com

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).catch(async () => {
        const cache = await caches.open(CACHE);
        return (await cache.match('index.html')) || (await cache.match('./')) || Response.error();
      }),
    );
    return;
  }
  if (isDataRequest(url)) {
    event.respondWith(
      staleWhileRevalidate(request, {
        notifyOnChange: url.pathname.endsWith('/data/library.json'),
      }),
    );
    return;
  }
  event.respondWith(cacheFirst(request));
});
