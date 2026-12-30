// Tarneema service worker.
// - Versioned cache: bump CACHE_VERSION when the shell changes.
// - App shell: precached on install, network-first afterwards so code
//   fixes reach devices immediately when online; cache serves offline.
//   Every shell/navigation fetch bypasses the HTTP cache
//   (cache: 'no-store') — GitHub Pages serves assets with a cache
//   lifetime, and a returning viewer must never be served the old UI
//   from the HTTP cache while the new worker waits.
// - data/library.json + config.json: network-first — online devices
//   always see the latest saved library (song edits from other
//   devices; playlists are per-device and never in this file),
//   falling back to the cached copy offline. When a background fetch
//   finds library.json changed, open pages are told via a
//   'library-updated' message so they can swap it in live.
// - Navigations: network-first (no-store), cached shell offline.
// - Cross-origin (Supabase) requests are never intercepted.
// - A waiting worker can be told to take over immediately with a
//   { type: 'SKIP_WAITING' } message (app.js sends it on load and when
//   an update finishes installing); install also skipWaiting()s, and
//   activate claims clients, so updates apply without a manual reload.

const CACHE_VERSION = 'v92';
const CACHE = `tarneema-${CACHE_VERSION}`;

const SHELL = [
  './',
  'index.html',
  'css/app.css',
  'css/print.css',
  'js/app.js',
  'js/ui.js',
  'js/render.js',
  'js/editor.js',
  'js/stage.js',
  'js/search.js',
  'js/music.js',
  'js/store.js',
  'js/share.js',
  'js/admin-tools.js',
  'js/print.js',
  'js/account.js',
  'js/avatar.js',
  'js/library-ops.js',
  'js/people.js',
  'js/playlist-sync.js',
  'js/live-set.js',
  'manifest.webmanifest',
  'config.json',
  'icons/icon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/maskable-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      // Shell files must all cache, fetched fresh (no-store) so the new
      // cache never contains HTTP-cached copies of the old shell.
      // data/library.json is best-effort so a deploy without the data
      // file yet still installs.
      // Icons are CI-generated; a missing one must not kill the
      // whole install/offline shell.
      await Promise.all(SHELL.map(async (url) => {
        try {
          await cache.add(new Request(url, { cache: 'no-store' }));
        } catch (err) {
          if (!url.endsWith('.png')) throw err;
        }
      }));
      try {
        await cache.add(new Request('data/library.json', { cache: 'no-store' }));
      } catch {
        /* library not deployed yet — it will cache on first fetch */
      }
      try {
        await cache.add(new Request('data/duplicates.json', { cache: 'no-store' }));
      } catch {
        /* duplicates data not deployed yet — admin screen shows none */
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

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

function isLibraryRequest(url) {
  return url.pathname.endsWith('/data/library.json');
}

function isDataRequest(url) {
  return isLibraryRequest(url) || url.pathname.endsWith('/config.json') || url.pathname.endsWith('/data/duplicates.json');
}

async function notifyLibraryUpdated() {
  const clients = await self.clients.matchAll({
    type: 'window',
    includeUncontrolled: true,
  });
  for (const client of clients) {
    client.postMessage({ type: 'library-updated' });
  }
}

async function networkFirst(request, { watchLibrary = false } = {}) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(request, { cache: 'no-store' });
    if (response && response.ok) {
      if (watchLibrary) {
        // Compare with the cached copy before replacing it: only a
        // real change notifies pages (and the refetch that follows a
        // notification then finds identical content, so no loop).
        const [cached, freshText] = await Promise.all([
          cache.match(request, { ignoreSearch: true }),
          response.clone().text(),
        ]);
        const cachedText = cached ? await cached.text() : null;
        await cache.put(request, response.clone());
        if (cachedText !== null && cachedText !== freshText) {
          await notifyLibraryUpdated();
        }
      } else {
        await cache.put(request, response.clone());
      }
      return response;
    }
    throw new Error('bad response');
  } catch {
    const cached = await cache.match(request, { ignoreSearch: true });
    return cached || Response.error();
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // e.g. Supabase

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request, { cache: 'no-store' }).catch(async () => {
        const cache = await caches.open(CACHE);
        return (await cache.match('index.html')) || (await cache.match('./')) || Response.error();
      }),
    );
    return;
  }
  if (isDataRequest(url)) {
    event.respondWith(networkFirst(request, { watchLibrary: isLibraryRequest(url) }));
    return;
  }
  event.respondWith(networkFirst(request));
});
