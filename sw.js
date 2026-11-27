// Service worker do GoatCounter Hub.
// - Guarda os arquivos do painel para abrir offline.
// - Nunca intercepta a API do GoatCounter: os dados vêm sempre da rede (e do cache do próprio app).
// - Versão nova: fica esperando até a pessoa tocar em "Atualizar agora" (mensagem SKIP_WAITING).
//   Para publicar uma versão nova, mude CACHE_VERSION.
const CACHE_VERSION = 'gch-v2.5.1';
const SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './theme-init.js',
  './analytics.js',
  './manifest.webmanifest',
  './icon.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_VERSION).then((cache) => cache.addAll(SHELL)));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // API e outros domínios: direto na rede

  // Rede primeiro (sempre a versão publicada mais nova); sem rede, usa o cache.
  // O painel precisa de internet para buscar os dados, então o custo de ir à rede é pequeno.
  const cacheKey = req.mode === 'navigate' ? './index.html' : req;
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE_VERSION).then((c) => c.put(cacheKey, copy));
        }
        return res;
      })
      .catch(() => caches.match(cacheKey).then((hit) => hit || caches.match('./index.html'))),
  );
});
