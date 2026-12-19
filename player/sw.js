// Keeps the player shell on the device so a screen can start with no signal.
const SHELL = 'rc-shell-v2';
const FILES = ['./', 'index.html', 'player.js', 'player.css', 'qrcode.js', 'logo-navy.png', 'mark-lime.png',
  'fonts/SG-400.ttf', 'fonts/SG-500.ttf', 'fonts/SG-600.ttf', 'fonts/SG-700.ttf',
  'fonts/PlexMono-400.ttf', 'fonts/PlexMono-500.ttf', 'fonts/NSM-400.ttf', 'fonts/NSM-700.ttf'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

// Shell files: network first (so updates arrive), cache when offline. API and media pass through.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || !url.pathname.startsWith('/player/')) return;
  e.respondWith((async () => {
    const cache = await caches.open(SHELL);
    const key = url.pathname.endsWith('/') ? new Request(url.origin + url.pathname) : e.request;
    try {
      const net = await fetch(e.request);
      if (net.ok) cache.put(key, net.clone());
      return net;
    } catch {
      return (await cache.match(key, { ignoreSearch: true })) || (await cache.match('index.html')) || Response.error();
    }
  })());
});
