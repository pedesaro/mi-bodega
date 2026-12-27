/* Service worker de Mi Bodega.
 *
 * Estrategia: primero la red, con la copia guardada como respaldo.
 *  - Con conexión siempre se sirve la última versión publicada, así que al
 *    actualizar los archivos en el alojamiento no hay que tocar nada aquí.
 *  - Sin cobertura (o si la red tarda más de 2,5 s) se usa la copia local.
 * Las llamadas a las API de IA van a otros dominios y nunca pasan por la caché.
 */
const CACHE = 'mi-bodega-v1';
const NETWORK_TIMEOUT = 2500;

const SHELL = [
  './index.html',
  './styles.css',
  './app.js',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './fonts/alegreya.woff2',
  './fonts/alegreya-sans-400.woff2',
  './fonts/alegreya-sans-500.woff2',
  './fonts/alegreya-sans-700.woff2'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(SHELL.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      // El dominio puede alojar otras apps (usuario.github.io): solo se borran cachés propias.
      .then((keys) => Promise.all(
        keys.filter((k) => k.startsWith('mi-bodega-') && k !== CACHE).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;

  // Toda navegación (con o sin parámetros) es la misma página.
  const cacheKey = request.mode === 'navigate'
    ? new URL('./index.html', self.registration.scope).href
    : url.origin + url.pathname;

  event.respondWith(networkFirst(event, request, cacheKey));
});

async function networkFirst(event, request, cacheKey) {
  const cache = await caches.open(CACHE);

  const fromNetwork = fetch(request, { cache: 'no-cache' }).then(async (response) => {
    if (response.ok && !response.redirected) await cache.put(cacheKey, response.clone());
    return response;
  });
  // Mantiene vivo el worker hasta que se guarde la copia, aunque se responda antes desde la caché.
  event.waitUntil(fromNetwork.catch(() => {}));

  const timeout = new Promise((resolve) => setTimeout(resolve, NETWORK_TIMEOUT, null));

  try {
    const response = await Promise.race([fromNetwork, timeout]);
    if (response && response.ok) return response;
    return (await cache.match(cacheKey)) || response || (await fromNetwork);
  } catch {
    return (await cache.match(cacheKey)) || Response.error();
  }
}
