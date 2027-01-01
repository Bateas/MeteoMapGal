// MeteoMap Service Worker — cache-first for static assets, network-first for HTML,
// cache-then-network for map tiles, network-only for API
//
// CACHE_NAME is derived from the ?v=<APP_VERSION> query that main.tsx appends
// when registering the SW. Every app version bump → new CACHE_NAME → activate
// handler purges all previous caches automatically. Prevents the "stale chunk
// after rapid deploys" bug (`h.value is not iterable`).
// TILE_CACHE keeps its own stable name on purpose — map tiles outlive app
// versions.
const SW_VERSION = new URL(self.location.href).searchParams.get('v') || 'dev';
const CACHE_NAME = `meteomap-v${SW_VERSION}`;
const TILE_CACHE = 'meteomap-tiles-v1';
const MAX_TILE_CACHE = 500; // LRU eviction above this

const STATIC_EXTENSIONS = /\.(js|css|woff2?|ttf|svg|png|jpg|webp|ico|json)$/;

// A page that asks for one of OUR hashed chunks and gets a 404 was built before the last
// deploys: a tab left open for days, or an installed app resumed from memory. Its code points
// at chunks the server no longer has, so stations and charts never load (8-oct: one visitor,
// three times in two days, always the same two missing chunks). Reload that page so it picks
// up the current build. At most once per missing file every 5 minutes, so a chunk that is
// missing for everyone (a broken deploy) cannot start a reload loop.
const STALE_RELOAD_GAP_MS = 5 * 60_000;
const staleReloads = new Map(); // pathname -> last reload (ms)
function reloadStaleClient(clientId, pathname) {
  if (!clientId) return;
  const last = staleReloads.get(pathname) || 0;
  if (Date.now() - last < STALE_RELOAD_GAP_MS) return;
  staleReloads.set(pathname, Date.now());
  self.clients.get(clientId)
    .then((client) => (client && 'navigate' in client ? client.navigate(client.url) : undefined))
    .catch(() => undefined);
}

// The page itself. Asked to the server every time (a 304 when it has not changed): left to the browser, it
// reused its own copy for hours after a deploy, and the visitor stayed on the old version (1-jan-2027). When the
// network does not answer in time, or there is none, the last page that arrived: opening the app on the water
// with one bar of signal must not wait for a check.
const PAGE_WAIT_MS = 4000;
async function openPage(event) {
  const network = fetch(event.request, { cache: 'no-cache' });
  // Kept for the next time even when it comes too late for this one
  event.waitUntil(network.then((response) => {
    if (!response.ok) return undefined;
    const copy = response.clone();
    return caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
  }).catch(() => undefined));
  const answer = await Promise.race([
    network.catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, PAGE_WAIT_MS)),
  ]);
  if (answer) return answer;
  const saved = (await caches.match(event.request)) || (await caches.match('/'));
  return saved || network;
}

// API proxy paths — always network, never cache
const API_PATHS = [
  '/meteogalicia-api', '/meteoclimatic-api',
  '/ihm-api', '/skyx-api',
  '/swan-api', '/api/webhook', '/api/v1',
];

// Tile CDN domains — cache-then-network for fast map loads
const TILE_DOMAINS = [
  'www.ign.es',
  's3.amazonaws.com', // terrain DEM tiles
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME && k !== TILE_CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

// LRU tile eviction — delete oldest entries when cache exceeds max
async function evictOldTiles() {
  const cache = await caches.open(TILE_CACHE);
  const keys = await cache.keys();
  if (keys.length > MAX_TILE_CACHE) {
    // Delete oldest 20% to avoid frequent eviction
    const toDelete = Math.floor(keys.length * 0.2);
    await Promise.all(keys.slice(0, toDelete).map((k) => cache.delete(k)));
  }
}

self.addEventListener('fetch', (event) => {
  // Skip non-HTTP(S) requests (chrome-extension://, moz-extension://, etc.)
  if (!event.request.url.startsWith('http')) return;

  const url = new URL(event.request.url);

  // Network-only for API routes
  if (API_PATHS.some((p) => url.pathname.startsWith(p))) {
    return; // Let the browser handle it normally
  }

  // ── Tile caching: cache-first for map tiles (zoom 8-14) ──
  if (TILE_DOMAINS.some((d) => url.hostname.includes(d))) {
    // Extract zoom level from typical tile URL pattern: /z/x/y.png
    const zoomMatch = url.pathname.match(/\/(\d{1,2})\//);
    const zoom = zoomMatch ? parseInt(zoomMatch[1], 10) : 10;

    // Only cache useful zoom levels (8-14) to save storage
    if (zoom >= 8 && zoom <= 14) {
      event.respondWith(
        caches.open(TILE_CACHE).then((cache) =>
          cache.match(event.request).then((cached) => {
            if (cached) return cached;
            return fetch(event.request).then((response) => {
              if (response.ok) {
                cache.put(event.request, response.clone());
                // Async eviction — don't block response
                evictOldTiles();
              }
              return response;
            }).catch(() => {
              // Offline fallback — return cached if available (stale better than nothing)
              return cached || new Response('', { status: 408 });
            });
          })
        )
      );
      return;
    }
    // Tiles outside zoom 8-14: just pass through
    return;
  }

  // Cache-first for OUR static assets (hashed filenames from Vite + public assets).
  // Same-origin only. The old test was `pathname.startsWith('/')`, which is
  // true of every URL there is, so any cross-origin .json/.png also landed
  // here: RainViewer's weather-maps.json was served from cache for the whole
  // app version and the radar froze until the next deploy, and radar tiles
  // piled up in the versioned cache with no eviction. Third-party requests
  // that are not tiles now go straight to the network.
  if (url.origin === self.location.origin && STATIC_EXTENSIONS.test(url.pathname)) {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        if (cached) return cached;
        return fetch(event.request).then((response) => {
          if (response.ok) {
            const clone = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
          } else if (response.status === 404 && url.pathname.startsWith('/assets/')) {
            reloadStaleClient(event.clientId, url.pathname);
          }
          return response;
        });
      })
    );
    return;
  }

  // The page: network first, and the last one that arrived when there is no network
  if (event.request.mode === 'navigate') {
    event.respondWith(openPage(event));
    return;
  }
});

// ── Web Push: lightning-safety notifications (AVISO/PELIGRO, per-spot opt-in) ──
// Payload contract (built by the ingestor): { title, body, tag, url }.
// Malformed or empty payloads show nothing — a wrong notification is worse
// than a missed one for a safety channel.
self.addEventListener('push', (event) => {
  let payload = null;
  try {
    payload = event.data ? event.data.json() : null;
  } catch {
    payload = null;
  }
  if (!payload || typeof payload.title !== 'string' || payload.title.length === 0) return;

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: typeof payload.body === 'string' ? payload.body : '',
      // tag collapses repeated alerts for the same spot/level into one card
      tag: typeof payload.tag === 'string' ? payload.tag : 'meteomap-push',
      data: { url: typeof payload.url === 'string' ? payload.url : '/' },
      // Real PWA icons from public/ (see manifest.json)
      icon: '/icon-192.png',
      badge: '/icon-192.png',
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((wins) => {
      const win = wins.find((w) => 'focus' in w);
      if (win) {
        // Reuse the open app: focus it and deep-link to the alerting spot
        return win.focus().then(() =>
          'navigate' in win ? win.navigate(url).catch(() => undefined) : undefined
        );
      }
      return self.clients.openWindow(url);
    })
  );
});
