/*
 * Service worker: lets the exporter open and convert with no connection.
 *
 * The page's own files are saved on the first visit. After that they're
 * fetched network first, so an online visit always gets the latest version
 * (and refreshes the saved copy). The saved copy is used only when the network
 * fails or takes longer than NETWORK_TIMEOUT_MS.
 *
 * The converter in vendor/ (ffmpeg.wasm, about 31 MB) is not downloaded on
 * install, so a plain visit stays light. It's saved the first time it loads,
 * and the installed app fetches it in the background (see app.js). After
 * that it's served from the saved copy first, because those files only
 * change when ffmpeg.wasm is upgraded: bump FFMPEG_CACHE when that happens.
 *
 * The user's files are never fetched or stored here: they're read from the
 * device and the MP3s are blob: URLs, which don't pass through a service worker.
 *
 * When adding, renaming or removing a page file, update FILES.
 */

const CACHE = 'audiovault-exporter-v1';
const FFMPEG_CACHE = 'audiovault-exporter-ffmpeg-0.12.15-core-0.12.10';
const FILES = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './manifest.webmanifest',
  './icons/icon-32.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/maskable-192.png',
  './icons/maskable-512.png',
  './icons/apple-touch-icon.png',
];
const NETWORK_TIMEOUT_MS = 5000;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(FILES.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys
        .filter((k) => k.startsWith('audiovault-exporter-') && k !== CACHE && k !== FFMPEG_CACHE)
        .map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  const inVendor = url.pathname.startsWith(new URL('./vendor/', self.registration.scope).pathname);
  event.respondWith(inVendor ? savedFirst(request) : networkFirst(request));
});

async function savedFirst(request) {
  const cache = await caches.open(FFMPEG_CACHE);
  const hit = await cache.match(request, { ignoreSearch: true });
  if (hit) return hit;
  const response = await fetch(request);
  if (response.ok && response.type === 'basic') cache.put(request, response.clone()).catch(() => {});
  return response;
}

async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  const network = fetch(request).then((response) => {
    if (response.ok && response.type === 'basic') {
      cache.put(request, response.clone()).catch(() => {});
    }
    return response;
  });

  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(resolve, NETWORK_TIMEOUT_MS); });
  try {
    const response = await Promise.race([network, timeout]);
    if (response) return response;
  } catch {
    // Offline or the request failed: fall through to the saved copy.
  } finally {
    clearTimeout(timer);
  }

  const saved = await savedCopy(cache, request);
  if (saved) return saved;
  return network; // nothing saved: wait for the network, or fail as normal
}

function savedCopy(cache, request) {
  return cache.match(request, { ignoreSearch: true }).then((hit) => {
    if (hit || request.mode !== 'navigate') return hit;
    // Any page address in the exporter's folder opens the saved page.
    return cache.match('./');
  });
}
