import { webcrypto } from 'node:crypto';
import { pedirApi } from './guard-outbox';
import { deliverVisit, pendingAfterRefresh, withPendingExits, type PendingVisit } from './visits-delivery';

jest.mock('./guard-outbox', () => ({ pedirApi: jest.fn() }));
const request = jest.mocked(pedirApi);
const entry = { type: 'visit' as const, payload: { clientVisitId: 'client-a', expectedActorId: 'actor' } };
const exit = { type: 'visit-exit' as const, payload: { visitId: 'visit-a', exitedAt: '2026-12-16T12:30:00Z' } };
const bridge = { conexion: { enLinea: true }, soportaVisitas: true, encolarSync: jest.fn() };
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
const result = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

beforeAll(() => {
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { origin: 'https://portal.test' } } });
  if (!originalCrypto) Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto });
});
afterAll(() => {
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
  else Reflect.deleteProperty(globalThis, 'window');
  if (!originalCrypto) Reflect.deleteProperty(globalThis, 'crypto');
});
beforeEach(() => {
  request.mockReset();
  bridge.encolarSync.mockReset().mockResolvedValue(true);
});
afterEach(() => { jest.useRealTimers(); });

describe.each([entry, exit])('Entrega de $type', operation => {
  it('sin señal evita el POST y conserva la identidad y la hora en la cola nativa', async () => {
    await expect(deliverVisit('/api', operation, { ...bridge, conexion: { enLinea: false } })).resolves.toBe('queued');
    expect(request).not.toHaveBeenCalled();
    expect(bridge.encolarSync).toHaveBeenCalledWith({
      apiUrl: 'https://portal.test/api', portalOrigin: 'https://portal.test',
      operation: expect.objectContaining({ ...operation, clientId: operation.type === 'visit' ? 'client-a' : expect.any(String) }),
    });
  });

  it.each([401, 408, 429, 502, 503, 504])('con HTTP %i conserva la operación', async status => {
    request.mockResolvedValue(result(null, status));
    await expect(deliverVisit('/api', operation, bridge)).resolves.toBe('queued');
    expect(bridge.encolarSync).toHaveBeenCalledTimes(1);
  });

  it.each([400, 403, 409])('HTTP %i devuelve la causa sin encolar un rechazo', async status => {
    request.mockResolvedValue(result({ message: 'Revisar datos' }, status));
    await expect(deliverVisit('/api', operation, bridge)).rejects.toThrow('Revisar datos');
    expect(bridge.encolarSync).not.toHaveBeenCalled();
  });

  it('no confirma un 200 sin acuse válido', async () => {
    request.mockResolvedValue(result({ status: 'error' }));
    await expect(deliverVisit('/api', operation, bridge)).resolves.toBe('queued');
  });

  it('no afirma que guardó si fallan DNS y la cola cifrada', async () => {
    request.mockRejectedValue(new TypeError('DNS'));
    bridge.encolarSync.mockRejectedValue(new Error('Sin almacenamiento'));
    await expect(deliverVisit('/api', operation, bridge)).rejects.toThrow('Sin almacenamiento');
  });

  it('una espera de red vence y permite continuar', async () => {
    jest.useFakeTimers();
    request.mockImplementation((_url, _path, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('Timeout')));
    }));
    const response = deliverVisit('/api', operation, bridge);
    await jest.advanceTimersByTimeAsync(4_000);
    await expect(response).resolves.toBe('queued');
    expect(bridge.encolarSync).toHaveBeenCalledTimes(1);
  });

  it('acepta un reenvío ya registrado sin crear otra operación', async () => {
    request.mockResolvedValue(result({ id: 'visit-a', replay: true }));
    await expect(deliverVisit('/api', operation, bridge)).resolves.toBe('confirmed');
    expect(bridge.encolarSync).not.toHaveBeenCalled();
  });
});

it('una lista anterior al acuse no reabre salidas ni borra otros registros pendientes', () => {
  const open = { id: 'visit-a', clientVisitId: 'client-a', exitedAt: null };
  const pending: PendingVisit[] = [
    { kind: 'visit', clientVisitId: 'client-a' },
    { kind: 'exit', visitId: open.id, exitedAt: exit.payload.exitedAt },
    { kind: 'visit', clientVisitId: 'client-b' },
  ];
  expect(withPendingExits([open], pending)[0]?.exitedAt).toBe(exit.payload.exitedAt);
  expect(pendingAfterRefresh(pending, [open])).toEqual(pending.slice(1));
  const closed = { ...open, exitedAt: '2026-12-16T12:31:20Z' };
  expect(withPendingExits([closed], pending)[0]?.exitedAt).toBe(closed.exitedAt);
  expect(pendingAfterRefresh(pending, [closed])).toEqual(pending.slice(2));
});
