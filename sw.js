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
//   falling back to the cached copy offline. Pages poll library.json
//   conditionally every 2.5s while visible (ETag/304, see
//   js/library-live.js); a 304 passes straight through. HEAD polls
//   bypass the worker entirely (only GET is intercepted).
// - Navigations: network-first (no-store), cached shell offline.
// - Cross-origin (Supabase) requests are never intercepted.
// - A waiting worker can be told to take over immediately with a
//   { type: 'SKIP_WAITING' } message (app.js sends it on load and when
//   an update finishes installing); install also skipWaiting()s, and
//   activate claims clients, so updates apply without a manual reload.

const CACHE_VERSION = 'v99';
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
  'js/library-live.js',
  'js/song-broadcast.js',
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

async function networkFirst(request, { watchLibrary = false } = {}) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(request, { cache: 'no-store' });
    // Conditional library poll (If-None-Match): a 304 is the answer
    // the page needs — pass it through instead of masking it with
    // the cached 200 copy (which would look like a full download
    // every 2.5s poll).
    if (response && response.status === 304) return response;
    if (response && response.ok) {
      if (watchLibrary) {
        // Cache the fresh copy for offline. Pages own change
        // detection (2.5s HEAD poll in js/library-live.js); the
        // worker deliberately does not broadcast a refetch trigger,
        // which would double-download the 2.2 MB library.
        await cache.put(request, response.clone());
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
