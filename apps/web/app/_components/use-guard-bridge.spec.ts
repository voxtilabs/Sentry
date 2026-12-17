import { armarSobre, type MensajePortal, type MensajeShell } from '../_lib/bridge/protocol';
import { useGuardBridge } from './use-guard-bridge';

// Jest corre sin DOM. Conservamos el estado del hook entre consultas y montamos
// sus efectos una vez. El cliente, suscripciones y mensajes del puente son reales.
const mockEstados: unknown[] = [];
const mockLimpiezas: Array<() => void> = [];
let mockIndice = 0;
let mockMontado = false;
jest.mock('react', () => ({
  useState: (inicial: unknown) => {
    const indice = mockIndice++;
    if (!mockMontado) mockEstados[indice] = typeof inicial === 'function' ? inicial() : inicial;
    return [mockEstados[indice], (valor: unknown) => {
      mockEstados[indice] = typeof valor === 'function' ? valor(mockEstados[indice]) : valor;
    }];
  },
  useCallback: (fn: unknown) => fn,
  useEffect: (efecto: () => void | (() => void)) => {
    if (mockMontado) return;
    const limpiar = efecto();
    if (limpiar) mockLimpiezas.push(limpiar);
  },
}));
jest.mock('./guard-connectivity', () => ({ observarConexion: () => undefined }));

const originales = ['window', 'document', 'navigator', '__sentrycorePuente'].map(
  clave => [clave, Object.getOwnPropertyDescriptor(globalThis, clave)] as const,
);
const turno = () => new Promise(resolve => setImmediate(resolve));
function desmontar() {
  mockLimpiezas.splice(0).forEach(limpiar => limpiar());
}
afterEach(() => {
  desmontar();
  mockMontado = false;
  mockEstados.length = 0;
  for (const [clave, descriptor] of originales) {
    if (descriptor) Object.defineProperty(globalThis, clave, descriptor);
    else Reflect.deleteProperty(globalThis, clave);
  }
  jest.useRealTimers();
});

function entorno(modo: 'seguro' | 'anterior' | 'navegador' = 'seguro') {
  jest.useFakeTimers({ doNotFake: ['setImmediate'] });
  const ventana = Object.assign(new EventTarget(), { location: { origin: 'https://example.test' } });
  const pagina = Object.assign(new EventTarget(), { visibilityState: 'visible', hidden: false });
  Object.defineProperties(globalThis, {
    window: { configurable: true, value: ventana },
    document: { configurable: true, value: pagina },
    navigator: { configurable: true, value: { onLine: false } },
  });
  const enviados: MensajePortal[] = [];
  const pedidos = (tipo: MensajePortal['type']) => enviados.filter(m => m.type === tipo);
  let recibir!: (json: string) => void;
  const baja = jest.fn();
  const inyectar = () => {
    const puente = {
      protocolo: 'sentrycore.bridge',
      reconsultaNfcSegura: modo === 'seguro',
      suscribir: (fn: typeof recibir) => { recibir = fn; return baja; },
      enviar: (json: string) => enviados.push(JSON.parse(json)),
    };
    Object.assign(ventana, { __sentrycorePuente: puente });
    Object.defineProperty(globalThis, '__sentrycorePuente', { configurable: true, value: puente });
    ventana.dispatchEvent(new Event('sentrycore:puente:listo'));
  };
  if (modo !== 'navegador') inyectar();
  const emitir = (tipo: MensajeShell['type'], datos: unknown, id?: string) =>
    recibir(JSON.stringify(armarSobre(tipo, datos, { replyTo: id })));
  const listo = async (tieneNfc: boolean, nfcActivado = tieneNfc) => {
    emitir('ready', {
      protocolo: { major: 1, minor: 6 }, majorsSoportados: [1], app: { version: '0.3.10' },
      dispositivo: { tieneNfc, nfcActivado, tieneCamara: true, nivelApiAndroid: 35 },
    }, pedidos('hello').at(-1)!.id);
    await turno();
  };
  const ConsultarPuente = () => {
    mockIndice = 0;
    const puente = useGuardBridge('/api');
    mockMontado = true;
    return puente;
  };
  ConsultarPuente();
  return { estado: ConsultarPuente, enviados, pedidos, emitir, listo, pagina, baja, inyectar };
}

it('recupera el NFC sin señal y conserva la cámara, los permisos y la suscripción de GPS', async () => {
  const { estado, pedidos, emitir, listo, baja } = entorno();
  await listo(false);
  expect(estado()).toMatchObject({ fase: 'listo', sinAntenaNfc: true, puedeEscanearQr: true });
  const punto = jest.fn();
  estado().alPuntoDeTraza(punto);
  const lectura = estado().escanearQr('Punto');
  await jest.advanceTimersByTimeAsync(2_000);
  expect(pedidos('hello')).toHaveLength(2);
  emitir('track.point', { recordedAt: new Date().toISOString(), latitude: 0, longitude: 1 });
  await listo(true);
  expect(estado()).toMatchObject({ fase: 'listo', sinAntenaNfc: false, puedeEscanear: true, puedeEscanearQr: true });
  expect(punto).toHaveBeenCalledTimes(1);
  expect(baja).not.toHaveBeenCalled();
  expect(pedidos('permission.query')).toHaveLength(1);
  expect(pedidos('permission.request')).toHaveLength(0);
  expect(pedidos('connectivity.query')).toHaveLength(1);
  emitir('qr.scan.result', { uid: 'VXQ-ABCDEFGH', tech: 'qr', scannedAt: new Date().toISOString() },
    pedidos('qr.scan.start')[0]!.id);
  await expect(lectura).resolves.toMatchObject({ uid: 'VXQ-ABCDEFGH' });
  window.dispatchEvent(new Event('focus'));
  await jest.advanceTimersByTimeAsync(60_000);
  expect(pedidos('hello')).toHaveLength(2);
});

it('acota los saludos sin respuesta y vuelve a probar al recuperar el primer plano', async () => {
  const { estado, pedidos, pagina, listo, baja } = entorno();
  await jest.advanceTimersByTimeAsync(120_000);
  expect(pedidos('hello')).toHaveLength(3);
  expect(estado().fase).toBe('sin-puente');
  expect(estado().aviso).not.toMatch(/ciérrala/i);
  pagina.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('focus'));
  expect(pedidos('hello')).toHaveLength(4);
  await listo(true, false);
  expect(estado().puedeEscanear).toBe(true);
  expect(estado().aviso).toMatch(/apagado/);
  expect(baja).not.toHaveBeenCalled();
});

it('ignora un saludo vencido y registra una sola firma al recuperar el NFC', async () => {
  const { estado, pedidos, emitir, listo } = entorno();
  Object.assign(navigator, { onLine: true });
  const primero = pedidos('hello')[0]!.id;
  await jest.advanceTimersByTimeAsync(12_000);
  expect(pedidos('hello')).toHaveLength(2);
  await listo(false);
  expect(estado().aviso).toMatch(/verificando/i);
  emitir('ready', {
    protocolo: { major: 1, minor: 6 }, majorsSoportados: [1], app: { version: '0.3.10' },
    dispositivo: { tieneNfc: true, nfcActivado: true, tieneCamara: true, nivelApiAndroid: 35 },
  }, primero);
  await turno();
  expect(estado().puedeEscanear).toBe(false);
  await jest.advanceTimersByTimeAsync(8_000);
  await listo(true);
  expect(estado().puedeEscanear).toBe(true);
  expect(estado().aviso).toBeUndefined();
  expect(pedidos('device.signature.register')).toHaveLength(1);
  expect(pedidos('permission.query')).toHaveLength(1);
});

it('si una reconsulta no responde conserva QR y permite recuperar NFC al volver', async () => {
  const { estado, pedidos, pagina, listo } = entorno();
  await listo(false);
  await jest.advanceTimersByTimeAsync(12_000);
  expect(pedidos('hello')).toHaveLength(2);
  expect(estado()).toMatchObject({ fase: 'listo', puedeEscanear: false, puedeEscanearQr: true });
  await jest.advanceTimersByTimeAsync(8_000);
  await listo(false);
  await jest.advanceTimersByTimeAsync(60_000);
  expect(pedidos('hello')).toHaveLength(3);
  expect(estado().aviso).toBeUndefined();
  pagina.dispatchEvent(new Event('visibilitychange'));
  expect(pedidos('hello')).toHaveLength(4);
  await listo(true);
  expect(estado().puedeEscanear).toBe(true);
});

it('omite la consulta en segundo plano y cancela los reintentos al desmontar', async () => {
  const { pedidos, listo, pagina, baja } = entorno();
  await listo(false);
  pagina.hidden = true;
  pagina.visibilityState = 'hidden';
  await jest.advanceTimersByTimeAsync(30_000);
  expect(pedidos('hello')).toHaveLength(1);
  pagina.hidden = false;
  pagina.visibilityState = 'visible';
  pagina.dispatchEvent(new Event('visibilitychange'));
  expect(pedidos('hello')).toHaveLength(2);
  await listo(false);
  desmontar();
  window.dispatchEvent(new Event('focus'));
  await jest.advanceTimersByTimeAsync(60_000);
  expect(pedidos('hello')).toHaveLength(2);
  expect(baja).toHaveBeenCalledTimes(1);
});

it('en una app anterior solo hace los dos intentos previos a activar el QR', async () => {
  const { estado, pedidos, listo, pagina } = entorno('anterior');
  await listo(false);
  expect(estado().fase).toBe('conectando');
  await listo(false);
  expect(estado()).toMatchObject({ fase: 'listo', puedeEscanear: false, puedeEscanearQr: true });
  pagina.dispatchEvent(new Event('visibilitychange'));
  await jest.advanceTimersByTimeAsync(60_000);
  expect(pedidos('hello')).toHaveLength(2);
});

it('sin puente espera una inyección tardía y detiene los reintentos ante una incompatibilidad', async () => {
  const { estado, enviados, pedidos, emitir, inyectar } = entorno('navegador');
  await jest.advanceTimersByTimeAsync(60_000);
  expect(estado().fase).toBe('sin-puente');
  expect(enviados).toHaveLength(0);
  inyectar();
  expect(pedidos('hello')).toHaveLength(1);
  emitir('incompatible', { motivo: 'app-antigua', mensaje: 'Actualiza la app' }, enviados[0]!.id);
  await turno();
  window.dispatchEvent(new Event('focus'));
  await jest.advanceTimersByTimeAsync(60_000);
  expect(estado()).toMatchObject({ fase: 'incompatible', aviso: 'Actualiza la app' });
  expect(enviados).toHaveLength(1);
});
