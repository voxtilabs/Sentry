import { anuncioDeMarca, idGpsRevisable, revisarGps, textoDeAnuncio } from './guard-gps-context';
import { pedirApi } from './guard-outbox';
import type { RegistroPunto } from './guard-shift-state';

jest.mock('./guard-outbox', () => ({ pedirApi: jest.fn() }));
const solicitar = jest.mocked(pedirApi);
const ahora = Date.parse('2026-12-20T01:26:51.241Z');
const marca: RegistroPunto = {
  confirmado: true, metodo: 'nfc', clientScanId: 'local', scanId: 's',
  scannedAt: new Date(ahora).toISOString(), estado: 'con_anomalia', anomalias: ['fuera_de_radio_gps'],
};
const respuesta = (datos: object, status = 200) => Response.json(datos, { status });
const aislado = () => respuesta({ scanId: 's', isolatedJump: true });

it('solo ajusta el anuncio de la marca confirmada y conserva la instrucción de la foto', () => {
  const anuncio = anuncioDeMarca('Acceso registrado', '. Ahora fotografía el acceso.', marca.anomalias, marca);
  expect(textoDeAnuncio(anuncio, new Set(['s']))).toBe('Acceso registrado. Ahora fotografía el acceso.');
  expect(textoDeAnuncio(anuncio, new Set(['otra']))).toBe('Acceso registrado con observación. Ahora fotografía el acceso.');
  expect(idGpsRevisable({ ...marca, confirmado: false })).toBeUndefined();
  expect(idGpsRevisable({ ...marca, metodo: 'qr', gpsScanId: 's' })).toBeUndefined();
  expect(idGpsRevisable({ ...marca, metodo: undefined })).toBeUndefined();
  expect(idGpsRevisable({ ...marca, metodo: undefined, scanId: undefined, gpsScanId: 's' })).toBe('s');
  expect(idGpsRevisable({ ...marca, anomalias: [...marca.anomalias, 'fuera_de_turno'] })).toBeUndefined();
});

describe('contraste solo visual después del NFC', () => {
  const ventana = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const resolver = jest.fn();
  let cancelar: () => void;
  beforeEach(() => {
    Object.defineProperty(globalThis, 'window', { value: new EventTarget(), configurable: true });
    jest.useFakeTimers({ now: ahora });
    solicitar.mockReset();
    resolver.mockReset();
  });
  afterEach(() => {
    cancelar();
    jest.useRealTimers();
    if (ventana) Object.defineProperty(globalThis, 'window', ventana);
    else Reflect.deleteProperty(globalThis, 'window');
  });

  it('deja tiempo a la medición posterior y solo consulta una vez si coincide', async () => {
    solicitar.mockResolvedValueOnce(aislado());
    cancelar = revisarGps('/api', 'r', 's', ahora, resolver);
    await jest.advanceTimersByTimeAsync(16999);
    expect(solicitar).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(solicitar).toHaveBeenCalledWith('/api', '/guard/patrols/r/scans/s/gps-context', expect.any(Object));
    expect(resolver).toHaveBeenCalledWith(true);
    window.dispatchEvent(new Event('online'));
    await jest.advanceTimersByTimeAsync(60000);
    expect(solicitar).toHaveBeenCalledTimes(1);
  });

  it.each([
    { scanId: 's', isolatedJump: false }, { scanId: 'otra', isolatedJump: true },
    { scanId: 's', isolatedJump: 'true' }, {},
  ])('mantiene el aviso ante una respuesta no concluyente %j', async datos => {
    solicitar.mockResolvedValueOnce(respuesta(datos));
    cancelar = revisarGps('/api', 'r', 's', ahora - 25000, resolver);
    await jest.advanceTimersByTimeAsync(10);
    expect(resolver.mock.calls).toEqual([[false]]);
  });

  it('limita el tiempo de espera e ignora una respuesta tardía de una conexión anterior', async () => {
    let tarde!: (r: Response) => void;
    solicitar.mockReturnValueOnce(new Promise<Response>(resolve => { tarde = resolve; }))
      .mockResolvedValueOnce(aislado());
    cancelar = revisarGps('/api', 'r', 's', ahora, resolver);
    await jest.advanceTimersByTimeAsync(20000);
    expect(solicitar.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
    expect(resolver.mock.calls).toEqual([[false]]);
    window.dispatchEvent(new Event('online'));
    await jest.advanceTimersByTimeAsync(10);
    tarde(respuesta({ scanId: 's', isolatedJump: false }));
    await jest.advanceTimersByTimeAsync(60000);
    expect(resolver.mock.calls).toEqual([[false], [true]]);
    expect(solicitar).toHaveBeenCalledTimes(2);
  });

  it.each([200, 503])('acota el reintento por traza tardía o caída temporal con HTTP %s', async status => {
    solicitar.mockImplementation(async () => respuesta({ scanId: 's', waitingForTrack: true }, status));
    cancelar = revisarGps('/api', 'r', 's', ahora, resolver);
    await jest.advanceTimersByTimeAsync(100000);
    expect(resolver.mock.calls).toEqual([[false], [false]]);
    expect(solicitar).toHaveBeenCalledTimes(2);
  });

  it('al salir de la ronda cancela los temporizadores y el reintento al volver la señal', async () => {
    solicitar.mockRejectedValueOnce(new Error('sin red'));
    cancelar = revisarGps('/api', 'r', 's', ahora, resolver);
    await jest.advanceTimersByTimeAsync(17000);
    cancelar();
    window.dispatchEvent(new Event('online'));
    await jest.advanceTimersByTimeAsync(60000);
    expect(solicitar).toHaveBeenCalledTimes(1);
    expect(resolver.mock.calls).toEqual([[false]]);
  });
});
