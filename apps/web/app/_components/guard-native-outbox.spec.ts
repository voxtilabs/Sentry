import { reflejarEnColaNativa } from './guard-native-outbox';
import { crearClientePuente } from '../_lib/bridge/web-client';

jest.mock('../_lib/bridge/web-client', () => ({ crearClientePuente: jest.fn() }));

it('reintenta la conexión si Android no estaba listo al encolar la primera marca', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { origin: 'https://portal.test' } } });
  const conectar = jest.fn().mockResolvedValueOnce({ clase: 'sin-puente' })
    .mockResolvedValue({ clase: 'listo', info: { protocolo: { minor: 6 } } });
  const encolarSync = jest.fn().mockResolvedValue(true);
  (crearClientePuente as jest.Mock).mockReturnValue({ conectar, encolarSync, desconectar: jest.fn() });
  try {
    const op = { type: 'scan' as const, clientId: 'test', payload: {}, queuedAt: new Date().toISOString() };
    expect(await reflejarEnColaNativa('/api', op)).toBe(false);
    expect(await reflejarEnColaNativa('/api', op)).toBe(true);
    expect(encolarSync).toHaveBeenCalledTimes(1);
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});
