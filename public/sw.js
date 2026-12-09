// Offline cache for the installed app. The page is fetched from the network first (so a new
// release shows up at once) and falls back to the cached copy offline. Build assets have
// content-hashed names, so they are served from the cache once fetched, and assets an older
// release used are deleted when a newer page is cached.
const CACHE = 'stm32wf-v2';
// Cached files are static, so a dev server's "Vary: Origin" must not turn a cors request into a miss.
const MATCH = { ignoreVary: true };
const SHELL = ['./', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png'];

/** Same-origin build assets the page loads (script, stylesheet, preloads). */
function assetsOf(html) {
  return [...html.matchAll(/(?:src|href)="(\.?\/?assets\/[^"]+)"/g)].map((m) => new URL(m[1], self.registration.scope).href);
}

async function cachePage(cache, res) {
  const html = await res.clone().text();
  const assets = assetsOf(html);
  await cache.put(new URL('./', self.registration.scope).href, res);
  await Promise.all(assets.map(async (a) => (await cache.match(a, MATCH)) || cache.add(a)));
  // Forget assets of older releases.
  for (const req of await cache.keys()) {
    if (req.url.includes('/assets/') && !assets.includes(req.url)) await cache.delete(req);
  }
}

self.addEventListener('install', (e) => {
  e.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await cache.addAll(SHELL.slice(1));
      await cachePage(cache, await fetch('./', { cache: 'no-cache' }));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    (async () => {
      for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  if (req.mode === 'navigate') {
    e.respondWith(
      (async () => {
        const cache = await caches.open(CACHE);
        try {
          const res = await fetch(req, { cache: 'no-cache' });
          if (res.ok) e.waitUntil(cachePage(cache, res.clone()));
          return res;
        } catch {
          return (await cache.match(new URL('./', self.registration.scope).href, MATCH)) ?? Response.error();
        }
      })(),
    );
    return;
  }
  e.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(req, MATCH);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok && new URL(req.url).pathname.includes('/assets/')) e.waitUntil(cache.put(req, res.clone()));
      return res;
    })(),
  );
});
