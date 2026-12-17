import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { crearEscuchaLogin } from '../nfc/login-reader';

const portal = new URL('https://example.test/');
const turno = () => new Promise<void>(done => setImmediate(done));
const source = ts.transpileModule(
  readFileSync(join(__dirname, '../../App.tsx'), 'utf8') + '\nexport { AppShell };',
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } },
).outputText;

// Ejecuta la conexión de App.tsx con el WebView instalado. Solo se sustituyen
// los módulos que dependen del teléfono y el montaje de los hooks de React.
function montar(t: TestContext, conRed = false, login?: ReturnType<typeof crearEscuchaLogin>) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  let consultas = 0, envios = 0, cancelaciones = 0, cierres = 0, lecturasRuta = 0;
  const motivos: Array<string | undefined> = [];
  const eventos = new Map<string, Set<(estado: string) => void>>();
  let conexion!: (estado: {isConnected: boolean; isInternetReachable: boolean}) => void;
  const reportes: string[] = [];
  const red = { isConnected: conRed, isInternetReachable: conRed };
  const AppState = {
    currentState: 'active',
    addEventListener: (tipo: string, fn: (estado: string) => void) => {
      const oyentes = eventos.get(tipo) ?? new Set();
      eventos.set(tipo, oyentes);
      oyentes.add(fn);
      return { remove() { oyentes.delete(fn); } };
    },
  };
  const Network = {
    getNetworkStateAsync: async () => { consultas++; return red; },
    addNetworkStateListener: (fn: typeof conexion) => { conexion = fn; return { remove() {} }; },
  };
  const requerir = createRequire(import.meta.url);
  const componentes: Record<string, unknown> = {};
  let cursor = 0;
  const hooks: Array<{ valor: unknown; deps?: readonly unknown[]; limpiar?: () => void }> = [];
  const guardar = (crear: () => unknown, deps: readonly unknown[], efecto = false) => {
    const id = cursor++;
    const anterior = hooks[id];
    if (!anterior || deps.some((item, i) => item !== anterior.deps?.[i])) {
      anterior?.limpiar?.();
      const valor = crear();
      hooks[id] = { valor, deps, limpiar: efecto && typeof valor === 'function' ? () => valor() : undefined };
    }
    return hooks[id]!.valor;
  };
  const react = {
    useMemo: guardar,
    useRef: (current: unknown) => guardar(() => ({ current }), []),
    useCallback: (fn: unknown, deps: unknown[]) => guardar(() => fn, deps),
    useEffect: (fn: () => unknown, deps: unknown[]) => guardar(fn, deps, true),
    useState: (valor: unknown) => {
      const id = cursor;
      const actual = guardar(() => typeof valor === 'function' ? valor() : valor, []);
      return [actual, (nuevo: unknown) => { hooks[id]!.valor = typeof nuevo === 'function' ? nuevo(hooks[id]!.valor) : nuevo; }];
    },
  };
  let vista!: {
    key: number;
    injectedJavaScript: string;
    source: { uri: string };
    onError: (evento: typeof dns) => void;
    onLoad: (evento: typeof carga) => void;
    onLoadStart: (evento: typeof carga) => void;
    onNavigationStateChange: (navegacion: { url: string }) => void;
    onHttpError: (evento: { nativeEvent: { statusCode: number; url: string } }) => void;
    onRenderProcessGone: (evento: { nativeEvent: { didCrash: boolean } }) => void;
  };
  let textos: string[] = [];
  const jsx = (tipo: string, props: Record<string, unknown>, key: number) => {
    if (tipo === 'WebView') vista = { ...props, key } as typeof vista;
    if (tipo === 'Text' && typeof props.children === 'string') textos.push(props.children);
    return null;
  };
  const modulos: Record<string, unknown> = {
    react, 'react/jsx-runtime': { jsx, jsxs: jsx },
    'react-native-webview': { WebView: 'WebView' }, 'expo-network': Network,
    'react-native': { AppState, Text: 'Text', StyleSheet: { create: Object }, useWindowDimensions: () => ({ fontScale: 2 }) },
    './src/geo/reference-native': { stopReference() {} },
    './package.json': { default: { version: 'test' } },
    './src/bridge': { crearPuenteNativo: () => ({ guionPrevio: '', detener() { cierres++; }, notificarConexion() {}, cerrarLecturaDocumento: () => { cierres++; } }) },
    './src/bridge/default-handlers': { normalizarConexion: (estado: typeof red) => ({ enLinea: estado.isConnected }) },
    './src/nfc/handlers': { crearManejadoresNfc: () => ({ cancelarEscaneo: () => { cancelaciones++; } }) },
    './src/nfc/login-nfc-listener': {
      iniciarEscuchaNfcLogin: login?.iniciar ?? (() => {}),
      detenerEscuchaNfcLogin: login?.detener ?? (() => {}),
    },
    './src/qr/camara': { crearCamaraQr: () => ({}) },
    './src/visits/ocr-camera': { crearCamaraOcr: () => ({}) },
    './src/visits/public-vehicle': { crearConsultaPublica: () => ({}) },
    './src/offline/sync-task': { registrarSincronizacionBackground: async () => {} },
    './src/offline/sync-queue': { sincronizarCola: async (motivo?: string) => { motivos.push(motivo); envios++; } },
    './src/offline/route-store': { leerRutaOffline: async () => { lecturasRuta++; } },
    './src/observability/crash-reporter': { reportarCaida: async (e: Error) => { reportes.push(e.message); } },
  };
  new Function('exports', 'require', source)(componentes, (nombre: string) =>
    nombre.startsWith('./src/observability/webview-recovery') ? requerir('./webview-recovery') : modulos[nombre] ?? {});
  const render = () => {
    cursor = 0;
    textos = [];
    (componentes.AppShell as (props: { portal: URL }) => void)({ portal });
    return { vista, textos: textos.join(' ') };
  };
  render();
  t.after(() => { for (const hook of hooks) hook.limpiar?.(); });
  return {
    render, estado: () => ({ envios, motivos, consultas, cancelaciones, cierres, lecturasRuta, reportes }),
    cambiar: (estado: string) => {
      AppState.currentState = estado;
      eventos.get('change')?.forEach(accion => accion(estado));
    },
    foco: (tipo: 'blur' | 'focus') => eventos.get(tipo)?.forEach(accion => accion(AppState.currentState)),
    red: (disponible: boolean) => conexion({ isConnected: disponible, isInternetReachable: disponible }),
  };
}

const dns = { preventDefault() {}, nativeEvent: { code: -2, description: 'net::ERR_NAME_NOT_RESOLVED', url: portal.href } };
const carga = { nativeEvent: { url: portal.href } };
const respuesta = { status: 200, url: portal.origin + '/sw-tiles.js', headers: new Headers({ 'Content-Type': 'application/javascript' }) } as Response;

for (const via of ['ajustes', 'panel rápido'] as const) {
  test(`activar NFC en ${via} recupera solo el login visible y descarta lecturas al perder el foco`, async t => {
    let activo = false, pedidos = 0, lecturas = 0, cancelaciones = 0;
    let entregar!: () => void;
    const login = crearEscuchaLogin({
      start: async () => {}, supported: async () => true, enabled: async () => activo, reserve: async () => {},
      request: () => new Promise(resolve => { pedidos++; entregar = resolve; }),
      read: async () => { lecturas++; return null; },
      cancel: async () => { cancelaciones++; }, confirm() {},
    });
    const app = montar(t, false, login);
    const salir = () => via === 'ajustes' ? app.cambiar('background') : app.foco('blur');
    const volver = () => via === 'ajustes' ? app.cambiar('active') : app.foco('focus');
    app.render().vista.onLoad(carga);
    t.mock.timers.tick(150);
    app.render();
    await turno();
    assert.equal(pedidos, 0);
    salir();
    activo = true;
    volver();
    app.foco('focus');
    await turno();
    assert.equal(pedidos, 1, 'activar NFC y recuperar el foco habilita el lector una sola vez');
    salir();
    entregar();
    await turno();
    assert.equal(lecturas, 0);
    assert.equal(cancelaciones, 1);
    volver();
    await turno();
    assert.equal(pedidos, 2);
    app.render().vista.onNavigationStateChange({ url: portal.origin + '/app/guardia' });
    app.render();
    salir();
    volver();
    await turno();
    assert.equal(pedidos, 2, 'no reactivar el lector del login en una ronda');
    assert.equal(cancelaciones, 2);
  });
}

test('Android sin red no bloquea una comprobación real ni la apertura automática tras el DNS', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => respuesta);
  const app = montar(t);
  const { vista } = app.render();
  // RNCWebViewClient emite un final sintético justo antes de onError.
  vista.onLoad(carga);
  vista.onError(dns);
  const respaldo = app.render().vista;
  respaldo.onLoad(carga);
  respaldo.onError(dns);
  const espera = app.render().textos;
  await turno();
  t.mock.timers.tick(3_000);
  await turno();
  assert.equal(fetch.mock.callCount(), 1);
  const siguiente = app.render();
  assert.equal(siguiente.vista.key, 2);
  assert.equal(siguiente.vista.source.uri, portal.href);
  assert.equal(siguiente.textos, espera, 'el reintento no debe destapar el WebView');
  assert.match(espera, /SentryCore/);
  assert.doesNotMatch(espera, /ERR_|DNS|HTTP|c[oó]digo|portal/i);
  assert.equal(app.estado().lecturasRuta, 0, 'la ruta antigua no prueba quién usa el teléfono');
  siguiente.vista.onLoad(carga);
  t.mock.timers.tick(150);
  assert.equal(app.render().textos, '');
});

test('sin evento de red y con señal falsa se vuelve a revisar la cola al recuperar primer plano', async t => {
  const app = montar(t);
  app.render().vista.onLoad(carga);
  t.mock.timers.tick(150);
  await turno();
  const inicial = app.estado().envios;
  app.cambiar('background');
  t.mock.timers.tick(60_000);
  assert.equal(app.estado().envios, inicial);
  app.cambiar('active');
  await turno();
  assert.equal(app.estado().envios, inicial + 1);
  assert.equal(app.estado().cancelaciones, 1);
  assert.equal(app.estado().consultas, 2);
  t.mock.timers.tick(20_000);
  await turno();
  assert.equal(app.estado().envios, inicial + 2);
  assert.equal(app.render().vista.key, 0);
});

test('502 seguido de onPageFinished permite abrir la copia local una vez, sin consultar al servidor', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => respuesta);
  const app = montar(t);
  const original = app.render().vista;
  original.onHttpError({ nativeEvent: { statusCode: 502, url: portal.href } });
  original.onLoad(carga);
  t.mock.timers.tick(150);
  const protegido = app.render();
  assert.match(protegido.textos, /SentryCore/);
  assert.equal(protegido.vista.source.uri, portal.origin + '/ronda-sin-conexion?reanudar=1');
  protegido.vista.onLoad(carga);
  t.mock.timers.tick(150);
  app.red(false);
  app.red(true);
  app.cambiar('background');
  app.cambiar('active');
  t.mock.timers.tick(60_000);
  await turno();
  assert.equal(app.render().textos, '');
  assert.equal(app.render().vista.key, 1);
  assert.equal(fetch.mock.callCount(), 0);
});

test('un motor cerrado libera NFC y se recrea una vez incluso sin señal. Tras otro fallo espera un minuto', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => respuesta);
  const app = montar(t);
  const original = app.render().vista;
  original.onLoad(carga);
  t.mock.timers.tick(150);
  original.onRenderProcessGone({ nativeEvent: { didCrash: false } });
  const recuperado = app.render().vista;
  assert.equal(recuperado.key, 1);
  assert.equal(app.estado().cierres, 1);
  recuperado.onRenderProcessGone({ nativeEvent: { didCrash: true } });
  t.mock.timers.tick(59_999);
  await turno();
  assert.equal(app.render().vista.key, 1);
  assert.equal(app.estado().cierres, 2);
  assert.deepEqual(app.estado().reportes, ['WebViewRendererKilled', 'WebViewRendererCrash']);
  assert.equal(fetch.mock.callCount(), 0);
  assert.match(app.render().textos, /Reintentar/);
  t.mock.timers.tick(1);
  assert.equal(app.render().vista.key, 2);
  app.render().vista.onLoad(carga);
  t.mock.timers.tick(120);
  assert.equal(app.render().textos, '');
});

test('los errores de API y recursos y los cambios de red no reabren un formulario operativo', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => respuesta);
  const app = montar(t, true);
  const { vista } = app.render();
  vista.onLoad(carga);
  t.mock.timers.tick(150);
  for (const [path, statusCode] of [
    ['/api/guard/home', 503], ['/_next/static/portal.js', 502], ['/?_rsc=1', 503],
    ['/', 401], ['/', 403], ['https://otro.test/', 502],
  ] as const) {
    vista.onHttpError({ nativeEvent: { statusCode, url: new URL(path, portal.href).href } });
  }
  vista.onError({ preventDefault() {}, nativeEvent: { code: -3, description: 'ERR_ABORTED', url: portal.href } });
  for (let i = 0; i < 2; i++) {
    app.cambiar('background');
    app.red(false);
    app.cambiar('active');
    app.red(true);
    t.mock.timers.tick(60_000);
    await turno();
  }
  assert.equal(app.estado().cancelaciones, 2);
  assert.equal(app.render().vista.key, 0);
  assert.equal(app.render().textos, '');
  assert.equal(fetch.mock.callCount(), 0);
});

test('Android puede informar modo avión con ERROR_UNKNOWN en lugar de un código DNS', t => {
  const app = montar(t);
  const inicial = app.render().vista;
  inicial.onError({
    preventDefault() {},
    nativeEvent: { code: -1, description: 'net::ERR_INTERNET_DISCONNECTED', url: portal.href },
  });
  const respaldo = app.render().vista;
  assert.equal(respaldo.source.uri, portal.origin + '/ronda-sin-conexion?reanudar=1');
  respaldo.onLoad(carga);
  t.mock.timers.tick(150);
  assert.equal(app.render().textos, '');
});

test('cancelar una primera navegación no revela un WebView vacío tras el final sintético', t => {
  const app = montar(t);
  const inicial = app.render().vista;
  inicial.onLoad(carga);
  inicial.onError({
    preventDefault() {},
    nativeEvent: { code: -3, description: 'net::ERR_ABORTED', url: portal.href },
  });
  t.mock.timers.tick(150);
  assert.match(app.render().textos, /SentryCore/);
  inicial.onLoad(carga);
  t.mock.timers.tick(150);
  assert.equal(app.render().textos, '');
});

// WebView conserva HTML de versiones anteriores entre actualizaciones del APK.
// Ejecutar exactamente el guion posterior a la carga, sin modificar ese HTML.
function anterior(t: TestContext) {
  const guion = montar(t).render().vista.injectedJavaScript;
  let pulsaciones = 0;
  const boton = { textContent: 'Volver a conectar', disabled: false, click() { pulsaciones++; } };
  const titulo = { textContent: 'Sin conexión' };
  const estado = { nuevo: false, formulario: false, ronda: false, conectado: false };
  const tarjeta = { querySelector: (s: string) => s.includes('button') ? boton : titulo };
  const location = { href: portal.origin + '/ronda-sin-conexion?reanudar=1' };
  const document = {
    hidden: false, addEventListener() {}, removeEventListener() {},
    querySelector(s: string) {
      if (s.includes('data-guard-offline')) return estado.nuevo ? {} : null;
      if (s.includes('form')) return estado.formulario ? {} : null;
      return s.includes('management-card') && !estado.ronda ? tarjeta : null;
    },
  };
  const memoria = new Map<string, string>();
  const sessionStorage = { getItem: (k: string) => memoria.get(k) ?? null, setItem: (k: string, v: string) => memoria.set(k, v) };
  const fetch = t.mock.fn(async (_url: string, _opciones: RequestInit) => {
    if (!estado.conectado) throw new Error('gateway');
    return respuesta;
  });
  function abrir() {
    const window = { addEventListener() {}, removeEventListener() {} };
    const entorno = vm.createContext({
      window: Object.assign(window, { top: window }), location, document, navigator: { onLine: false },
      fetch, Date, setTimeout, clearTimeout, sessionStorage, AbortController,
    });
    vm.runInContext(guion, entorno);
    vm.runInContext(guion, entorno);
  }
  return {
    abrir, estado, document, location, boton, titulo, fetch, pulsaciones: () => pulsaciones,
    avanzar: async (ms: number) => { t.mock.timers.tick(ms); await turno(); },
  };
}

test('el aviso vacío heredado recupera con señal falsa sin disparar una recarga repetida', async t => {
  const caso = anterior(t);
  caso.abrir();
  await caso.avanzar(2_000);
  assert.equal(caso.fetch.mock.callCount(), 1);
  assert.equal(caso.pulsaciones(), 0);
  caso.estado.conectado = true;
  await caso.avanzar(5_000);
  assert.equal(caso.pulsaciones(), 1);
  const [url, opciones] = caso.fetch.mock.calls[0]!.arguments;
  assert.equal(url, portal.origin + '/sw-tiles.js');
  assert.equal(opciones.credentials, 'omit');
  assert.equal(opciones.method, 'HEAD');
  assert.equal(opciones.cache, 'no-store');
  assert.equal(opciones.redirect, 'error');
  caso.abrir();
  await caso.avanzar(15_000);
  assert.equal(caso.pulsaciones(), 1, 'el portal puede estar disponible mientras la API sigue caída');
});

test('la comprobación antigua se descarta si se abrió una tarea mientras se esperaba respuesta', async t => {
  const caso = anterior(t);
  caso.estado.conectado = true;
  caso.abrir();
  t.mock.timers.tick(2_000);
  assert.equal(caso.fetch.mock.callCount(), 1);
  caso.estado.formulario = true;
  await turno();
  assert.equal(caso.pulsaciones(), 0);
});

test('la actualización no interviene en un turno, pantalla nueva, otro origen o controles ajenos', async t => {
  const caso = anterior(t);
  caso.estado.conectado = true;
  const href = caso.location.href;
  for (const url of [portal.href, href + '&extra=1', href.replace('example.test', 'otro.test')]) {
    caso.location.href = url;
    caso.abrir();
    await caso.avanzar(2_000);
  }
  caso.location.href = href;
  for (const estado of ['nuevo', 'formulario', 'ronda'] as const) {
    caso.estado[estado] = true;
    caso.abrir();
    await caso.avanzar(2_000);
    caso.estado[estado] = false;
  }
  caso.boton.textContent = 'Iniciar ronda';
  caso.abrir();
  await caso.avanzar(2_000);
  assert.equal(caso.fetch.mock.callCount(), 0);
  assert.equal(caso.pulsaciones(), 0);
});

test('al volver la red con la app oculta reactiva una vez la cola cifrada y mantiene la vista quieta', async t => {
  const app = montar(t);
  const inicial = app.render().vista;
  inicial.onLoad(carga);
  await turno();
  app.red(false);
  app.cambiar('background');
  const envios = app.estado().envios;
  app.red(true);
  app.red(true);
  await turno();
  assert.equal(app.estado().envios, envios + 1);
  assert.equal(app.estado().motivos.at(-1), 'reconexion');
  t.mock.timers.tick(60_000);
  await turno();
  assert.equal(app.estado().envios, envios + 1, 'sin sondeo permanente mientras la app está al fondo');
  assert.equal(app.render().vista.source.uri, inicial.source.uri);
  app.cambiar('active');
  await turno();
  assert.ok(app.estado().envios > envios + 1);
});
