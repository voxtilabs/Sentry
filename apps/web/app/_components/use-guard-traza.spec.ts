import { useTrazaEnVivo } from './use-guard-traza';
import type { PuenteGuardia } from './use-guard-bridge';
import type { PuntoDeTrazaPayload } from '../_lib/bridge/protocol';

let mockDesmontar: (() => void) | undefined;
let mockIndice = 0;
const mockReferencias: Array<{current: unknown}> = [];
jest.mock('react', () => ({
  useRef: (initial: unknown) => mockReferencias[mockIndice++] ??= { current: initial },
  useEffect: (efecto: () => typeof mockDesmontar) => { mockDesmontar = efecto(); },
}));

const turno = () => new Promise(resolve => setImmediate(resolve));
const posicion = (n: number) => ({ recordedAt: new Date(n * 1000).toISOString(), latitude: 1, longitude: n });
const fetchAnterior = globalThis.fetch;
const conflicto = () => Response.json({ message: 'Solo se registra recorrido mientras la ronda está en curso' }, { status: 409 });

function entorno() {
  const ventana = Object.assign(new EventTarget(), { location: { origin: 'https://example.test' } });
  Object.defineProperty(globalThis, 'window', { value: ventana, configurable: true });
  const track = jest.fn<Promise<Response>, [string, RequestInit]>();
  const policy = jest.fn(async () => Response.json({ tracksLocation: true }));
  globalThis.fetch = jest.fn((url, init) => String(url).endsWith('/policy') ? policy() : track(String(url), init!));
  let emitir!: (p: PuntoDeTrazaPayload) => void;
  const baja = jest.fn();
  const puente = {
    soportaTraza: true, iniciarTraza: jest.fn(), detenerTraza: jest.fn(),
    alPuntoDeTraza: (fn: typeof emitir) => { emitir = fn; return baja; },
  };
  const Montar = (patrolId: string, activa = true) => {
    mockDesmontar?.();
    mockIndice = 0;
    useTrazaEnVivo({ puente: puente as unknown as PuenteGuardia, apiUrl: '/api', patrolId, activa });
    return turno();
  };
  return { puente, baja, policy, track, montar: Montar, punto: (n: number) => emitir(posicion(n)) };
}

afterEach(() => {
  mockDesmontar?.();
  jest.useRealTimers();
  mockDesmontar = undefined;
  mockReferencias.length = 0;
  globalThis.fetch = fetchAnterior;
  Reflect.deleteProperty(globalThis, 'window');
});

it('recupera la política tras un 503 sin depender del evento online', async () => {
  jest.useFakeTimers({ doNotFake: ['setImmediate'] });
  const { policy, puente, montar } = entorno();
  policy.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await montar('primera');
  expect(puente.iniciarTraza).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(2000);
  expect(puente.iniciarTraza).toHaveBeenCalledTimes(1);
  window.dispatchEvent(new Event('online'));
  await turno();
  expect(policy).toHaveBeenCalledTimes(3);
  expect(puente.iniciarTraza).toHaveBeenCalledTimes(1);
});

it('cancela el reintento al cerrar y no inicia un rastreo pendiente', async () => {
  jest.useFakeTimers({ doNotFake: ['setImmediate'] });
  const { policy, puente, montar } = entorno();
  policy.mockRejectedValueOnce(new Error('sin red'));
  await montar('ronda');
  await montar('ronda', false);
  await jest.advanceTimersByTimeAsync(60_000);
  expect(policy).toHaveBeenCalledTimes(1);
  expect(puente.iniciarTraza).not.toHaveBeenCalled();
});

it('detiene el receptor al revocar la política y no reintenta sin autorización', async () => {
  const { policy, puente, montar, punto, track } = entorno();
  await montar('ronda');
  policy.mockResolvedValueOnce(Response.json({ tracksLocation: false }));
  window.dispatchEvent(new Event('online'));
  await turno();
  punto(1);
  window.dispatchEvent(new Event('online'));
  await turno();
  expect(policy).toHaveBeenCalledTimes(2);
  expect(puente.detenerTraza).toHaveBeenCalledTimes(1);
  expect(track).not.toHaveBeenCalled();
});

it.each([401, 408, 429, 503])('un %s conserva y reenvía el lote al reconectar, incluso sin otro punto', async status => {
  const { montar, track, punto } = entorno();
  track.mockResolvedValueOnce(new Response(null, { status })).mockResolvedValue(Response.json({}));
  await montar('ronda');
  punto(1);
  await turno();
  window.dispatchEvent(new Event('online'));
  await turno();
  expect(track).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(track.mock.calls[1]![1].body))).toEqual({points:[posicion(1)]});
});

it('al cerrar desde supervisión detiene el GPS una sola vez y no revive al recuperar señal', async () => {
  const { puente, baja, track, policy, montar, punto } = entorno();
  track.mockResolvedValueOnce(conflicto());
  await montar('ronda');
  punto(1);
  await turno();
  window.dispatchEvent(new Event('online'));
  punto(2); // callback ya en tránsito al recibir la baja
  await turno();
  expect(track).toHaveBeenCalledTimes(1);
  expect(policy).toHaveBeenCalledTimes(1);
  expect(baja).toHaveBeenCalledTimes(1);
  expect(puente.detenerTraza).toHaveBeenCalledTimes(1);
  await montar('ronda', false);
  expect(puente.detenerTraza).toHaveBeenCalledTimes(1);
  await montar('ronda');
  expect(puente.iniciarTraza).toHaveBeenCalledTimes(2);
});

it('el 409 tardío de la ronda anterior no apaga el GPS ni mezcla posiciones con otra', async () => {
  const { puente, track, montar, punto } = entorno();
  let resolver!: (respuesta: Response) => void;
  track.mockImplementationOnce(() => new Promise(r => { resolver = r; })).mockResolvedValue(Response.json({}));
  await montar('primera');
  punto(1);
  await montar('segunda');
  punto(2);
  resolver(conflicto());
  await turno();
  expect(puente.detenerTraza).toHaveBeenCalledTimes(1);
  expect(track).toHaveBeenCalledTimes(2);
  expect(track.mock.calls[1]![0]).toBe('/api/geo/patrols/segunda/track');
  expect(JSON.parse(String(track.mock.calls[1]![1].body)).points).toEqual([posicion(2)]);
});

it('un 503 conserva los puntos y sigue enviando', async () => {
  const { puente, track, montar, punto } = entorno();
  track.mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValue(Response.json({}));
  await montar('ronda');
  punto(1);
  await turno();
  punto(2);
  await turno();
  expect(puente.detenerTraza).not.toHaveBeenCalled();
  expect(JSON.parse(String(track.mock.calls[1]![1].body)).points).toEqual([posicion(1), posicion(2)]);
});
