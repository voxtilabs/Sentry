import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import test, { type TestContext } from 'node:test';

const load = createRequire(__filename);
const next = () => new Promise<void>(resolve => setImmediate(resolve));
function espera<T>() {
  let resolver!: (valor: T) => void;
  const fin = new Promise<T>(resolve => { resolver = resolve; });
  return { fin, resolver };
}

// Ejecuta la tarea registrada por el módulo. Solo se sustituyen los puertos de Expo y la red.
function entorno(t: TestContext) {
  let emitir!: (evento: unknown) => Promise<void>;
  let activo = false;
  const location = {
    Accuracy: { High: 4 },
    getBackgroundPermissionsAsync: async () => ({ status: 'granted' }),
    hasStartedLocationUpdatesAsync: async () => activo,
    startLocationUpdatesAsync: async () => { activo = true; },
    stopLocationUpdatesAsync: async () => { activo = false; },
  };
  const loader = Module as unknown as { _load: (nombre: string, ...args: unknown[]) => unknown };
  const original = loader._load;
  loader._load = (nombre, ...args) => {
    if (nombre === 'expo-location') return location;
    if (nombre === 'expo-task-manager') return {
      isTaskDefined: () => false,
      defineTask: (_: string, fn: typeof emitir) => { emitir = fn; },
    };
    if (nombre === '../observability/crash-reporter') return { reportarCaida: async () => {} };
    return original(nombre, ...args);
  };
  const cargar = () => {
    try {
      delete load.cache[load.resolve('./traza-fondo')];
      return load('./traza-fondo') as typeof import('./traza-fondo');
    } finally { loader._load = original; }
  };
  const app = cargar();
  const urls: string[] = [];
  let resultado: () => Promise<Response> = async () => new Response(null, { status: 200 });
  t.mock.method(globalThis, 'fetch', async (url: string) => { urls.push(url); return resultado(); });
  return {
    location, urls, activo: () => activo,
    iniciar: (patrolId: string) => app.iniciarTrazaEnSegundoPlano(15, { patrolId, apiBaseUrl: 'https://example.test/api' }),
    detener: app.detenerTrazaEnSegundoPlano,
    responder: (proximo: typeof resultado) => { resultado = proximo; },
    tick: () => emitir({ data: { locations: [{timestamp: Date.now(), coords: {latitude: 0, longitude: 0}}] } }),
  };
}

for (const siguiente of ['B','A']) {
  test(`un 409 tardío de A no afecta al nuevo inicio de ${siguiente}`, async t => {
    const app = entorno(t);
    const antigua = espera<Response>();
    await app.iniciar('A');
    app.responder(() => antigua.fin);
    const envio = app.tick();
    await app.iniciar(siguiente);
    antigua.resolver(new Response(null, { status: 409 }));
    await envio;
    assert.equal(app.activo(), true);
    app.responder(async () => new Response());
    await app.tick();
    assert.deepEqual(app.urls, ['A', siguiente].map(id => `https://example.test/api/geo/patrols/${id}/track`));
  });
}

test('408, 429, errores 5xx y falta de señal mantienen la traza', async t => {
  const app = entorno(t);
  await app.iniciar('A');
  for (const status of [408, 429, 500, 503, 0]) {
    app.responder(async () => {
      if (!status) throw Error('sin red');
      return new Response(null, { status });
    });
    await app.tick();
    assert.equal(app.activo(), true);
  }
  assert.equal(app.urls.length, 5);
});

for (const status of [401, 403, 404, 409, 410]) {
  test(`el ${status} de la sesión vigente detiene el GPS e invalida callbacks tardíos`, async t => {
    const app = entorno(t);
    await app.iniciar('A');
    app.responder(async () => new Response(null, { status }));
    await app.tick();
    await app.tick();
    assert.equal(app.activo(), false);
    assert.equal(app.urls.length, 1);
  });
}

test('el cierre explícito deja de subir posiciones antes de que Android confirme la baja', async t => {
  const app = entorno(t);
  await app.iniciar('A');
  const fin = app.detener();
  await app.tick();
  await fin;
  await app.tick();
  assert.equal(app.activo(), false);
  assert.equal(app.urls.length, 0);
});

test('cerrar mientras se consulta permiso impide un inicio tardío', async t => {
  const app = entorno(t);
  const permiso = espera<{status: string}>();
  app.location.getBackgroundPermissionsAsync = () => permiso.fin;
  const inicio = app.iniciar('A');
  await next();
  await app.detener();
  permiso.resolver({ status: 'granted' });
  await inicio;
  assert.equal(app.activo(), false);
});

test('el cierre gana aunque Android esté iniciando el servicio', async t => {
  const app = entorno(t);
  const alta = espera<void>();
  const iniciar = app.location.startLocationUpdatesAsync;
  app.location.startLocationUpdatesAsync = async () => { await alta.fin; await iniciar(); };
  const inicio = app.iniciar('A');
  await next();
  const cierre = app.detener();
  await next();
  alta.resolver();
  await Promise.all([inicio, cierre]);
  assert.equal(app.activo(), false);
});
