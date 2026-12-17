import { ensureFreshSession, restoreSessionFromCookies, withSessionChange } from './use-session-refresh';

const claves = ['window', 'navigator', 'fetch'];
const original = new Map(claves.map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const));
const almacenamiento = new Map<string, string>();
const api = jest.fn();
const renovar = 'sentrycore.session.refresh_lock';
let ultimo: Promise<unknown>;
const solicitar = jest.fn((_nombre: string, _opciones: object, accion: () => Promise<unknown>) => {
  const trabajo = ultimo.then(accion, accion);
  ultimo = trabajo;
  return trabajo;
});
function instalar(nombre: string, valor: unknown) {
  Object.defineProperty(globalThis, nombre, { configurable: true, value: valor });
}

beforeEach(() => {
  jest.useFakeTimers();
  almacenamiento.clear();
  api.mockReset();
  ultimo = Promise.resolve();
  solicitar.mockClear();
  instalar('window', {
    setTimeout, localStorage: {
      getItem: (k: string) => almacenamiento.get(k) ?? null,
      setItem: (k: string, v: string) => almacenamiento.set(k, v),
    },
  });
  instalar('navigator', { userAgent: 'Android SentryCoreAndroid/0.3.10', locks: { request: solicitar } });
  instalar('fetch', api);
});

afterEach(() => {
  jest.useRealTimers();
  for (const [k, anterior] of original) {
    if (anterior) Object.defineProperty(globalThis, k, anterior);
    else Reflect.deleteProperty(globalThis, k);
  }
});

it('la app no hereda los 15 segundos de un candado del documento destruido', async () => {
  almacenamiento.set(renovar, 'destruido:' + (Date.now() + 15_000));
  api.mockResolvedValue(Response.json({ user: { role: 'GUARDIA' } }));
  const recuperar = restoreSessionFromCookies('/api');
  await jest.advanceTimersByTimeAsync(150);
  expect(api).toHaveBeenCalledTimes(1);
  expect(await recuperar).toBe('GUARDIA');
  expect(solicitar).toHaveBeenCalledTimes(1);
});

it('espera al cambio de sesión vivo y agrupa dos renovaciones simultáneas', async () => {
  let liberar!: () => void;
  const enCurso = new Promise<void>(ok => { liberar = ok; });
  const cambio = withSessionChange(() => enCurso);
  api.mockImplementation(async () => Response.json({ expiresIn: 900 }));
  const renovaciones = [ensureFreshSession('/api'), ensureFreshSession('/api')];
  await jest.advanceTimersByTimeAsync(300);
  expect(api).not.toHaveBeenCalled();
  liberar();
  await jest.advanceTimersByTimeAsync(400);
  await cambio;
  expect(await Promise.all(renovaciones)).toEqual([true, true]);
  expect(api).toHaveBeenCalledTimes(1);
  expect(api).toHaveBeenCalledWith('/api/auth/refresh', expect.objectContaining({ method: 'POST' }));
});

it('en WebView antiguo con reloj corregido ignora vencimientos imposibles y libera tras error', async () => {
  instalar('navigator', { userAgent: 'Android SentryCoreAndroid/0.3.8' });
  almacenamiento.set(renovar, 'otro:' + (Date.now() + 3600_000));
  api.mockResolvedValue(Response.json({}, { status: 503 }));
  const fallo = restoreSessionFromCookies('/api').catch(() => 'temporal');
  await jest.advanceTimersByTimeAsync(150);
  expect(api).toHaveBeenCalledTimes(1);
  expect(await fallo).toBe('temporal');
  expect(almacenamiento.get(renovar)).toBe('');
});
