import { cancelarCierreResumen, cierreDeResumenEnCurso, cierreDeResumenPendiente,
  solicitarCierreResumen } from './guard-round-finish';
import { estadoCola, esSesionDeCola, hayEscaneosPendientes, suscribirCola, type EstadoCola } from './guard-outbox';
import { hayConexion } from './guard-connectivity';
import { estadoInicial, registrarEscaneo, type EstadoRonda } from './guard-shift-state';

jest.mock('./guard-outbox', () => ({
  estadoCola: jest.fn(), esSesionDeCola: jest.fn(), hayEscaneosPendientes: jest.fn(), suscribirCola: jest.fn(),
  esperarEscaneosDeRonda: jest.fn(), sincronizar: jest.fn(),
}));
jest.mock('./guard-connectivity', () => ({ hayConexion: jest.fn() }));
jest.mock('./guard-tareas-modelo', () => ({ modificarEstadoTareas: jest.fn() }));

const ventana = Object.getOwnPropertyDescriptor(globalThis, 'window');
const turno = () => new Promise(resolve => setImmediate(resolve));
const scope = '10000000-0000-4000-8000-000000000090:10000000-0000-4000-8000-000000000091';
const puntos = [{ id: 'a', name: 'A', position: 1 }, { id: 'b', name: 'B', position: 2, isClosingPoint: true }];
const completa: EstadoRonda = {
  ...puntos.reduce((actual, punto) => registrarEscaneo(actual, { checkpointId: punto.id, clientScanId: 'marca-' + punto.id,
    anomalias: [], confirmado: punto.id === 'a', scannedAt: 'hora', metodo: 'nfc' }), estadoInicial('ronda')),
  cierre: { clientScanId: 'marca-b', confirmado: false, cerradaAt: 'hora', scanned: 2, expected: 2, faltantes: [], alertaEnviada: false },
};
let controller: AbortController;
let oyente: ((estado: EstadoCola) => void) | undefined;
const vacia: EstadoCola = { pendientes: 0, rechazadas: [], sincronizando: false };
const respuesta = () => Response.json({ id: 'ronda', status: 'completada' });
const validacion = () => Response.json({ patrolId: 'ronda', patrolStatus: 'completada' });
const memoria = new Map<string, string>();
const iniciar = (estado = completa, reanudar = false, recoveryScope = scope) => {
  const navegar = jest.fn(), alEsperar = jest.fn();
  const pedir = jest.fn(async (_api: string, ruta: string) =>
    ruta.includes('template?') ? validacion() : respuesta());
  const solicitud = { apiUrl: '/api', estado, puntos, recoveryScope, signal: controller.signal, navegar, alEsperar, reanudar };
  const fin = solicitarCierreResumen(solicitud, pedir);
  return { fin, pedir, navegar, alEsperar };
};
beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['setImmediate'] });
  jest.clearAllMocks();
  controller = new AbortController();
  memoria.clear();
  Object.defineProperty(globalThis, 'window', { value: Object.assign(new EventTarget(), {
    localStorage: { getItem: (key: string) => memoria.get(key) ?? null,
      setItem: (key: string, value: string) => memoria.set(key, value), removeItem: (key: string) => memoria.delete(key) },
  }), configurable: true });
  jest.mocked(hayConexion).mockReturnValue(true);
  jest.mocked(hayEscaneosPendientes).mockReturnValue(false);
  jest.mocked(esSesionDeCola).mockReturnValue(true);
  jest.mocked(estadoCola).mockReturnValue(vacia);
  jest.mocked(suscribirCola).mockImplementation(fn => { oyente = fn; fn(estadoCola()); return () => { oyente = undefined; }; });
});
afterEach(() => {
  controller.abort();
  jest.useRealTimers();
  if (ventana) Object.defineProperty(globalThis, 'window', ventana);
  else Reflect.deleteProperty(globalThis, 'window');
});

it('sin pulsar TÉRMINO DE RONDA no hay intención de cierre que recuperar', () => {
  expect(cierreDeResumenEnCurso('ronda', 'sesión')).toBe(false);
  expect(cierreDeResumenEnCurso()).toBe(false);
});

it('retoma 2/2 sin pedir otro toque al recibir el acuse después de una desconexión', async () => {
  jest.mocked(hayEscaneosPendientes).mockReturnValue(true);
  jest.mocked(hayConexion).mockReturnValue(false);
  const { fin, pedir, navegar, alEsperar } = iniciar();
  await turno();
  expect(cierreDeResumenEnCurso('ronda', scope)).toBe(true);
  expect(cierreDeResumenEnCurso('otra', scope)).toBe(false);
  expect(cierreDeResumenEnCurso('ronda', 'relevo')).toBe(false);
  expect(alEsperar).toHaveBeenCalled();
  expect(pedir).not.toHaveBeenCalled();
  jest.mocked(hayConexion).mockReturnValue(true);
  window.dispatchEvent(new Event('online'));
  await turno();
  expect(pedir).not.toHaveBeenCalled();
  jest.mocked(hayEscaneosPendientes).mockReturnValue(false);
  oyente?.(vacia);
  window.dispatchEvent(new Event('online'));
  await fin;
  expect(pedir.mock.calls.map(call => call[1])).toEqual([
    '/checklists/patrols/ronda/template?includeScanIds=true', '/guard/patrols/ronda/finish-early',
  ]);
  expect(navegar).toHaveBeenCalledTimes(1);
  expect(cierreDeResumenEnCurso('ronda', scope)).toBe(false);
  expect(oyente).toBeUndefined();
});

it('volver a la ronda cancela el cierre antes de que aparezca el acuse', async () => {
  jest.mocked(hayEscaneosPendientes).mockReturnValue(true);
  const { fin, pedir, navegar } = iniciar();
  await turno();
  controller.abort();
  jest.mocked(hayEscaneosPendientes).mockReturnValue(false);
  oyente?.(vacia);
  window.dispatchEvent(new Event('online'));
  await fin;
  expect(cierreDeResumenEnCurso('ronda', scope)).toBe(false);
  expect(pedir).not.toHaveBeenCalled();
  expect(navegar).not.toHaveBeenCalled();
  expect(oyente).toBeUndefined();
});

it('no cierra si el punto pendiente fue rechazado mientras esperaba', async () => {
  jest.mocked(hayEscaneosPendientes).mockReturnValue(true);
  const { fin, pedir, navegar } = iniciar();
  await turno();
  const conRechazo: EstadoCola = { ...vacia, rechazadas: [{
    type: 'scan', patrolId: 'ronda', clientId: 'marca-b', motivo: 'Etiqueta incorrecta',
    queuedAt: 'hora', estado: 'rechazada', intentos: 1, payload: {},
  }] };
  jest.mocked(estadoCola).mockReturnValue(conRechazo);
  jest.mocked(hayEscaneosPendientes).mockReturnValue(false);
  oyente?.(conRechazo);
  await expect(fin).rejects.toThrow('Etiqueta incorrecta');
  expect(memoria.size).toBe(0);
  window.dispatchEvent(new Event('online'));
  expect(pedir).not.toHaveBeenCalled();
  expect(navegar).not.toHaveBeenCalled();
});

it('un relevo durante la consulta impide el POST', async () => {
  const { fin, pedir, navegar } = iniciar();
  pedir.mockImplementationOnce(async () => {
    jest.mocked(esSesionDeCola).mockReturnValue(false);
    return validacion();
  });
  await expect(fin).rejects.toThrow(/sesión/);
  expect(pedir).toHaveBeenCalledTimes(1);
  expect(navegar).not.toHaveBeenCalled();
});

it('una cookie del relevo detiene la espera incluso antes de actualizar la pantalla', async () => {
  jest.mocked(hayEscaneosPendientes).mockReturnValue(true);
  const { fin, pedir, navegar } = iniciar();
  const resultado = fin.catch(error => error);
  await turno();
  oyente?.({ ...vacia, pendientes: 1, ultimoFallo: 'sync_otra_sesion' });
  await turno();
  expect(cierreDeResumenEnCurso('ronda', scope)).toBe(false);
  expect(await resultado).toMatchObject({ message: expect.stringContaining('sesión') });
  expect(pedir).not.toHaveBeenCalled();
  expect(navegar).not.toHaveBeenCalled();
});

it('la sesión recuperada puede completar una solicitud nueva aunque quede el último fallo anterior', async () => {
  jest.mocked(hayEscaneosPendientes).mockReturnValue(true);
  jest.mocked(estadoCola).mockReturnValue({ ...vacia, pendientes: 1, ultimoFallo: 'sync_otra_sesion' });
  const { fin, navegar } = iniciar();
  const resultado = fin.catch(error => error);
  await turno();
  jest.mocked(hayEscaneosPendientes).mockReturnValue(false);
  jest.mocked(estadoCola).mockReturnValue(vacia);
  oyente?.(vacia);
  await expect(resultado).resolves.toBeUndefined();
  expect(navegar).toHaveBeenCalledTimes(1);
});

it.each(['en_curso', 'incompleta', 'pausada'])('no termina anticipadamente al reconectar con una ronda %s', async patrolStatus => {
  const { fin, pedir, navegar } = iniciar();
  pedir.mockResolvedValueOnce(Response.json({ patrolId: 'ronda', patrolStatus }));
  await expect(fin).rejects.toThrow();
  expect(pedir).toHaveBeenCalledTimes(1);
  expect(navegar).not.toHaveBeenCalled();
});

it('revalida la ronda antes de recuperar una respuesta perdida y navega una sola vez', async () => {
  const { fin, pedir, navegar, alEsperar } = iniciar();
  pedir.mockResolvedValueOnce(validacion()).mockRejectedValueOnce(new TypeError('Sin red'));
  await turno();
  expect(alEsperar).toHaveBeenCalled();
  window.dispatchEvent(new Event('online'));
  window.dispatchEvent(new Event('online'));
  await fin;
  expect(pedir).toHaveBeenCalledTimes(4);
  expect(navegar).toHaveBeenCalledTimes(1);
});

it('acota el número de reintentos de un 503 persistente', async () => {
  const { fin, pedir, navegar } = iniciar();
  pedir.mockImplementation(async () => new Response(null, { status: 503 }));
  const resultado = expect(fin).rejects.toThrow();
  await jest.advanceTimersByTimeAsync(120_000);
  await resultado;
  expect(pedir).toHaveBeenCalledTimes(5);
  expect(navegar).not.toHaveBeenCalled();
  expect(cierreDeResumenEnCurso('ronda', scope)).toBe(false);
});

it('respeta el rechazo definitivo y no lo repite al reconectar', async () => {
  const { fin, pedir, navegar } = iniciar();
  pedir.mockResolvedValueOnce(validacion())
    .mockResolvedValueOnce(Response.json({ message: 'No autorizado' }, { status: 403 }));
  await expect(fin).rejects.toThrow('No autorizado');
  expect(memoria.size).toBe(0);
  window.dispatchEvent(new Event('online'));
  await jest.advanceTimersByTimeAsync(120_000);
  expect(pedir).toHaveBeenCalledTimes(2);
  expect(navegar).not.toHaveBeenCalled();
});

it('un resumen parcial conserva solo el intento manual explícito', async () => {
  const { fin, pedir, navegar } = iniciar({ ...completa, cierre: { ...completa.cierre!, scanned: 1, faltantes: ['b'] } });
  pedir.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(fin).rejects.toThrow();
  expect(memoria.size).toBe(0);
  window.dispatchEvent(new Event('online'));
  await jest.advanceTimersByTimeAsync(120_000);
  expect(pedir).toHaveBeenCalledTimes(1);
  expect(navegar).not.toHaveBeenCalled();
});

it('desistir durante la espera de red no emite otro POST', async () => {
  const { fin, pedir, navegar } = iniciar();
  pedir.mockResolvedValueOnce(validacion()).mockResolvedValueOnce(new Response(null, { status: 503 }));
  await turno();
  controller.abort();
  window.dispatchEvent(new Event('online'));
  await jest.advanceTimersByTimeAsync(120_000);
  await fin;
  expect(pedir).toHaveBeenCalledTimes(2);
  expect(navegar).not.toHaveBeenCalled();
});

it('una respuesta tardía después de salir no navega ni vuelve a enviar el cierre', async () => {
  let responder!: (valor: Response) => void;
  const { fin, pedir, navegar } = iniciar();
  pedir.mockResolvedValueOnce(validacion()).mockImplementationOnce(() => new Promise(resolve => { responder = resolve; }));
  await turno();
  controller.abort();
  responder(respuesta());
  await fin;
  expect(navegar).not.toHaveBeenCalled();
  expect(pedir).toHaveBeenCalledTimes(2);
});

describe('reabrir la app después de pulsar el cierre completo', () => {
  const confirmada = { ...completa, cierre: { ...completa.cierre!, confirmado: true, pct: 100 } };
  const abandonarProceso = async () => {
    jest.mocked(hayConexion).mockReturnValue(false);
    const anterior = iniciar();
    // Se cierra incluso antes de que termine la primera escritura de tareas.
    controller.abort();
    await anterior.fin;
    expect(anterior.pedir).not.toHaveBeenCalled();
    controller = new AbortController();
    jest.mocked(hayConexion).mockReturnValue(true);
  };

  it('jamás confirma por tener 2/2 si nadie pulsó Término de ronda', async () => {
    const apertura = iniciar(confirmada, true);
    await apertura.fin;
    expect(apertura.pedir).not.toHaveBeenCalled();
    expect(apertura.navegar).not.toHaveBeenCalled();
  });
  it('guarda solo la hora al pulsar, sobrevive al proceso y revalida incluso un resumen confirmado', async () => {
    await abandonarProceso();
    expect([...memoria.values()]).toEqual([String(Date.now())]);
    await jest.isolateModulesAsync(async () => {
      const nuevaCola = await import('./guard-outbox');
      jest.mocked(nuevaCola.esSesionDeCola).mockReturnValue(true);
      jest.mocked(nuevaCola.estadoCola).mockReturnValue(vacia);
      jest.mocked(nuevaCola.hayEscaneosPendientes).mockReturnValue(false);
      const red = await import('./guard-connectivity');
      jest.mocked(red.hayConexion).mockReturnValue(true);
      const nuevoProceso = await import('./guard-round-finish');
      const navegar = jest.fn();
      const pedir = jest.fn().mockResolvedValueOnce(validacion()).mockResolvedValueOnce(respuesta());
      const solicitud = { apiUrl: '/api', estado: confirmada, puntos, recoveryScope: scope, reanudar: true,
        signal: controller.signal, navegar, alEsperar: jest.fn() };
      await nuevoProceso.solicitarCierreResumen(solicitud, pedir);
      expect(pedir.mock.calls.map(call => call[1])).toEqual([
        '/checklists/patrols/ronda/template?includeScanIds=true', '/guard/patrols/ronda/finish-early',
      ]);
      expect(navegar).toHaveBeenCalledTimes(1);
      expect(nuevoProceso.cierreDeResumenPendiente('ronda', scope)).toBe(false);
      await nuevoProceso.solicitarCierreResumen(solicitud, pedir);
      expect(pedir).toHaveBeenCalledTimes(2);
    });
  });
  it('un montaje doble, un desmontaje inmediato y otro render envían un solo cierre', async () => {
    await abandonarProceso();
    const primero = iniciar(confirmada, true);
    controller.abort();
    controller = new AbortController();
    const segundo = iniciar(confirmada, true);
    const duplicado = iniciar(confirmada, true);
    await Promise.all([primero.fin, segundo.fin, duplicado.fin]);
    expect(primero.pedir).not.toHaveBeenCalled();
    expect(duplicado.pedir).not.toHaveBeenCalled();
    expect(segundo.pedir).toHaveBeenCalledTimes(2);
    expect(segundo.navegar).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['otra empresa', scope.replace('0090:', '0098:'), 'ronda'],
    ['otro guardia', scope.replace(/0091$/, '0092'), 'ronda'],
    ['otra ronda', scope, 'ronda-siguiente'],
    ['sesión desconocida', '', 'ronda'],
  ])('el marcador no actúa sobre %s ni se pierde para el autor', async (_caso, relevo, patrolId) => {
    await abandonarProceso();
    const ajena = iniciar({ ...confirmada, patrolId }, true, relevo);
    await ajena.fin;
    expect(ajena.pedir).not.toHaveBeenCalled();
    expect(ajena.navegar).not.toHaveBeenCalled();
    cancelarCierreResumen(patrolId, relevo);
    expect(cierreDeResumenPendiente('ronda', scope)).toBe(true);
    const propia = iniciar(confirmada, true);
    await propia.fin;
    expect(propia.navegar).toHaveBeenCalledTimes(1);
  });
  it('al volver expresamente a la ronda no reinicia el cierre después de reabrir', async () => {
    jest.mocked(hayConexion).mockReturnValue(false);
    const activo = iniciar();
    await turno();
    cancelarCierreResumen('ronda', scope);
    expect(cierreDeResumenEnCurso('ronda', scope)).toBe(false);
    expect(memoria.size).toBe(0);
    jest.mocked(hayConexion).mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    await activo.fin;
    expect(activo.pedir).not.toHaveBeenCalled();
    controller = new AbortController();
    const posterior = iniciar(confirmada, true);
    await posterior.fin;
    expect(posterior.pedir).not.toHaveBeenCalled();
  });
  it('no renueva el plazo de doce horas al reabrir sin señal', async () => {
    await abandonarProceso();
    jest.setSystemTime(Date.now() + 11 * 3600_000);
    jest.mocked(hayConexion).mockReturnValue(false);
    const segunda = iniciar(confirmada, true);
    await turno();
    expect(cierreDeResumenEnCurso('ronda', scope)).toBe(true);
    controller.abort();
    await segunda.fin;
    controller = new AbortController();
    jest.setSystemTime(Date.now() + 3600_000);
    jest.mocked(hayConexion).mockReturnValue(true);
    const tercera = iniciar(confirmada, true);
    await tercera.fin;
    expect(tercera.pedir).not.toHaveBeenCalled();
    expect(memoria.size).toBe(0);
  });
  it('un WebView que despierta vencido omite el cierre aunque online preceda al temporizador', async () => {
    await abandonarProceso();
    jest.mocked(hayConexion).mockReturnValue(false);
    const dormida = iniciar(confirmada, true);
    await turno();
    // Cambiar el reloj sin ejecutar los temporizadores simula la suspensión de Android.
    jest.setSystemTime(Date.now() + 12 * 3600_000);
    jest.mocked(hayConexion).mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    await dormida.fin;
    expect(dormida.pedir).not.toHaveBeenCalled();
    expect(dormida.navegar).not.toHaveBeenCalled();
    expect(memoria.size).toBe(0);
  });
  it('un reloj que retrocede no autoriza usar una solicitud fechada en el futuro', async () => {
    await abandonarProceso();
    jest.setSystemTime(Date.now() - 60_000);
    const apertura = iniciar(confirmada, true);
    await apertura.fin;
    expect(apertura.pedir).not.toHaveBeenCalled();
    expect(memoria.size).toBe(0);
  });
  it('si al reabrir falta un punto, no convierte la intención en cierre anticipado', async () => {
    await abandonarProceso();
    const parcial = iniciar({ ...completa, cierre: { ...completa.cierre!, scanned: 1, faltantes: ['b'] } }, true);
    await parcial.fin;
    expect(parcial.pedir).not.toHaveBeenCalled();
    expect(parcial.navegar).not.toHaveBeenCalled();
  });
  it('conserva el clic al agotar la espera de red, lo descarta ante rechazo y no lo repite', async () => {
    await abandonarProceso();
    const temporal = iniciar(confirmada, true);
    temporal.pedir.mockImplementation(async () => new Response(null, { status: 503 }));
    const resultado = expect(temporal.fin).rejects.toThrow();
    await jest.advanceTimersByTimeAsync(120_000);
    await resultado;
    expect(cierreDeResumenPendiente('ronda', scope)).toBe(true);
    const denegada = iniciar(confirmada, true);
    denegada.pedir.mockResolvedValueOnce(Response.json({ message: 'Ronda no disponible' }, { status: 403 }));
    await expect(denegada.fin).rejects.toThrow('Ronda no disponible');
    expect(memoria.size).toBe(0);
    const ultima = iniciar(confirmada, true);
    await ultima.fin;
    expect(ultima.pedir).not.toHaveBeenCalled();
  });
});
