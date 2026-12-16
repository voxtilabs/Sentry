import { armarSobre } from './protocol';
import { crearClientePuente } from './web-client';

it('recibe una etiqueta leída antes del límite aunque el shell todavía deba preparar la marca', async () => {
  jest.useFakeTimers();
  let recibir: (json: string) => void = () => undefined;
  const enviar = jest.fn();
  Object.defineProperty(globalThis, '__sentrycorePuente', {
    configurable: true,
    value: {
      protocolo: 'sentrycore.bridge',
      suscribir: (fn: typeof recibir) => { recibir = fn; return () => undefined; },
      enviar,
    },
  });
  try {
    const cliente = crearClientePuente();
    const lectura = cliente.escanearNfc();
    const { id } = JSON.parse(enviar.mock.calls[0]![0]);

    jest.advanceTimersByTime(68_000);
    recibir(JSON.stringify(armarSobre('nfc.scan.result', {
      uid: '04010203040506', scannedAt: '2026-12-15T20:00:00Z', tech: 'nfc',
    }, { replyTo: id })));
    await expect(lectura).resolves.toMatchObject({ uid: '04010203040506' });
  } finally {
    Reflect.deleteProperty(globalThis, '__sentrycorePuente');
    jest.useRealTimers();
  }
});
