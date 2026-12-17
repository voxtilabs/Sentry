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
    localStorage: { getItem: (k: string) => datos.get(k) ?? null, setItem: (k: string, v: string) => datos.set(k, v) },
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
