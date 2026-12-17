jest.mock('./guard-native-outbox', () => ({ reflejarEnColaNativa: jest.fn().mockResolvedValue(false) }));
jest.mock('./use-session-refresh', () => ({ ensureFreshSession: jest.fn().mockResolvedValue(true) }));

const windowOriginal = Object.getOwnPropertyDescriptor(globalThis, 'window');
const navigatorOriginal = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
let cola: typeof import('./guard-outbox');
let fetchApi: jest.SpiedFunction<typeof fetch>;

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function encolarEscaneos(cantidad: number) {
  for (let n = 0; n < cantidad; n++) {
    cola.encolar({ clientId: id(n), type: 'scan', patrolId: id(7000), payload: { uid: 'tag' } });
  }
}

function idsEnviados(init?: RequestInit): string[] {
  return (JSON.parse(String(init?.body)).operations as Array<{ clientId: string }>).map(op => op.clientId);
}

const aceptados = (ids: string[]) => new Response(JSON.stringify({ results: ids
  .map(clientId => ({ clientId, status: 'aplicado', serverId: clientId })) }), { status: 201 });

beforeEach(async () => {
  jest.resetModules();
  const datos = new Map<string, string>();
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    localStorage: { getItem: (k: string) => datos.get(k) ?? null, setItem: (k: string, v: string) => datos.set(k, v),
      removeItem: (k: string) => datos.delete(k) },
    setTimeout: jest.fn(() => 1),
  } });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: true } });
  cola = await import('./guard-outbox');
  fetchApi = jest.spyOn(globalThis, 'fetch');
});

afterEach(() => {
  fetchApi.mockRestore();
  if (windowOriginal) Object.defineProperty(globalThis, 'window', windowOriginal);
  else Reflect.deleteProperty(globalThis, 'window');
  if (navigatorOriginal) Object.defineProperty(globalThis, 'navigator', navigatorOriginal);
  else Reflect.deleteProperty(globalThis, 'navigator');
});

it('espera la misma sincronización antes de entregar la jornada', async () => {
  encolarEscaneos(1);
  let responder!: (response: Response) => void;
  fetchApi.mockImplementation(() => new Promise(resolve => { responder = resolve; }));
  const automatico = cola.sincronizar('/api');
  const cierre = cola.sincronizar('/api');
  expect(cierre).toBe(automatico);
  await new Promise(resolve => setImmediate(resolve));
  expect(cola.estadoCola().pendientes).toBe(1);
  responder(aceptados([id(0)]));
  await cierre;
  expect(cola.estadoCola().pendientes).toBe(0);
});

it('el cierre solo espera las marcas pendientes de su ronda', async () => {
  encolarEscaneos(1);
  fetchApi.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await cola.esperarEscaneosDeRonda('/api', id(7001));
  expect(fetchApi).not.toHaveBeenCalled();
  await expect(cola.esperarEscaneosDeRonda('/api', id(7000))).rejects.toThrow('Tus puntos siguen guardados');
  expect(cola.estadoCola().pendientes).toBe(1);
  fetchApi.mockResolvedValueOnce(aceptados([id(0)]));
  await expect(cola.esperarEscaneosDeRonda('/api', id(7000))).resolves.toBeUndefined();
});

it.each([404, 408, 429])('conserva el escaneo ante una respuesta transitoria HTTP %i', async (status) => {
  fetchApi.mockResolvedValueOnce(new Response('API no disponible', { status }));
  const marca = { method: 'nfc' as const, uid: '04001122334455', clientScanId: id(0), scannedAt: new Date().toISOString() };
  await expect(cola.enviarEscaneo('/api', id(7000), marca)).resolves.toEqual({ clase: 'encolado' });
  fetchApi.mockResolvedValueOnce(aceptados([id(0)]));
  await expect(cola.esperarEscaneosDeRonda('/api', id(7000))).resolves.toBeUndefined();
  expect(cola.estadoCola().pendientes).toBe(0);
});

it('informa un 404 real de etiqueta sin guardar una marca provisional', async () => {
  fetchApi.mockResolvedValueOnce(Response.json({ message: 'La etiqueta no resuelve a ningún punto' }, { status: 404 }));
  const marca = { method: 'nfc' as const, uid: '04001122334455', clientScanId: id(0), scannedAt: new Date().toISOString() };
  await expect(cola.enviarEscaneo('/api', id(7000), marca)).resolves.toEqual({
    clase: 'rechazado', mensaje: 'La etiqueta no resuelve a ningún punto',
  });
  expect(cola.estadoCola().pendientes).toBe(0);
});

it('guarda el acuse de la marca incluso si la pantalla de la ronda está desmontada', async () => {
  const { estadoInicial, registrarEscaneo, guardarEstadoRonda, cargarEstadoRonda } = await import('./guard-shift-state');
  const patrolId = id(7000);
  guardarEstadoRonda(registrarEscaneo(estadoInicial(patrolId), {
    checkpointId: id(4000), clientScanId: id(0), anomalias: [], confirmado: false,
    scannedAt: '2026-12-15T20:00:00Z', metodo: 'nfc',
  }));
  encolarEscaneos(1);
  fetchApi.mockResolvedValueOnce(Response.json({
    results: [{ clientId: id(0), status: 'aplicado', checkpointId: id(4001), serverId: id(6000) }],
  }));
  await cola.sincronizar('/api');
  expect(cola.estadoCola().pendientes).toBe(0);
  expect(cargarEstadoRonda(patrolId)).toMatchObject({
    puntos: { [id(4001)]: { confirmado: true, metodo: 'nfc', scanId: id(6000) } },
    origenesCorregidos: { [id(0)]: id(4000) },
  });
});

it('sincroniza más de mil operaciones en lotes y conserva el avance si falla el siguiente', async () => {
  encolarEscaneos(1001);
  const tamanos: number[] = [];
  fetchApi.mockImplementation(async (_url, init) => {
    const ids = idsEnviados(init);
    tamanos.push(ids.length);
    return tamanos.length === 2 ? new Response(null, { status: 503 }) : aceptados(ids);
  });
  await cola.sincronizar('/api');
  expect(tamanos).toEqual([200, 200]);
  expect(cola.estadoCola().pendientes).toBe(801);
  await cola.sincronizar('/api');
  expect(cola.estadoCola().pendientes).toBe(0);
  expect(tamanos).toEqual([200, 200, 200, 200, 200, 200, 1]);
});

it('aísla un 400 identificado por posición y sincroniza el resto', async () => {
  encolarEscaneos(3);
  const veredictos = jest.fn();
  cola.suscribirVeredictos(veredictos);
  fetchApi.mockResolvedValueOnce(new Response(JSON.stringify({
    message: ['operations.1.queuedAt must be a valid ISO 8601 date string'],
  }), { status: 400 }));
  fetchApi.mockImplementation(async (_url, init) => aceptados(idsEnviados(init)));
  await cola.sincronizar('/api');
  expect(cola.estadoCola()).toMatchObject({ pendientes: 0, rechazadas: [{ clientId: id(1) }] });
  expect(veredictos).toHaveBeenNthCalledWith(1, [expect.objectContaining({ clientId: id(1), status: 'rechazado' })]);
  expect(idsEnviados(fetchApi.mock.calls[1]?.[1])).toEqual([id(0), id(2)]);
});

it('conserva una novedad ante un 401 para que su foto no se descarte', async () => {
  fetchApi.mockResolvedValue(new Response(null, { status: 401 }));
  await expect(cola.enviarNovedad('/api', {
    criticality: 'media', clientEventId: id(14), patrolId: id(7000),
  })).resolves.toEqual({ clase: 'encolado' });
  expect(cola.estadoCola().pendientes).toBe(1);
});

it('si no hay ronda para verificar al guardia, conserva la foto del libro sin enviarla como otra cuenta', async () => {
  fetchApi.mockResolvedValue(new Response(null, { status: 401 }));
  await expect(cola.enviarNovedad('/api', {
    criticality: 'media', clientEventId: id(14),
  })).resolves.toMatchObject({ clase: 'rechazado', conservarEvidencia: true });
  expect(cola.estadoCola().pendientes).toBe(0);
});

it('el plazo de una marca incluye la espera de otra renovación de sesión', async () => {
  const { ensureFreshSession } = await import('./use-session-refresh');
  let desbloquear!: (ok: boolean) => void;
  jest.mocked(ensureFreshSession).mockReturnValueOnce(new Promise(resolve => { desbloquear = resolve; }));
  const controller = new AbortController();
  const timeout = jest.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(controller.signal);
  const marca = { method: 'nfc' as const, uid: '04001122334455', clientScanId: id(29), scannedAt: new Date().toISOString() };
  fetchApi.mockRejectedValueOnce(new Error('no debe enviar después de encolar'));
  try {
    const envio = cola.enviarEscaneo('/api', id(7000), marca);
    controller.abort();
    await new Promise(resolve => setImmediate(resolve));
    expect(cola.estadoCola().pendientes).toBe(1);
    desbloquear(true);
    await expect(envio).resolves.toEqual({ clase: 'encolado' });
    expect(fetchApi).not.toHaveBeenCalled();
    expect(cola.estadoCola().pendientes).toBe(1);
  } finally {
    desbloquear(true);
    timeout.mockRestore();
  }
});

it.each([200, 400, 403])('guarda el mismo identificador si HTTP %i carece de una respuesta de la API', async status => {
  const marca = { method: 'nfc' as const, uid: 'tag', clientScanId: id(0) };
  for (let i = 0; i < 2; i++) {
    fetchApi.mockResolvedValueOnce(new Response(status === 200 ? '{}' : '<html/>', { status }));
    expect(await cola.enviarEscaneo('/api', id(7000), marca)).toEqual({ clase: 'encolado' });
  }
  expect(cola.estadoCola().pendientes).toBe(1);
  fetchApi.mockResolvedValueOnce(aceptados([id(0)]));
  await cola.sincronizar('/api');
  expect(idsEnviados(fetchApi.mock.calls[2]?.[1])).toEqual([id(0)]);
});

it('nunca retira una marca por respuesta desconocida, contradictoria, incompleta o de otro lote', async () => {
  encolarEscaneos(4);
  fetchApi.mockImplementationOnce(async () => {
    cola.encolar({ clientId: id(5), type: 'scan', patrolId: id(7000), payload: {} });
    return Response.json({ results: [
      { clientId: id(0), status: 'esperando', serverId: id(9) },
      { clientId: id(1), status: 'aplicado' },
      { clientId: id(2), status: 'aplicado', serverId: id(8) },
      { clientId: id(2), status: 'rechazado' },
      { clientId: id(3), status: 'duplicado', serverId: id(7) },
      { clientId: id(5), status: 'aplicado', serverId: id(6) },
    ] });
  });
  await cola.sincronizar('/api');
  expect(cola.estadoCola()).toMatchObject({ pendientes: 4, rechazadas: [] });
  fetchApi.mockResolvedValueOnce(aceptados([0, 1, 2, 5].map(id)));
  await cola.sincronizar('/api');
  expect(idsEnviados(fetchApi.mock.calls[1]?.[1])).toEqual([0, 1, 2, 5].map(id));
});

it('una respuesta HTML 200 no autoriza borrar la evidencia local', async () => {
  const foto = new File(['datos'], 'prueba.jpg');
  fetchApi.mockResolvedValueOnce(new Response('<html>portal</html>'));
  expect(await cola.subirFotoPunto('/api', id(1), foto, new Date().toISOString())).toBe(false);
  fetchApi.mockResolvedValueOnce(Response.json({ id: id(2) }));
  expect(await cola.subirFotoPunto('/api', id(1), foto, new Date().toISOString())).toBe(true);
});

it('recupera una lectura sin marca local al recibir el acuse después de perder la respuesta', async () => {
  const { cargarEstadoRonda, aplicarVeredictos, estadoInicial } = await import('./guard-shift-state');
  const patrolId = id(7000);
  const lectura = { method: 'nfc' as const, uid: 'tag', clientScanId: id(0), scannedAt: '2026-12-15T21:00:00Z' };
  fetchApi.mockRejectedValueOnce(new TypeError('respuesta perdida'));
  expect(await cola.enviarEscaneo('/api', patrolId, lectura)).toEqual({ clase: 'encolado' });
  let enPantalla = estadoInicial(patrolId);
  let otraRonda = estadoInicial(id(7001));
  cola.suscribirVeredictos(resultados => {
    enPantalla = aplicarVeredictos(enPantalla, resultados, () => true);
    otraRonda = aplicarVeredictos(otraRonda, resultados);
  });
  fetchApi.mockResolvedValueOnce(Response.json({ results: [{
    clientId: id(0), status: 'duplicado', checkpointId: id(4000), serverId: id(6000),
  }] }));
  await cola.sincronizar('/api');
  const recibo = {
    confirmado: true, metodo: 'nfc', clientScanId: id(0), scannedAt: lectura.scannedAt, scanId: id(6000),
  };
  expect(cargarEstadoRonda(patrolId).puntos[id(4000)]).toMatchObject(recibo);
  expect(enPantalla.puntos[id(4000)]).toMatchObject({ ...recibo, fotoRequerida: true });
  expect(otraRonda.puntos).toEqual({});
  expect(cola.estadoCola().pendientes).toBe(0);
});

it('si fallan ambos respaldos avisa mientras el escaneo siga en memoria y reintenta con el mismo ID', async () => {
  const { reflejarEnColaNativa } = await import('./guard-native-outbox');
  jest.mocked(reflejarEnColaNativa).mockRejectedValueOnce(new Error('sin respaldo'));
  jest.spyOn(window.localStorage, 'setItem').mockImplementation(() => { throw Error('sin espacio'); });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: false } });
  const marca = { method: 'nfc' as const, uid: 'tag', clientScanId: id(0) };
  expect(await cola.enviarEscaneo('/api', id(7000), marca)).toMatchObject({ clase: 'encolado', sinRespaldo: true });
  await cola.sincronizar('/api');
  expect(fetchApi).not.toHaveBeenCalled();
  expect(cola.estadoCola()).toMatchObject({ pendientes: 1, soloEnMemoria: 1 });
  Reflect.deleteProperty(globalThis, 'navigator');
  fetchApi.mockResolvedValueOnce(aceptados([id(0)]));
  await cola.sincronizar('/api');
  expect(idsEnviados(fetchApi.mock.calls[0]?.[1])).toEqual([id(0)]);
  expect(cola.estadoCola()).toMatchObject({ pendientes: 0, soloEnMemoria: 0 });
});

it('espera el respaldo nativo sin mostrar un fallo ni sacar la marca de la cola web', async () => {
  const { reflejarEnColaNativa } = await import('./guard-native-outbox');
  jest.spyOn(window.localStorage, 'setItem').mockImplementation(() => { throw Error('sin espacio'); });
  let confirmar!: (ok: boolean) => void;
  jest.mocked(reflejarEnColaNativa).mockReturnValueOnce(new Promise(resolve => { confirmar = resolve; }));
  const avisos = jest.fn();
  cola.suscribirCola(avisos);
  encolarEscaneos(1);
  expect(avisos).toHaveBeenLastCalledWith(expect.objectContaining({ pendientes: 1, soloEnMemoria: 0 }));
  confirmar(true);
  await new Promise(resolve => setImmediate(resolve));
  expect(avisos).toHaveBeenLastCalledWith(expect.objectContaining({ pendientes: 1, soloEnMemoria: 0 }));
});

it('una escritura posterior respalda también las marcas que solo estaban en memoria', async () => {
  jest.spyOn(window.localStorage, 'setItem').mockImplementationOnce(() => { throw Error('sin espacio'); });
  encolarEscaneos(1);
  await new Promise(resolve => setImmediate(resolve));
  expect(cola.estadoCola()).toMatchObject({ pendientes: 1, soloEnMemoria: 1 });
  encolarEscaneos(2);
  expect(cola.estadoCola()).toMatchObject({ pendientes: 2, soloEnMemoria: 0 });
});

it('despacha al recuperar contacto con la API aunque Android mantenga onLine en false', async () => {
  const { confirmarContacto, olvidarContacto } = await import('./guard-connectivity');
  const documento = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), window) });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: new EventTarget() });
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: false } });
  const detener = cola.iniciarAutoSync('/api');
  try {
    const marca = { method: 'nfc' as const, uid: 'tag', clientScanId: id(0) };
    expect(await cola.enviarEscaneo('/api', id(7000), marca)).toEqual({ clase: 'encolado' });
    await cola.sincronizar('/api');
    expect(fetchApi).not.toHaveBeenCalled();
    fetchApi.mockResolvedValueOnce(aceptados([id(0)]));
    confirmarContacto();
    await new Promise(resolve => setImmediate(resolve));
    expect(fetchApi).toHaveBeenCalledTimes(1);
    expect(idsEnviados(fetchApi.mock.calls[0]?.[1])).toEqual([id(0)]);
    expect(cola.estadoCola().pendientes).toBe(0);
  } finally {
    detener();
    olvidarContacto();
    if (documento) Object.defineProperty(globalThis, 'document', documento);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});

it('un fallo nativo tardío no reactiva un aviso después de recibir el acuse', async () => {
  const { reflejarEnColaNativa } = await import('./guard-native-outbox');
  jest.spyOn(window.localStorage, 'setItem').mockImplementation(() => { throw Error('sin espacio'); });
  let terminar!: (ok: boolean) => void;
  jest.mocked(reflejarEnColaNativa).mockReturnValueOnce(new Promise(resolve => { terminar = resolve; }));
  encolarEscaneos(1);
  fetchApi.mockResolvedValueOnce(aceptados([id(0)]));
  await cola.sincronizar('/api');
  terminar(false);
  await new Promise(resolve => setImmediate(resolve));
  expect(cola.estadoCola()).toMatchObject({ pendientes: 0, soloEnMemoria: 0 });
});

describe('relevo de guardia en un mismo teléfono', () => {
  const documento = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const empresa = id(90), guardia = id(91), otro = id(92);
  const scope = empresa + ':' + guardia;
  const colaLocal = 'sentrycore.guard.outbox.v1';
  const marca = { method: 'nfc' as const, uid: 'tag', clientScanId: id(0), scannedAt: '2026-12-17T02:00:00Z' };
  const libro = { criticality: 'media' as const, clientEventId: id(1), text: 'aviso' };
  const offline = (sinRed: boolean) => Object.defineProperty(globalThis, 'navigator', {
    configurable: true, value: { onLine: !sinRed },
  });
  beforeEach(() => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), window) });
    Object.defineProperty(globalThis, 'document', { configurable: true, value: new EventTarget() });
    offline(true);
  });
  afterEach(() => {
    if (documento) Object.defineProperty(globalThis, 'document', documento);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  function autorizar(actor = guardia, propias = [id(7000)], falloRecuperacion?: number) {
    const lotes: string[][] = [];
    fetchApi.mockImplementation(async (path, init) => {
      if (path === '/api/auth/session') return Response.json({ user: { id: actor, tenantId: empresa, role: 'GUARDIA' } });
      if (path === '/api/checklists/patrols/recovery-scope') {
        if (falloRecuperacion) return new Response(null, { status: falloRecuperacion });
        return Response.json({ patrolIds: propias });
      }
      if (path !== '/api/sync/push') throw Error('Ruta inesperada');
      const ids = idsEnviados(init);
      lotes.push(ids);
      return aceptados(ids);
    });
    return lotes;
  }
  it.each(['aplicado', 'duplicado'])('recupera alertas mixtas de un acuse %s tras reiniciar sin red', async status => {
    const patrolId = id(7000), checkpointId = id(4000);
    const anomalies = ['sin_fix_gps', 'fuera_de_turno'];
    expect(await cola.enviarEscaneo('/api', patrolId, marca, scope)).toEqual({ clase: 'encolado' });
    expect(fetchApi).not.toHaveBeenCalled();

    // Solo queda la cola persistida. Al reabrir, el mismo guardia recupera su sesión.
    jest.resetModules();
    cola = await import('./guard-outbox');
    const detener = cola.iniciarAutoSync('/api', scope);
    try {
      expect(cola.estadoCola().pendientes).toBe(1);
      const recibir = jest.fn();
      cola.suscribirVeredictos(recibir);
      offline(false);
      fetchApi.mockResolvedValueOnce(Response.json({ user: { id: guardia, tenantId: empresa, role: 'GUARDIA' } }))
        .mockResolvedValueOnce(Response.json({ results: [{
          clientId: marca.clientScanId, status, checkpointId, serverId: id(6000), anomalies,
        }] }));
      await cola.sincronizar('/api');
      expect(cola.estadoCola().pendientes).toBe(0);
      expect(recibir).toHaveBeenCalledWith([expect.objectContaining({ status, anomalies, checkpointId })]);
    } finally {
      detener();
    }

    jest.resetModules();
    const { cargarEstadoRonda } = await import('./guard-shift-state');
    expect(cargarEstadoRonda(patrolId).puntos[checkpointId]).toMatchObject({
      confirmado: true, estado: 'con_anomalia', anomalias: anomalies, clientScanId: marca.clientScanId,
      scannedAt: marca.scannedAt, metodo: 'nfc', scanId: id(6000),
    });
  });
  it('incluye empresa y guardia en ambas copias de la cola, sin mutar lo enviado directo', async () => {
    const { reflejarEnColaNativa } = await import('./guard-native-outbox');
    offline(false);
    fetchApi.mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(new Response(null, { status: 503 }));
    await cola.enviarEscaneo('/api', id(7000), marca, scope);
    await cola.enviarNovedad('/api', libro, scope);
    expect(JSON.parse(String(fetchApi.mock.calls[0]?.[1]?.body))).toEqual(marca);
    expect(JSON.parse(String(fetchApi.mock.calls[1]?.[1]?.body))).toEqual(libro);
    const operaciones = JSON.parse(window.localStorage.getItem(colaLocal)!);
    for (const [i, datos] of [marca, libro].entries()) {
      const payload = { ...datos, expectedActorId: guardia, expectedTenantId: empresa };
      expect(operaciones[i].payload).toEqual(payload);
      expect(reflejarEnColaNativa).toHaveBeenNthCalledWith(i+1, '/api', expect.objectContaining({ payload }));
    }
  });
  it('un cambio de cuenta durante el POST directo mantiene la novedad en la cola de su autor', async () => {
    offline(false);
    fetchApi.mockResolvedValueOnce(Response.json({ message: 'Este registro pendiente pertenece a otra sesión' }, { status: 409 }));
    const envio = await cola.enviarNovedad('/api', libro, scope);
    const init = fetchApi.mock.calls[0]?.[1];
    expect(new Headers(init?.headers).get('X-SentryCore-Guard-Scope')).toBe(scope);
    expect(JSON.parse(String(init?.body))).toEqual(libro);
    expect(envio).toEqual({ clase: 'encolado' });
    expect(JSON.parse(window.localStorage.getItem(colaLocal)!)).toMatchObject([{
      estado: 'pendiente', payload: { ...libro, expectedActorId: guardia, expectedTenantId: empresa },
    }]);
  });
  it('un conflicto de negocio en el envío directo conserva su motivo real', async () => {
    offline(false);
    fetchApi.mockResolvedValueOnce(Response.json({ message: 'El recorrido está cerrado' }, { status: 409 }));
    await expect(cola.enviarNovedad('/api', libro, scope)).resolves.toEqual({
      clase: 'rechazado', mensaje: 'El recorrido está cerrado',
    });
    expect(window.localStorage.getItem(colaLocal)).toBeNull();
  });
  it.each([undefined, 'no-es-id:invalido'])('manda un pánico de inmediato sin cabecera si el alcance es %s', async alcance => {
    offline(false);
    fetchApi.mockResolvedValueOnce(Response.json({ id: id(200) }));
    const alerta = { clientEventId: id(3), criticality: 'panico' as const };
    await expect(cola.enviarNovedad('/api', alerta, alcance)).resolves.toMatchObject({ clase: 'confirmado' });
    const init = fetchApi.mock.calls[0]?.[1];
    expect(new Headers(init?.headers).has('X-SentryCore-Guard-Scope')).toBe(false);
    expect(JSON.parse(String(init?.body))).toEqual(alerta);
  });
  it.each([empresa + ':' + otro, id(93) + ':' + guardia])(
    'no muestra, envía ni descarta trabajo ajeno aunque haya una sesión nueva (%s)', async relevo => {
      const fotos = await import('./guard-photo-store');
      jest.spyOn(fotos, 'fijarServerId').mockResolvedValue();
      const salir = cola.iniciarAutoSync('/api', scope);
      await cola.enviarEscaneo('/api', id(7000), marca, scope);
      await cola.enviarNovedad('/api', libro, scope);
      await cola.sincronizar('/api');
      expect(cola.estadoCola().pendientes).toBe(2);
      salir();
      const relevar = cola.iniciarAutoSync('/api', relevo);
      const lotes = autorizar(otro);
      offline(false);
      await cola.sincronizar('/api');
      expect(lotes).toEqual([]);
      expect(cola.estadoCola()).toMatchObject({ pendientes: 0, rechazadas: [] });
      cola.descartarRechazadas();
      expect(JSON.parse(window.localStorage.getItem(colaLocal)!)).toHaveLength(2);
      relevar();
      const propias = autorizar();
      const detener = cola.iniciarAutoSync('/api', scope);
      await cola.sincronizar('/api');
      expect(propias).toEqual([[id(0), id(1)]]);
      expect(cola.estadoCola().pendientes).toBe(0);
      detener();
    });
  it('una foto sin enlace durable conserva su novedad y no impide confirmar el escaneo del mismo lote', async () => {
    const detener = cola.iniciarAutoSync('/api', scope);
    await cola.enviarEscaneo('/api', id(7000), marca, scope);
    await cola.enviarNovedad('/api', libro, scope);
    await cola.sincronizar('/api');
    const lotes = autorizar();
    const recibir = jest.fn();
    cola.suscribirVeredictos(recibir);
    offline(false);
    // Simular la app sin IndexedDB. No se puede garantizar el vínculo con la foto.
    await cola.sincronizar('/api');
    expect(lotes).toEqual([[id(0), id(1)]]);
    expect(recibir).toHaveBeenCalledWith([expect.objectContaining({ clientId: id(0) })]);
    expect(cola.estadoCola()).toMatchObject({ pendientes: 1, rechazadas: [] });
    const fotos = await import('./guard-photo-store');
    jest.spyOn(fotos, 'fijarServerId').mockResolvedValue();
    await cola.sincronizar('/api');
    expect(lotes[1]).toEqual([id(1)]);
    expect(cola.estadoCola().pendientes).toBe(0);
    detener();
  });
  it('no atribuye una alerta a un guardia que ingresó mientras el envío directo esperaba respuesta', async () => {
    let terminar!: (r: Response) => void;
    fetchApi.mockImplementationOnce(() => new Promise(resolve => { terminar = resolve; }));
    offline(false);
    const enviando = cola.enviarNovedad('/api', { criticality: 'panico', clientEventId: id(4) });
    await new Promise(resolve => setImmediate(resolve));
    offline(true);
    const detener = cola.iniciarAutoSync('/api', scope);
    terminar(new Response(null, { status: 503 }));
    await enviando;
    const [alerta] = JSON.parse(window.localStorage.getItem(colaLocal)!);
    expect(alerta.payload.expectedActorId).toBeUndefined();
    expect(cola.estadoCola().pendientes).toBe(0);
    detener();
  });
  it('una sesión distinta en la API impide incluso el POST y conserva la marca', async () => {
    const detener = cola.iniciarAutoSync('/api', scope);
    await cola.enviarEscaneo('/api', id(7000), marca, scope);
    await cola.sincronizar('/api');
    const lotes = autorizar(otro);
    offline(false);
    await cola.sincronizar('/api');
    expect(lotes).toEqual([]);
    expect(cola.estadoCola()).toMatchObject({ pendientes: 1, rechazadas: [], ultimoFallo: 'sync_otra_sesion' });
    detener();
  });
  it('el acuse del guardia anterior no bloquea el envío ni cambia el último envío del relevo', async () => {
    const salir = cola.iniciarAutoSync('/api', scope);
    await cola.enviarEscaneo('/api', id(7000), marca, scope);
    await cola.sincronizar('/api');
    let terminar!: (r: Response) => void;
    fetchApi.mockResolvedValueOnce(Response.json({ user: { id: guardia, tenantId: empresa, role: 'GUARDIA' } }))
      .mockImplementationOnce(() => new Promise(resolve => { terminar = resolve; }));
    offline(false);
    const anterior = cola.sincronizar('/api');
    await new Promise(resolve => setImmediate(resolve));
    salir();

    offline(true);
    const siguiente = empresa + ':' + otro;
    const detener = cola.iniciarAutoSync('/api', siguiente);
    await cola.enviarEscaneo('/api', id(7001), { ...marca, clientScanId: id(2) }, siguiente);
    const lotes = autorizar(otro);
    const recibir = jest.fn();
    cola.suscribirVeredictos(recibir);
    offline(false);
    const actual = cola.sincronizar('/api');
    await new Promise(resolve => setImmediate(resolve));
    const enviadosAntesDelAcuse = [...lotes];
    const ultimoEnvio = cola.estadoCola().ultimoEnvioAt;
    terminar(aceptados([id(0)]));
    await Promise.all([anterior, actual]);
    expect(enviadosAntesDelAcuse).toEqual([[id(2)]]);
    expect(cola.estadoCola()).toMatchObject({ pendientes: 0, ultimoEnvioAt: ultimoEnvio });
    expect(recibir).toHaveBeenCalledTimes(1);
    expect(recibir).toHaveBeenCalledWith([expect.objectContaining({ clientId: id(2) })]);
    detener();
  });
  it('si no se pueden verificar rondas viejas, entrega las alertas y las marcas de otras rondas del guardia', async () => {
    const fotos = await import('./guard-photo-store');
    jest.spyOn(fotos, 'fijarServerId').mockResolvedValue();
    window.localStorage.setItem(colaLocal, JSON.stringify([{
      clientId: id(0), type: 'scan', payload: marca, patrolId: id(7000),
      queuedAt: marca.scannedAt, estado: 'pendiente', intentos: 0,
    }]));
    const detener = cola.iniciarAutoSync('/api', scope);
    await cola.enviarEscaneo('/api', id(7000), { ...marca, clientScanId: id(1) }, scope);
    await cola.enviarEscaneo('/api', id(7001), { ...marca, clientScanId: id(2) }, scope);
    await cola.enviarNovedad('/api', { clientEventId: id(3), criticality: 'panico' }, scope);
    await cola.sincronizar('/api');
    offline(false);
    const lotes = autorizar(guardia, [id(7000)], 503);
    await cola.sincronizar('/api');
    expect(lotes).toEqual([[id(2), id(3)]]);
    expect(cola.estadoCola()).toMatchObject({ pendientes: 1, rechazadas: [] });
    const recuperadas = autorizar();
    await cola.sincronizar('/api');
    expect(recuperadas).toEqual([[id(0), id(1)]]);
    expect(cola.estadoCola().pendientes).toBe(0);
    detener();
  });
  it('una cookie renovada con otra cuenta conserva el punto y no publica rechazo definitivo', async () => {
    const detener = cola.iniciarAutoSync('/api', scope);
    await cola.enviarEscaneo('/api', id(7000), marca, scope);
    await cola.sincronizar('/api');
    const recibir = jest.fn();
    cola.suscribirVeredictos(recibir);
    offline(false);
    fetchApi.mockImplementation(async path => path === '/api/auth/session'
      ? Response.json({ user: { id: guardia, tenantId: empresa, role: 'GUARDIA' } })
      : Response.json({ results: [{ clientId: id(0), status: 'rechazado', reason: 'Este registro pendiente pertenece a otra sesión' }] }));
    await cola.sincronizar('/api');
    expect(cola.estadoCola()).toMatchObject({ pendientes: 1, rechazadas: [] });
    expect(recibir).not.toHaveBeenCalled();
    autorizar();
    await cola.sincronizar('/api');
    expect(cola.estadoCola().pendientes).toBe(0);
    detener();
  });
  it('el resumen 2/2 espera a la cola web y termina tras el duplicado confirmado por Android', async () => {
    const tareas = await import('./guard-tareas-modelo');
    jest.spyOn(tareas, 'modificarEstadoTareas').mockImplementation(async (patrolId, editar) =>
      editar({ patrolId, cola: [], enviadas: [] }));
    const { solicitarCierreResumen, cierreDeResumenEnCurso } = await import('./guard-round-finish');
    const { estadoInicial, registrarEscaneo, guardarEstadoRonda } = await import('./guard-shift-state');
    const patrolId = id(7000);
    const puntos = [{ id: id(601), name: 'A', position: 1 }, { id: id(602), name: 'B', position: 2, isClosingPoint: true }];
    const estado = puntos.reduce((actual, punto, index) => registrarEscaneo(actual, {
      checkpointId: punto.id, clientScanId: index ? marca.clientScanId : id(100), anomalias: [],
      confirmado: !index, scannedAt: marca.scannedAt, metodo: 'nfc',
    }), estadoInicial(patrolId));
    estado.cierre = { clientScanId: marca.clientScanId, confirmado: false, cerradaAt: marca.scannedAt,
      scanned: 2, expected: 2, faltantes: [], alertaEnviada: false };
    guardarEstadoRonda(estado);
    const detener = cola.iniciarAutoSync('/api', scope);
    const controller = new AbortController();
    const navegar = jest.fn(), alEsperar = jest.fn();
    try {
      await cola.enviarEscaneo('/api', patrolId, marca, scope);
      const cierre = solicitarCierreResumen({ apiUrl: '/api', estado, puntos, recoveryScope: scope,
        signal: controller.signal, navegar, alEsperar });
      await new Promise(resolve => setImmediate(resolve));
      expect(alEsperar).toHaveBeenCalled();
      expect(fetchApi).not.toHaveBeenCalled();
      expect(cierreDeResumenEnCurso(patrolId, scope)).toBe(true);
      fetchApi.mockResolvedValueOnce(Response.json({ user: { id: guardia, tenantId: empresa, role: 'GUARDIA' } }))
        .mockResolvedValueOnce(Response.json({ results: [{ clientId: marca.clientScanId, status: 'duplicado',
          serverId: id(701), checkpointId: id(602), patrolClosed: true }] }))
        .mockResolvedValueOnce(Response.json({ patrolId, patrolStatus: 'completada' }))
        .mockResolvedValueOnce(Response.json({ id: patrolId, status: 'completada' }));
      offline(false);
      window.dispatchEvent(new Event('online'));
      await cierre;
      expect(fetchApi.mock.calls.map(call => call[0])).toEqual(['/api/auth/session', '/api/sync/push',
        '/api/checklists/patrols/' + patrolId + '/template?includeScanIds=true', '/api/guard/patrols/' + patrolId + '/finish-early']);
      expect(navegar).toHaveBeenCalledTimes(1);
      expect(cola.estadoCola().pendientes).toBe(0);
      expect(cierreDeResumenEnCurso(patrolId, scope)).toBe(false);
    } finally {
      controller.abort();
      detener();
    }
  });
  it('de una cola anterior al registro de autor verifica las rondas y conserva lo que no puede atribuir', async () => {
    const comunes = { queuedAt: marca.scannedAt, estado: 'pendiente', intentos: 0 };
    window.localStorage.setItem(colaLocal, JSON.stringify([
      { ...comunes, clientId: id(0), type: 'scan', payload: marca, patrolId: id(7000) },
      { ...comunes, clientId: id(1), type: 'event', payload: libro },
      { ...comunes, clientId: id(2), type: 'event', payload: { ...libro, clientEventId: id(2) }, patrolId: id(7001) },
    ]));
    const lotes = autorizar();
    offline(false);
    const detener = cola.iniciarAutoSync('/api', scope);
    await cola.sincronizar('/api');
    expect(lotes).toEqual([[id(0)]]);
    expect(JSON.parse(window.localStorage.getItem(colaLocal)!).map((op: { clientId: string }) => op.clientId))
      .toEqual([id(1), id(2)]);
    expect(cola.estadoCola().pendientes).toBe(0);
    detener();
  });
  it('un pánico sin patrulla ni autor se conserva y no se entrega como el guardia siguiente', async () => {
    const panico = { clientEventId: id(3), criticality: 'panico' as const };
    await expect(cola.enviarNovedad('/api', panico)).resolves.toMatchObject({ clase: 'encolado' });
    const lotes = autorizar();
    offline(false);
    const detener = cola.iniciarAutoSync('/api', scope);
    await cola.sincronizar('/api');
    expect(lotes).toEqual([]);
    expect(JSON.parse(window.localStorage.getItem(colaLocal)!)).toContainEqual(expect.objectContaining({ clientId: id(3) }));
    detener();
  });
});

it.each(['directo','cola'])('el acuse de cierre %s invalida el respaldo activo aunque luego falle el portal', async canal => {
  const key = 'sentrycore.guard.active-round.v1';
  const patrolId = id(7000);
  window.localStorage.setItem(key, JSON.stringify({ patrol: { id: patrolId } }));
  if (canal === 'directo') {
    fetchApi.mockResolvedValueOnce(Response.json({ patrol: { id: patrolId, status: 'completada' },
      checkpoint: { id: id(4000), name: 'Acceso' }, scanId: id(6000), anomalies: [],
      progress: { scanned: 1, expected: 1, pct: 100, missedCheckpointIds: [] } }));
    await cola.enviarEscaneo('/api', patrolId, { method: 'nfc', uid: 'tag', clientScanId: id(0) });
  } else {
    encolarEscaneos(1);
    fetchApi.mockResolvedValueOnce(Response.json({ results: [
      { clientId: id(0), status: 'duplicado', serverId: id(6000), checkpointId: id(4000), patrolClosed: true },
    ] }));
    await cola.sincronizar('/api');
  }
  expect(window.localStorage.getItem(key)).toBeNull();
});
