import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { cierreDeResumenPendiente, solicitarCierreResumen } from './guard-round-finish';
import { GuardShiftSummary } from './guard-shift-summary';
import { estadoInicial, registrarEscaneo } from './guard-shift-state';

// El proyecto ejecuta Jest sin navegador. Capturar los efectos del resumen
// permite repetir la secuencia montar, desmontar y montar del modo estricto.
const mockEfectos: Array<() => void | (() => void)> = [];
jest.mock('react', () => ({ ...jest.requireActual('react'), useEffect: (efecto: typeof mockEfectos[number]) => {
  mockEfectos.push(efecto);
} }));
jest.mock('./guard-checklist', () => ({ GuardChecklist: () => null }));
jest.mock('./guard-round-finish', () => ({
  ...jest.requireActual('./guard-round-finish'),
  cierreDeResumenPendiente: jest.fn(), solicitarCierreResumen: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('./guard-photo-store', () => ({ listarPendientes: async () => [] }));
jest.mock('./guard-tareas-modelo', () => ({ cargarEstadoTareas: () => ({ cola: [] }) }));

const anterior = Object.getOwnPropertyDescriptor(globalThis, 'window');
const puntos = [{ id: 'a', name: 'A', position: 1 }, { id: 'b', name: 'B', position: 2 }];
const estado = puntos.reduce((ronda, punto) => registrarEscaneo(ronda, {
  checkpointId: punto.id, clientScanId: punto.id, confirmado: true, anomalias: [], metodo: 'nfc', scannedAt: 'hora',
}), estadoInicial('ronda'));
const cierre = { confirmado: true, cerradaAt: 'hora', scanned: 2, expected: 2, faltantes: [], alertaEnviada: false };

beforeEach(() => {
  jest.clearAllMocks();
  mockEfectos.length = 0;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
});
afterEach(() => {
  if (anterior) Object.defineProperty(globalThis, 'window', anterior);
  else Reflect.deleteProperty(globalThis, 'window');
});

it.each([
  { pendiente: true, completa: true, envios: 1 },
  { pendiente: false, completa: true, envios: 0 },
  { pendiente: true, completa: false, envios: 0 },
])('al reabrir el resumen solo recupera una solicitud completa y vigente (%j)', async ({ pendiente, completa, envios }) => {
  jest.mocked(cierreDeResumenPendiente).mockReturnValue(pendiente);
  const datos = { ...estado, cierre: completa ? cierre : { ...cierre, scanned: 1, faltantes: ['b'] } };
  renderToStaticMarkup(createElement(GuardShiftSummary, {
    apiUrl: '/api', estado: datos, puntos, recoveryScope: 'alcance', onVolver: jest.fn(),
  }));
  const montar = () => mockEfectos.map(efecto => efecto());
  const desmontar = (efectos: ReturnType<typeof montar>) => efectos.forEach(limpiar => limpiar?.());
  desmontar(montar());
  const segundo = montar();
  await new Promise(resolve => setImmediate(resolve));
  expect(solicitarCierreResumen).toHaveBeenCalledTimes(envios);
  if (envios) expect(solicitarCierreResumen).toHaveBeenCalledWith(expect.objectContaining({
    reanudar: true, estado: datos, recoveryScope: 'alcance',
  }));
  desmontar(segundo);
});
