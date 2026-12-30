/**
 * InkPDF service worker - makes the app installable ("Add to Home screen")
 * and usable offline after the first visit.
 *
 * Strategy:
 *  - Immutable statics (pdf.js worker, cmaps, fonts, icons, sample): cache-first.
 *  - Everything else (app shell, scripts, styles): network-first with a
 *    cache fallback, so dev-server updates always win while online but the
 *    app still boots with the last known good copy when offline.
 */

const VERSION = "inkpdf-v2";
const STATIC_CACHE = `inkpdf-static-${VERSION}`;
const RUNTIME_CACHE = `inkpdf-runtime-${VERSION}`;

const PRECACHE_URLS = [
  "/",
  "/manifest.webmanifest",
  "/favicon.svg",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable-512.png",
  "/pdf.worker.min.mjs",
];

const IMMUTABLE = /\/(pdf\.worker\.min\.mjs|pdfjs\/cmaps\/|pdfjs\/standard_fonts\/|icons\/|favicon\.svg|samples\/)/;

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(STATIC_CACHE);
      await cache.addAll(PRECACHE_URLS).catch(() => {
        /* best effort - the rest arrives at runtime */
      });
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((k) => !k.includes(VERSION)).map((k) => caches.delete(k))
      );
      await self.clients.claim();
    })()
  );
});

async function cacheFirst(request) {
  const cached = await caches.match(request, { ignoreSearch: true });
  if (cached) return cached;
  try {
    const res = await fetch(request);
    if (res && res.ok) {
      const cache = await caches.open(RUNTIME_CACHE);
      await cache.put(request, res.clone());
    }
    return res;
  } catch (err) {
    if (cached) return cached;
    throw err;
  }
}

async function networkFirst(request) {
  try {
    const res = await fetch(request);
    if (res && res.ok && request.destination !== "document") {
      const cache = await caches.open(RUNTIME_CACHE);
      await cache.put(request, res.clone());
    }
    return res;
  } catch (err) {
    const cached = await caches.match(request, { ignoreSearch: true });
    if (cached) return cached;
    if (request.mode === "navigate") {
      const shell = await caches.match("/", { ignoreSearch: true });
      if (shell) return shell;
    }
    throw err;
  }
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;

  if (IMMUTABLE.test(url.pathname)) {
    event.respondWith(cacheFirst(req));
    return;
  }
  event.respondWith(networkFirst(req));
});
