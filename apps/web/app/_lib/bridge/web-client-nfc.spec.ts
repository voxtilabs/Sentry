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

it.each([true, false])('dirige cada cancelación a su propio intento, soporte nativo por id %s', async cancelacionNfcPorId => {
  const enviar = jest.fn();
  Object.defineProperty(globalThis, '__sentrycorePuente', {
    configurable: true,
    value: {
      protocolo: 'sentrycore.bridge',
      suscribir: () => () => undefined,
      enviar,
      cancelacionNfcPorId,
    },
  });
  try {
    const anterior = crearClientePuente();
    const nuevo = crearClientePuente();
    const lectura = anterior.escanearNfc();
    const { id } = JSON.parse(enviar.mock.calls[0]![0]);
    nuevo.cancelarEscaneo();
    expect(enviar).toHaveBeenCalledTimes(1);
    anterior.cancelarEscaneo();
    expect(JSON.parse(enviar.mock.calls[1]![0])).toMatchObject({ type: 'nfc.scan.cancel', replyTo: id });
    anterior.desconectar();
    await expect(lectura).rejects.toThrow('puente-cerrado');
    expect(enviar).toHaveBeenCalledTimes(cancelacionNfcPorId ? 3 : 2);
    if (cancelacionNfcPorId) expect(JSON.parse(enviar.mock.calls[2]![0]).replyTo).toBe(id);
    nuevo.desconectar();
  } finally {
    Reflect.deleteProperty(globalThis, '__sentrycorePuente');
  }
});
