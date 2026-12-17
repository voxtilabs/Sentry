import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { comprobarPortal, crearRecuperacionWebView, INICIO, type VistaInicio } from './webview-recovery';

const origen = 'https://portal.test';
const archivo = origen + '/sw-tiles.js';
const turno = () => new Promise<void>(resolve => setImmediate(resolve));

function respuesta(url = archivo, tipo = 'text/javascript; charset=utf-8', status = 200, redirected = false) {
  return { status, url, redirected, headers: new Headers({ 'Content-Type': tipo }) } as Response;
}

function preparar(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let vista = INICIO;
  const cambios: VistaInicio[] = [];
  const control = crearRecuperacionWebView(origen, siguiente => {
    cambios.push(siguiente);
    vista = siguiente;
  });
  control.primerPlano(true);
  t.after(control.detener);
  return {
    control, vista: () => vista, cambios,
    avanzar: async (ms: number) => { t.mock.timers.tick(ms); await turno(); },
  };
}

test('solo acepta el archivo público del origen exacto, sin cookies ni datos de sesión', async t => {
  let resultado = respuesta(archivo + '?_=123');
  const fetch = t.mock.method(globalThis, 'fetch', async () => resultado);
  const { signal } = new AbortController();
  assert.equal(await comprobarPortal(origen + '/app/guardia?dato=privado', signal), true);
  const [url, opciones] = fetch.mock.calls[0]!.arguments;
  assert.equal(url, archivo);
  assert.deepEqual(opciones, {
    method: 'HEAD', credentials: 'omit', cache: 'no-store', redirect: 'error',
    headers: { 'Cache-Control': 'no-cache, no-store' }, signal,
  });
  for (resultado of [
    respuesta(archivo, 'text/html'), respuesta('https://otro.test/sw-tiles.js'),
    respuesta(origen + '/acceso'), respuesta(archivo, 'text/javascript', 503),
    respuesta(archivo, 'text/javascript', 200, true), respuesta(''),
  ]) {
    assert.equal(await comprobarPortal(origen, signal), false);
  }
});

test('fallos intermitentes sin eventos de Android esperan cada vez más hasta 30 s', async t => {
  let disponible = false;
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    if (!disponible) throw new Error('DNS');
    return respuesta();
  });
  const { control, avanzar, vista } = preparar(t);
  control.documentoFallido(0, false);
  for (const espera of [1_500, 3_000, 6_000, 12_000, 24_000, 30_000]) {
    const previas = fetch.mock.callCount();
    await avanzar(espera - 1);
    assert.equal(fetch.mock.callCount(), previas);
    await avanzar(1);
    assert.equal(fetch.mock.callCount(), previas + 1);
    assert.equal(vista().generacion, 0);
  }
  disponible = true;
  await avanzar(30_000);
  assert.equal(vista().generacion, 1);
  assert.equal(vista().estado, 'reintentando');
  control.documentoFallido(1, false);
  await avanzar(29_999);
  assert.equal(vista().generacion, 1, 'el archivo público operativo no demuestra que el portal abrió');
  await avanzar(1);
  assert.equal(vista().generacion, 2);
  control.documentoCargado(2);
  await avanzar(150);
  assert.equal(vista().estado, 'lista');
  await avanzar(300_000);
  assert.equal(vista().generacion, 2);
});

test('una comprobación colgada vence aunque fetch no responda a abort. No se pisan solicitudes', async t => {
  let resolver!: (respuesta: Response) => void;
  const pendiente = new Promise<Response>(resolve => { resolver = resolve; });
  const fetch = t.mock.method(globalThis, 'fetch', () => pendiente);
  const { control, avanzar, vista } = preparar(t);
  control.documentoFallido(0, false);
  await avanzar(1_500);
  control.cambioRed();
  control.cambioRed();
  assert.equal(fetch.mock.callCount(), 1);
  const signal = fetch.mock.calls[0]!.arguments[1]?.signal;
  assert.equal(signal?.aborted, false);
  await avanzar(4_000);
  assert.equal(signal?.aborted, true);
  resolver(respuesta());
  await turno();
  assert.equal(vista().generacion, 0, 'llegó tarde una respuesta de la petición vencida');
  await avanzar(3_000);
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(vista().generacion, 1);
});

test('la cámara suspende la comprobación y una respuesta tardía no remonta el WebView', async t => {
  let resolver!: (respuesta: Response) => void;
  const pendiente = new Promise<Response>(resolve => { resolver = resolve; });
  const fetch = t.mock.method(globalThis, 'fetch', () => pendiente);
  const { control, avanzar, vista } = preparar(t);
  control.documentoFallido(0, false);
  await avanzar(1_500);
  control.primerPlano(false);
  resolver(respuesta());
  await avanzar(100_000);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(vista().generacion, 0);
  control.primerPlano(true);
  await turno();
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(vista().generacion, 1);
});

test('un documento lento que llega durante la comprobación se conserva incluso si la señal cambia', async t => {
  let resolver!: (respuesta: Response) => void;
  const pendiente = new Promise<Response>(resolve => { resolver = resolve; });
  const fetch = t.mock.method(globalThis, 'fetch', () => pendiente);
  const { control, avanzar, vista } = preparar(t);
  await avanzar(8_000);
  assert.equal(vista().estado, 'esperando');
  control.documentoCargado(0);
  control.cambioRed();
  resolver(respuesta());
  await turno();
  await avanzar(150);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(vista().generacion, 0);
  assert.equal(vista().estado, 'lista');
});

test('primer plano tras muerte del motor y reintento manual descartan eventos de generaciones anteriores', async t => {
  const { control, avanzar, vista } = preparar(t);
  control.primerPlano(false);
  control.motorCerrado(0);
  assert.equal(vista().generacion, 0);
  control.primerPlano(true);
  assert.equal(vista().generacion, 1);
  control.motorCerrado(1);
  assert.equal(vista().estado, 'detenida');
  control.reintentar();
  control.motorCerrado(1);
  control.documentoFallido(1, true);
  control.documentoCargado(2);
  await avanzar(150);
  assert.equal(vista().generacion, 2);
  assert.equal(vista().estado, 'lista');
});

test('una segunda pérdida aislada del motor tras varios minutos de uso se sigue recuperando', async t => {
  const { control, avanzar, vista } = preparar(t);
  control.motorCerrado(0);
  control.documentoCargado(1);
  await avanzar(180_000);
  assert.equal(vista().estado, 'lista');
  control.motorCerrado(1);
  assert.equal(vista().generacion, 2);
  assert.equal(vista().estado, 'abriendo');
});

test('un arranque silencioso usa la copia una sola vez si la red tampoco responde', async t => {
  t.mock.method(globalThis, 'fetch', () => new Promise<Response>(() => {}));
  const { control, avanzar, vista } = preparar(t);
  await avanzar(8_000);
  await avanzar(4_000);
  assert.equal(vista().generacion, 1);
  assert.equal(vista().respaldo, true);
  control.documentoFallido(1, true);
  await avanzar(120_000);
  assert.equal(vista().generacion, 1);
});

test('se despierta con el respaldo si se pierde la navegación mientras está bloqueado', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw Error('sin DNS'); });
  const { control, avanzar, vista } = preparar(t);
  control.documentoCargado(0);
  await avanzar(100);
  control.primerPlano(false);
  control.documentoFallido(0, true);
  await avanzar(80_000);
  assert.equal(vista().generacion, 0);
  control.primerPlano(true);
  assert.equal(vista().respaldo, true);
  control.documentoCargado(1);
  await avanzar(120);
  assert.equal(vista().estado, 'lista');
  assert.equal(fetch.mock.callCount(), 0);
});

test('un motor perdido por segunda vez se recupera una sola vez al desbloquear pasado el enfriamiento', async t => {
  const { control, avanzar, vista } = preparar(t);
  control.motorCerrado(0);
  control.motorCerrado(1);
  await avanzar(59_999);
  assert.equal(vista().generacion, 1);
  control.primerPlano(false);
  await avanzar(200_000);
  assert.equal(vista().generacion, 1);
  control.primerPlano(true);
  control.primerPlano(true);
  control.documentoCargado(2);
  await avanzar(120);
  assert.equal(vista().generacion, 2);
  assert.equal(vista().estado, 'lista');
});
