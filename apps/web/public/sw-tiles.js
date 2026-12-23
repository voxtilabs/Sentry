const CACHE_TILES = 'sentrycore-tiles-v1';
const CACHE_SCREEN = 'sentrycore-offline-round-v1';
const SCREEN = '/ronda-sin-conexion';
const RUTA_DE_TILE = /\/\d+\/\d+\/\d+(\.\w+)?(\?|$)/;
const nativeApp = agent => /(?:SentryCore|VoxIA)Android\//.test(agent || '');
const staticAsset = url => url.origin === self.location.origin && url.pathname.startsWith('/_next/static/');

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

let preparing;
self.addEventListener('message', event => {
  if (!event.source || new URL(event.source.url).origin !== self.location.origin) return;
  const data = event.data;
  if (data?.type === 'prepare-round-screen') {
    preparing ??= prepareScreen().finally(() => { preparing = undefined; });
    event.waitUntil(preparing.then(() => event.ports[0]?.postMessage(true), () => event.ports[0]?.postMessage(false)));
  } else if (data?.type === 'precache-tiles' && Array.isArray(data.urls)) {
    event.waitUntil(prepareTiles(data.urls.slice(0,240)));
  }
});

function validAsset(url, response) {
  const type = response?.headers.get('content-type') || '';
  if (!response?.ok || response.status !== 200 || response.redirected) return false;
  if (url.pathname.endsWith('.js')) return /(?:java|ecma)script/i.test(type);
  if (url.pathname.endsWith('.css')) return type.includes('text/css');
  return !type.includes('text/html');
}

async function prepareScreen() {
  const cache = await caches.open(CACHE_SCREEN);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 24_000);
  const options = {credentials:'omit',cache:'no-cache',signal:abort.signal,redirect:'error'};
  try {
    // Never cache a user document, an API payload or Next's session-specific RSC response.
    const response = await fetch(SCREEN, options);
    if (response.status !== 200 || !response.headers.get('content-type')?.includes('text/html')) throw Error('offline-screen-unavailable');
    const html = await response.clone().text();
    const assets = new Set([...html.matchAll(/(?:src|href)="([^"]+)"/g)]
      .map(match => new URL(match[1].replaceAll('&amp;', '&'),self.location.origin))
      .filter(staticAsset).map(url => url.href));
    if (![...assets].some(url => url.includes('/app/ronda-sin-conexion/'))) throw Error('offline-assets-unavailable');
    const queue = [...assets];
    async function next() {
      while (queue.length) {
        const url = new URL(queue.shift());
        if (validAsset(url, await cache.match(url.href))) continue;
        const asset = await fetch(url.href, options);
        if (!validAsset(url, asset)) throw Error('offline-asset-unavailable');
        await cache.put(url.href,asset);
      }
    }
    await Promise.all([next(),next(),next()]);
    const photoWorker = new URL('/worker-foto-v1.js', self.location.origin);
    const script = await fetch(photoWorker.href, options);
    if (!validAsset(photoWorker, script)) throw Error('offline-worker-unavailable');
    await cache.put(photoWorker.href,script);
    // The HTML is the commit point. Cap previous chunks without deleting the
    // last usable document during a partial download, abort or captive portal.
    await cache.put(SCREEN,response);
    for (const request of await cache.keys()) {
      if (staticAsset(new URL(request.url)) && !assets.has(request.url)) await cache.delete(request);
    }
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
}

async function prepareTiles(urls) {
  const cache = await caches.open(CACHE_TILES);
  const queue = urls.filter(url => typeof url === 'string' && RUTA_DE_TILE.test(url));
  async function next() {
    while (queue.length) {
      const url = queue.shift();
      try {
        if (await cache.match(url)) continue;
        const res = await fetch(url,{mode:'no-cors',credentials:'omit'});
        if (res.ok || res.type==='opaque') await cache.put(url,res);
      } catch { /* A missing tile must not delay the round. */ }
    }
  }
  await Promise.all([next(),next()]);
}

self.addEventListener('fetch', event => {
  const request=event.request;
  const url=new URL(request.url);
  // Mantener el envío en curso si se apaga la pantalla. No se guardan datos
  // de sesión ni imágenes en CacheStorage. IndexedDB espera el recibo de la API.
  if (request.method === 'POST' && url.origin === self.location.origin &&
      (/^\/api\/evidence\/(?:scans|events)\/[0-9a-f-]{36}\/photos$/i.test(url.pathname) ||
       /^\/api\/checklists\/patrols\/[0-9a-f-]{36}\/responses$/i.test(url.pathname))) {
    const upload = fetch(request);
    event.waitUntil(upload.then(() => undefined, () => undefined));
    event.respondWith(upload);
    return;
  }
  if (request.method!=='GET') return;
  if (staticAsset(url) || (url.origin===self.location.origin && url.pathname==='/worker-foto-v1.js')) {
    event.respondWith(offlineAsset(request).then(response => response ?? fetch(request)));
    return;
  }
  if (request.mode==='navigate' && url.origin===self.location.origin &&
      ['/', '/app/guardia', SCREEN].includes(url.pathname) &&
      (nativeApp(request.headers.get('user-agent')) || nativeApp(self.navigator.userAgent))) {
    event.respondWith((async () => {
      const page=await offlineAsset(SCREEN);
      if (page && url.pathname===SCREEN && url.search==='?reanudar=1') return page;
      // Android WebView strips its application UA from requests reissued by a
      // worker. Preserve the existing app signal on these same-origin navigations.
      const headers = new Headers(request.headers);
      headers.set('X-Requested-With','com.voxtilabs.sentrycore');
      const options = {headers,redirect:'manual'};
      if (url.pathname===SCREEN) return fetch(request,options);
      const fallback = () => page
        ? Response.redirect(new URL(SCREEN+'?reanudar=1',url).href)
        : Response.error();
      // A radio may stay connected to Wi-Fi while DNS or the gateway has stopped responding.
      // Mantener estrictamente por debajo de ESPERA_INICIAL_MS (8_000 ms) en webview-recovery.ts (0.3.11).
      const controller=new AbortController();
      const timer=setTimeout(()=>controller.abort(),5_500);
      try {
        const result = await fetch(request,{...options,signal:controller.signal});
        if (result.status >= 500 || result.status === 408 || result.status === 429) return fallback();
        return result;
      }
      catch { return fallback(); }
      finally { clearTimeout(timer); }
    })());
  } else if (request.destination==='image' && RUTA_DE_TILE.test(url.pathname)) {
    event.respondWith(caches.open(CACHE_TILES).then(async cache => {
      const existing=await cache.match(request);
      if (existing) return existing;
      const response=await fetch(request);
      if (response.ok || response.type==='opaque') await cache.put(request,response.clone()).catch(()=>{});
      return response;
    }));
  }
});

// Una cuota agotada o CacheStorage no disponible jamás deben impedir abrir con red.
async function offlineAsset(request) {
  try {
    const cache = await caches.open(CACHE_SCREEN);
    return await cache.match(request);
  } catch {
    return undefined;
  }
}
