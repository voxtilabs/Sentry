import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

const source = readFileSync(join(__dirname, '../../public/sw-tiles.js'), 'utf8');
const origin = 'https://portal.example';

function navigation(url: string, userAgent: string, cached: boolean, status=200, broken=false) {
  const handlers = new Map<string, (event: unknown) => void>();
  const fetch = jest.fn().mockResolvedValue({ ok: status===200, status });
  const respondWith = jest.fn();
  runInNewContext(source, {
    self: {
      location: { origin }, navigator: { userAgent },
      addEventListener: (type: string, handler: (event: unknown) => void) => handlers.set(type, handler),
    },
    caches: { open: async () => {
      if(broken) throw new Error('cuota agotada');
      return { match: async () => cached };
    } },
    fetch, URL, Headers, Response, AbortController, setTimeout, clearTimeout,
  });
  handlers.get('fetch')!({
    request: { method: 'GET', mode: 'navigate', url, headers: new Headers({ 'User-Agent': userAgent }) },
    respondWith,
  });
  return { fetch, response: respondWith.mock.calls[0]?.[0] };
}

describe('navegación del guardia a través del service worker', () => {
  const android='SentryCoreAndroid/0.3.10';
  it.each([408,429,500,502,503,504])('respalda el arranque ante un %s sin exponer una página de error', async status=>{
    const result=await navigation(origin+'/',android,true,status).response;
    expect(result.headers.get('location')).toBe(origin+'/ronda-sin-conexion?reanudar=1');
  });
  it.each([401,403,404])('un %s definitivo no habilita una sesión local',async status=>{
    const result=await navigation(origin+'/app/guardia',android,true,status).response;
    expect(result.status).toBe(status);
  });
  it('mantiene la navegación con conexión aunque el almacenamiento no se pueda abrir',async()=>{
    const attempt=navigation(origin+'/',android,true,200,true);
    expect((await attempt.response).ok).toBe(true);
    expect(attempt.fetch).toHaveBeenCalledTimes(1);
  });
  it('sin caché y con gateway caído devuelve el control al recuperador de Android', async()=>{
    const result=await navigation(origin+'/',android,false,503).response;
    expect(result.type).toBe('error');
  });
  it.each([true, false])('conserva el indicador de Android al abrir un documento (caché %s)', async cached => {
    const attempt = navigation(origin + '/app/guardia', 'Mozilla/5.0 SentryCoreAndroid/0.3.7', cached);
    await attempt.response;
    const options = attempt.fetch.mock.calls[0]?.[1];
    expect(options?.headers?.get('X-Requested-With')).toBe('com.voxtilabs.sentrycore');
    expect(options.redirect).toBe('manual');
  });

  it.each([
    [origin + '/app/guardia', 'Mozilla/5.0 Chrome/157'],
    ['https://other.example/app/guardia', 'SentryCoreAndroid/0.3.7'],
    [origin + '/api/auth/session', 'SentryCoreAndroid/0.3.7'],
  ])('deja pasar el navegador, otros orígenes y la API (%s)', (url, agent) => {
    expect(navigation(url, agent, true).response).toBeUndefined();
  });

  it('no aborta respuestas lentas de 5 s y cae al respaldo tras 5,5 s (por debajo de los 8 s de Android)', async () => {
    jest.useFakeTimers();
    try {
      const slowFetch = jest.fn((_req: unknown, init?: { signal?: AbortSignal }) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve({ ok: true, status: 200 }), 5_000);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new Error('aborted'));
        });
      }));
      const handlers = new Map<string, (event: unknown) => void>();
      const respondWith = jest.fn();
      runInNewContext(source, {
        self: {
          location: { origin }, navigator: { userAgent: android },
          addEventListener: (type: string, handler: (event: unknown) => void) => handlers.set(type, handler),
        },
        caches: { open: async () => ({ match: async () => true }) },
        fetch: slowFetch, URL, Headers, Response, AbortController, setTimeout, clearTimeout,
      });
      handlers.get('fetch')!({
        request: { method: 'GET', mode: 'navigate', url: origin + '/app/guardia', headers: new Headers({ 'User-Agent': android }) },
        respondWith,
      });
      await jest.advanceTimersByTimeAsync(5_000);
      expect(await respondWith.mock.calls[0][0]).toMatchObject({ ok: true, status: 200 });

      const hangFetch = jest.fn((_req: unknown, init?: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      }));
      const hangHandlers = new Map<string, (event: unknown) => void>();
      const hangRespondWith = jest.fn();
      runInNewContext(source, {
        self: {
          location: { origin }, navigator: { userAgent: android },
          addEventListener: (type: string, handler: (event: unknown) => void) => hangHandlers.set(type, handler),
        },
        caches: { open: async () => ({ match: async () => true }) },
        fetch: hangFetch, URL, Headers, Response, AbortController, setTimeout, clearTimeout,
      });
      hangHandlers.get('fetch')!({
        request: { method: 'GET', mode: 'navigate', url: origin + '/app/guardia', headers: new Headers({ 'User-Agent': android }) },
        respondWith: hangRespondWith,
      });
      await jest.advanceTimersByTimeAsync(5_500);
      const fallback = await hangRespondWith.mock.calls[0][0];
      expect(fallback.headers.get('location')).toBe(origin + '/ronda-sin-conexion?reanudar=1');
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('evidencia ya iniciada al mandar la app al fondo', () => {
  function post(path: string, ok = true) {
    const handlers = new Map<string, (event: unknown) => void>();
    const respondWith = jest.fn(), waitUntil = jest.fn(), open = jest.fn();
    const fetch = jest.fn(async () => {
      if (!ok) throw Error('corte de red');
      return { status: 201 };
    });
    runInNewContext(source, {
      self: { location: { origin }, addEventListener: (type: string, handler: (e:unknown)=>void) => handlers.set(type, handler) },
      caches: { open }, fetch, URL,
    });
    handlers.get('fetch')!({ request: { url: new URL(path, origin).href, method: 'POST' }, waitUntil, respondWith });
    return { respondWith, waitUntil, open, fetch };
  }
  const id = 'a0000000-0000-4000-8000-000000000004';
  it.each([
    '/api/evidence/scans/' + id + '/photos', '/api/evidence/events/' + id + '/photos',
    '/api/checklists/patrols/' + id + '/responses',
  ])('conserva una sola solicitud y pasa el acuse sin guardarlo (%s)', async path => {
    const envio = post(path);
    expect(envio.waitUntil).toHaveBeenCalledTimes(1);
    expect(envio.respondWith).toHaveBeenCalledTimes(1);
    await expect(envio.respondWith.mock.calls[0][0]).resolves.toMatchObject({status: 201});
    await envio.waitUntil.mock.calls[0][0];
    expect(envio.fetch).toHaveBeenCalledTimes(1);
    expect(envio.open).not.toHaveBeenCalled();
  });
  it('no inventa un acuse ni reenvía si se pierde la conexión', async () => {
    const envio = post('/api/checklists/patrols/' + id + '/responses', false);
    expect(envio.respondWith).toHaveBeenCalledTimes(1);
    await expect(envio.respondWith.mock.calls[0][0]).rejects.toThrow('corte de red');
    await envio.waitUntil.mock.calls[0][0];
    expect(envio.fetch).toHaveBeenCalledTimes(1);
    expect(envio.open).not.toHaveBeenCalled();
  });
  it.each(['/api/auth/login','https://other.example/api/evidence/scans/' + id + '/photos','/api/evidence/scans/bad/photos'])('no intercepta %s', path => {
    const envio = post(path);
    expect(envio.respondWith).not.toHaveBeenCalled();
    expect(envio.fetch).not.toHaveBeenCalled();
  });
});
