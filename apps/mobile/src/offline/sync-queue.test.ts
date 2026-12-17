import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import type { EncolarSyncPayload, OperacionSyncNativa } from './sync-queue';

const destino = { apiUrl: 'https://demo.test/api', portalOrigin: 'https://demo.test' };
const sesion = { actorId: 'guardia-1', tenantId: 'empresa-1', sites: [{ id: 'recinto-1' }] };
const identidad = { expectedActorId: sesion.actorId, expectedTenantId: sesion.tenantId };
const usuario = { id: sesion.actorId, tenantId: sesion.tenantId, role: 'GUARDIA' };
const fecha = '2026-12-14T12:00:00.000Z';
function visita(clientId: string, cambios: Record<string, unknown> = {}): EncolarSyncPayload {
  return { ...destino, operation: {
    clientId, type: 'visit', queuedAt: fecha,
    payload: { ...identidad, clientVisitId: clientId, siteId: 'recinto-1', enteredAt: fecha, ...cambios },
  } };
}
function salida(clientId: string, sitio?: string): EncolarSyncPayload {
  return { ...destino, operation: {
    clientId, type: 'visit-exit', queuedAt: fecha,
    payload: { ...identidad, visitId: 'server-' + clientId, exitedAt: fecha, _localSiteId: sitio },
  } };
}
function panico(clientId: string): EncolarSyncPayload {
  return { ...destino, operation: {
    clientId, type: 'event', queuedAt: fecha,
    payload: { ...identidad, clientEventId: clientId, criticality: 'panico', reportedAt: '2026-12-14T11:59:59.000Z' },
  } };
}
const aplicado = (ids: string[]) => Response.json({
  results: ids.map(clientId => ({ clientId, status: 'aplicado', serverId: 'server-' + clientId })),
});

function modulo<T>(ruta: string, dependencias: Record<string, unknown>, peticion?: unknown): T {
  const code = ts.transpileModule(readFileSync(new URL(ruta, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {} as T;
  new Function('require', 'exports', 'fetch', code)(
    (nombre: string) => dependencias[nombre], exports, peticion);
  return exports;
}

// Se ejecuta el SQL real de ruta y cola. SQLite de Node no implementa SQLCipher.
function fixture(
  server: (ids: string[]) => Response | Promise<Response> = aplicado,
  control: (url: string) => Response = () => Response.json(sesion),
  archivo = ':memory:',
) {
  const sqlite = new DatabaseSync(archivo);
  const db = {
    execAsync: async (sql: string) => sqlite.exec(sql),
    runAsync: async (sql: string, ...args: string[]) => sqlite.prepare(sql).run(...args),
    getAllAsync: async (sql: string, ...args: string[]) => sqlite.prepare(sql).all(...args),
    getFirstAsync: async (sql: string, ...args: string[]) => sql === 'PRAGMA cipher_version'
      ? { cipher_version: 'simulada' } : sqlite.prepare(sql).get(...args) ?? null,
    withExclusiveTransactionAsync: async () => { throw Error('SQLCipher: conexión nueva sin clave'); },
  };
  const rutas = modulo<typeof import('./route-store')>('./route-store.ts', {
    'expo-crypto': {},
    'expo-secure-store': { getItemAsync: async () => 'a'.repeat(64) },
    'expo-sqlite': { openDatabaseAsync: async () => db },
  });
  const pedidos: string[][] = [];
  const enviadas: OperacionSyncNativa[] = [];
  const llamadas: string[] = [];
  const consultasRondas: string[][] = [];
  const rondas = { propias: (ids: string[]) => ids };
  const fetchMock = async (url: string, options: RequestInit) => {
    llamadas.push(url);
    assert.equal(options.credentials, 'include');
    if (!url.endsWith('/sync/push')) {
      if (!url.endsWith('/auth/refresh')) assert.equal(options.cache, 'no-store');
      if (url.endsWith('/checklists/patrols/recovery-scope')) {
        assert.equal(options.method, 'POST');
        const body = JSON.parse(String(options.body)) as { patrolIds: string[] };
        assert.deepEqual(Object.keys(body), ['patrolIds']);
        consultasRondas.push(body.patrolIds);
        return Response.json({ patrolIds: rondas.propias(body.patrolIds) });
      }
      return control(url);
    }
    const { operations } = JSON.parse(String(options.body)) as { operations: OperacionSyncNativa[] };
    enviadas.push(...operations);
    const ids = operations.map(op => op.clientId);
    pedidos.push(ids);
    return server(ids);
  };
  const cola = modulo<typeof import('./sync-queue')>('./sync-queue.ts', { './route-store': rutas }, fetchMock);
  const encolar = (clientId: string) => cola.encolarOperacion({
    ...destino,
    operation: { type: 'scan', clientId, patrolId: 'ronda', payload: {}, queuedAt: '2026-12-14T12:01:00.000Z' },
  });
  return { sqlite, pedidos, encolar, sync: cola.sincronizarCola, escribir: cola.encolarOperacion,
    rutas, cola, enviadas, llamadas, rondas, consultasRondas };
}

function puente(f: ReturnType<typeof fixture>) {
  const { crearManejadoresNfc } = modulo<typeof import('../nfc/handlers')>('../nfc/handlers.ts', {
    '../bridge/default-handlers': { crearManejadoresBase: () => ({}) },
    './nfc-reader': { crearLectorNfc: () => ({}) },
    '../offline/route-store': f.rutas,
    '../offline/sync-queue': f.cola,
    '../security/device-signature': { registrarClaveDispositivo: async () => 'dispositivo' },
    '../geo/traza': {},
  });
  return crearManejadoresNfc({} as never, {} as never);
}

test('no vuelve a transmitir marcas aplicadas o duplicadas tras reconectar', async t => {
  const f = fixture(ids => Response.json({ results: ids.map((clientId, i) => ({
    clientId, serverId: 'server-' + clientId, status: i % 2 ? 'aplicado' : 'duplicado',
  })) }));
  t.after(() => f.sqlite.close());
  for (let i = 0; i < 16; i++) await f.encolar(String(i));
  assert.deepEqual(await f.sync(), { procesadas: 16, pendientes: 0 });
  for (let n = 0; n < 260; n++) await f.sync();
  assert.equal(f.pedidos.length, 1);
});

test('conserva respuestas incompletas o desconocidas y guarda rechazos sin reenviarlos', async t => {
  const f = fixture(() => Response.json({ results: [
    { clientId: 'a', status: 'aplicado', serverId: 'server-a' }, { clientId: 'b', status: 'rechazado', reason: 'prueba' },
    { clientId: 'c', status: 'pendiente' }, { clientId: 'otro', status: 'duplicado' },
  ] }));
  t.after(() => f.sqlite.close());
  for (const id of ['a', 'b', 'c', 'd', 'e']) await f.encolar(id);
  f.sqlite.exec("UPDATE sync_queue SET operation_json='{' WHERE client_id='e'");
  assert.deepEqual(await f.sync(), { procesadas: 2, pendientes: 2 });
  await f.sync();
  assert.equal(f.pedidos.length, 1);
  const rows = f.sqlite.prepare('SELECT client_id, state FROM sync_queue ORDER BY client_id').all();
  assert.deepEqual(rows.map(row => [row.client_id, row.state]),
    [['b','rechazada'],['c','pendiente'],['d','pendiente'],['e','rechazada']]);
});

test('un 503 programa el reintento sin perder la marca ni repetir de inmediato', async t => {
  const f = fixture(() => new Response(null, { status: 503 }));
  t.after(() => f.sqlite.close());
  await f.encolar('a');
  await assert.rejects(f.sync(), /sync_503/);
  assert.equal(f.sqlite.prepare('SELECT attempts FROM sync_queue').get()?.attempts, 1);
  assert.deepEqual(await f.sync(), { procesadas: 0, pendientes: 1 });
  assert.equal(f.pedidos.length, 1);
});

test('la señal vuelve antes de los 4 s del reintento de portería y el registro no espera al desbloqueo', async t => {
  let conRed = false;
  const f = fixture(aplicado, () => {
    if (!conRed) throw new TypeError('Network request failed');
    return Response.json(sesion);
  });
  t.after(() => f.sqlite.close());
  await f.escribir(visita('a'));
  await assert.rejects(f.sync(), /Network request failed/);
  assert.deepEqual(await f.sync(), { procesadas: 0, pendientes: 1 });
  conRed = true;
  assert.deepEqual(await f.sync('reconexion'), { procesadas: 1, pendientes: 0 });
  await f.sync('reconexion');
  assert.deepEqual(f.pedidos, [['a']]);
});

test('una reconexión durante un fetch fallido espera ese lote y reintenta una sola vez', async t => {
  let cortar!: (e: Error) => void;
  let avisar!: () => void;
  const iniciado = new Promise<void>(resolver => { avisar = resolver; });
  const f = fixture(ids => {
    if (f.pedidos.length > 1) return aplicado(ids);
    return new Promise<Response>((_, rechazar) => { cortar = rechazar; avisar(); });
  });
  t.after(() => f.sqlite.close());
  await f.encolar('a');
  const primero = f.sync();
  await iniciado;
  const reanuda = f.sync('reconexion');
  const repetida = f.sync('reconexion');
  cortar(new TypeError('Network request failed'));
  await assert.rejects(primero, /Network request failed/);
  assert.deepEqual(await reanuda, { procesadas: 1, pendientes: 0 });
  await repetida;
  assert.deepEqual(f.pedidos, [['a'], ['a']]);
});

test('recuperar la señal mantiene las esperas por HTTP 401, 429 y 503', async t => {
  for (const status of [401, 429, 503]) {
    const f = fixture(() => new Response(null, { status }), () => new Response(null, { status }));
    t.after(() => f.sqlite.close());
    await f.encolar('a');
    await assert.rejects(f.sync());
    const llamadas = f.llamadas.length;
    assert.deepEqual(await f.sync('reconexion'), { procesadas: 0, pendientes: 1 });
    assert.equal(f.llamadas.length, llamadas);
  }
});

test('abrir una cola anterior conserva fila, intentos y plazo, también al recobrar red', async t => {
  const f = fixture();
  t.after(() => f.sqlite.close());
  f.sqlite.exec(`CREATE TABLE sync_queue (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, client_id TEXT NOT NULL UNIQUE,
    api_url TEXT NOT NULL, portal_origin TEXT NOT NULL, operation_json TEXT NOT NULL,
    queued_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pendiente', rejection_reason TEXT)`);
  f.sqlite.prepare(`INSERT INTO sync_queue (client_id, api_url, portal_origin, operation_json, queued_at, attempts, next_attempt_at)
    VALUES (?, ?, ?, ?, ?, 3, '2099-01-01')`).run('a', destino.apiUrl, destino.portalOrigin, JSON.stringify(visita('a').operation), fecha);
  assert.deepEqual(await f.sync('reconexion'), { procesadas: 0, pendientes: 1 });
  const fila = f.sqlite.prepare('SELECT * FROM sync_queue').get()!;
  assert.equal(fila.attempts, 3);
  assert.equal(fila.retry_on_network, 0);
  assert.equal(fila.next_attempt_at, '2099-01-01');
  f.sqlite.exec("UPDATE sync_queue SET next_attempt_at='2000-01-01'");
  assert.deepEqual(await f.sync(), { procesadas: 1, pendientes: 0 });
});

test('no borra una marca por acuse contradictorio o sin identificador del servidor', async t => {
  const f = fixture(() => Response.json({ results: [
    { clientId: 'a', status: 'aplicado', serverId: 'server-a' },
    { clientId: 'a', status: 'rechazado' },
    { clientId: 'b', status: 'duplicado' },
  ] }));
  t.after(() => f.sqlite.close());
  await f.encolar('a');
  await f.encolar('b');
  assert.deepEqual(await f.sync(), { procesadas: 0, pendientes: 2 });
});

test('un acuse positivo exige la misma operación pendiente en el mismo destino', async t => {
  const f = fixture();
  t.after(() => f.sqlite.close());
  const original = visita('entrada');
  assert.equal(await f.escribir(original), true);
  assert.equal(await f.escribir(visita('entrada')), true);
  assert.equal(await f.escribir({ ...original, apiUrl: 'https://otro.test/api' }), false);
  assert.equal(await f.escribir({ ...original, portalOrigin: 'https://otro.test' }), false);
  assert.equal(await f.escribir(visita('entrada', { siteId: 'otro' })), false);
  assert.equal(await f.escribir({ ...original, operation: { ...original.operation, queuedAt: 'otra-fecha' } }), false);
  assert.equal(await f.escribir(visita('id', { clientVisitId: 'otro-id' })), false);
  assert.equal(await f.escribir(visita('sin-actor', { expectedActorId: undefined })), false);
  f.sqlite.exec("UPDATE sync_queue SET state = 'rechazada'");
  assert.equal(await f.escribir(original), false);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM sync_queue').get()?.n, 1);
  f.sqlite.exec('PRAGMA query_only = ON');
  await assert.rejects(f.escribir(visita('sin-espacio')));
});

test('al cerrar sesión se borra la ruta y el envío sigue reservado al titular tras reiniciar', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'sentrycore-cola-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const archivo = join(dir, 'operacion.db');
  const f = fixture(aplicado, undefined, archivo);
  const manejadores = puente(f);
  try {
    await manejadores.guardarRutaOffline({
      patrolId: 'ronda', status: 'en_curso', siteName: 'recinto', routeName: 'ruta',
      scheduledStartAt: fecha, scheduledEndAt: fecha, estimatedDurationMin: 60, checkpoints: [],
    });
    await manejadores.encolarSync(visita('entrada'));
    await manejadores.borrarRutaOffline();
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM active_route').get()?.n, 0);
  } finally { f.sqlite.close(); }
  let actorId = 'relevo';
  const nuevo = fixture(aplicado, () => Response.json({ ...sesion, actorId }), archivo);
  t.after(() => nuevo.sqlite.close());
  assert.deepEqual(await nuevo.sync(), { procesadas: 0, pendientes: 1 });
  assert.deepEqual(nuevo.pedidos, []);
  actorId = sesion.actorId;
  await puente(nuevo).registrarFirma(destino);
  assert.deepEqual(await nuevo.sync(), { procesadas: 1, pendientes: 0 });
  assert.deepEqual(nuevo.enviadas, [visita('entrada').operation]);
});

test('envía solo entradas y salidas del guardia, empresa y recinto, sin el metadato local', async t => {
  const f = fixture();
  t.after(() => f.sqlite.close());
  await f.escribir(visita('a'));
  await f.escribir(visita('b', { expectedActorId: 'guardia-2' }));
  await f.escribir(visita('c', { expectedTenantId: 'empresa-2' }));
  await f.escribir(visita('d', { siteId: 'recinto-2' }));
  await f.escribir(salida('e', 'recinto-1'));
  await f.escribir(salida('f', 'recinto-2'));
  assert.deepEqual(await f.sync(), { procesadas: 2, pendientes: 4 });
  assert.deepEqual(f.pedidos, [['a', 'e']]);
  assert.deepEqual(f.enviadas[1]?.payload, { ...identidad, visitId: 'server-e', exitedAt: fecha });
  assert.deepEqual(f.llamadas, [destino.apiUrl + '/visits/guard/context', destino.apiUrl + '/sync/push']);
  assert.equal(f.sqlite.prepare('SELECT SUM(attempts) n FROM sync_queue').get()?.n, 0);
});

test('al refrescar las cookies de un POST 401 se vuelve a validar quién está en el teléfono', async t => {
  let actorId = sesion.actorId;
  const f = fixture(() => new Response(null, { status: 401 }), url => {
    if (url.endsWith('/auth/refresh')) {
      actorId = 'relevo';
      return new Response();
    }
    return Response.json({ ...sesion, actorId });
  });
  t.after(() => f.sqlite.close());
  await f.escribir(visita('a'));
  assert.deepEqual(await f.sync(), { procesadas: 0, pendientes: 1 });
  assert.deepEqual(f.pedidos, [['a']]);
  assert.deepEqual(f.llamadas.map(url => url.slice(destino.apiUrl.length)),
    ['/visits/guard/context', '/sync/push', '/auth/refresh', '/visits/guard/context']);
});

test('si la sesión cambia en medio de un envío no se pierde la visita rechazada por identidad', async t => {
  const f = fixture(() => Response.json({ results: [
    { clientId: 'a', status: 'rechazado', reason: 'Este registro pendiente pertenece a otra sesión' },
    { clientId: 'b', status: 'rechazado', reason: 'No tienes acceso a este recinto' },
    { clientId: 'c', status: 'rechazado', reason: 'Datos incorrectos' },
  ] }));
  t.after(() => f.sqlite.close());
  for (const id of ['a', 'b', 'c']) await f.escribir(visita(id));
  assert.deepEqual(await f.sync(), { procesadas: 1, pendientes: 2 });
  assert.equal(await f.escribir(visita('a')), true);
  assert.equal(await f.escribir(visita('b')), true);
  assert.equal(await f.escribir(visita('c')), false);
});

test('una página completa de otro guardia no bloquea las marcas ni las siguientes 201 visitas', async t => {
  const f = fixture();
  t.after(() => f.sqlite.close());
  for (let i = 0; i < 200; i++) await f.escribir(visita('ajena-' + i, { expectedActorId: 'otro' }));
  for (let i = 0; i < 201; i++) await f.escribir(visita('propia-' + i));
  await f.encolar('marca');
  assert.deepEqual(await f.sync(), { procesadas: 202, pendientes: 200 });
  assert.ok(f.pedidos.every(ids => ids.length <= 200 && !ids.some(id => id.startsWith('ajena-'))));
  assert.equal(f.enviadas.length, 202);
  assert.equal(f.enviadas.filter(op => op.clientId === 'marca').length, 1);
});

test('un error transitorio de contexto no bloquea escaneos ni eventos y se respeta la espera', async t => {
  let disponible = false;
  const f = fixture(aplicado, () => disponible ? Response.json(sesion) : new Response(null, { status: 503 }));
  t.after(() => f.sqlite.close());
  await f.escribir(visita('a'));
  await f.encolar('marca');
  await f.escribir({ ...destino, operation: {
    type: 'event', patrolId: 'ronda', clientId: 'evento', payload: {}, queuedAt: fecha,
  } });
  await assert.rejects(f.sync(), /503/);
  assert.deepEqual(f.pedidos, [['evento', 'marca']]);
  assert.deepEqual(await f.sync(), { procesadas: 0, pendientes: 1 });
  disponible = true;
  f.sqlite.exec("UPDATE sync_queue SET next_attempt_at='2000-01-01'");
  assert.deepEqual(await f.sync(), { procesadas: 1, pendientes: 0 });
  assert.deepEqual(f.enviadas.at(-1), visita('a').operation);
});

test('una salida de 0.3.9 requiere contexto válido y el acuse de la visita original', async t => {
  let contexto: unknown = null;
  let serverId = 'otra-visita';
  const f = fixture(() => Response.json({ results: [{ status: 'duplicado', clientId: 'a', serverId }] }),
    () => Response.json(contexto));
  t.after(() => f.sqlite.close());
  await f.escribir(salida('a'));
  for (contexto of [null, {}, { ...sesion, sites: [] }, { ...sesion, sites: [{}] },
    { ...sesion, actorId: 'relevo' }, { ...sesion, tenantId: 'otra' }]) {
    f.cola.revisarSesionCola();
    assert.deepEqual(await f.sync(), { procesadas: 0, pendientes: 1 });
  }
  assert.deepEqual(f.pedidos, []);
  contexto = sesion;
  f.cola.revisarSesionCola();
  assert.deepEqual(await f.sync(), { procesadas: 0, pendientes: 1 });
  serverId = 'server-a';
  f.sqlite.exec("UPDATE sync_queue SET next_attempt_at='2000-01-01'");
  assert.deepEqual(await f.sync(), { procesadas: 1, pendientes: 0 });
  assert.deepEqual(f.pedidos, [['a'], ['a']]);
});

test('el segundo envío tras un 413 no usa el permiso de antes del relevo', async t => {
  let actorId = sesion.actorId;
  const f = fixture(ids => {
    if (ids.length > 1) return new Response(null, { status: 413 });
    actorId = 'otro';
    return aplicado(ids);
  }, () => Response.json({ ...sesion, actorId }));
  t.after(() => f.sqlite.close());
  await f.escribir(visita('a'));
  await f.escribir(visita('b'));
  assert.deepEqual(await f.sync(), { procesadas: 1, pendientes: 1 });
  assert.deepEqual(f.pedidos, [['a', 'b'], ['a']]);
  actorId = sesion.actorId;
  f.cola.revisarSesionCola();
  assert.deepEqual(await f.sync(), { procesadas: 1, pendientes: 0 });
  assert.deepEqual(f.enviadas.at(-1), visita('b').operation);
});

test('una caída tras entregar la visita conserva la operación para un único reenvío', async t => {
  let sinRed = true;
  const f = fixture(() => {
    if (sinRed) throw Error('red interrumpida');
    return Response.json({ results: [{ status: 'duplicado', clientId: 'a', serverId: 'server-a' }] });
  });
  t.after(() => f.sqlite.close());
  const original = visita('a');
  await f.escribir(original);
  await assert.rejects(f.sync(), /red interrumpida/);
  assert.equal(await f.escribir(original), true);
  assert.deepEqual(await f.sync(), { procesadas: 0, pendientes: 1 });
  sinRed = false;
  f.sqlite.exec("UPDATE sync_queue SET next_attempt_at='2000-01-01'");
  const enCurso = f.sync();
  assert.equal(enCurso, f.sync());
  assert.deepEqual(await enCurso, { procesadas: 1, pendientes: 0 });
  assert.deepEqual(f.enviadas, [original.operation, original.operation]);
});

test('un 503 en la primera página de marcas impide adelantar el cierre de ronda', async t => {
  const f = fixture(ids => ids.length === 200 ? new Response(null, { status: 503 }) : aplicado(ids));
  t.after(() => f.sqlite.close());
  for (let i = 0; i < 200; i++) await f.encolar('marca-' + i);
  await f.encolar('cierre');
  await assert.rejects(f.sync(), /503/);
  assert.equal(f.pedidos.length, 1);
  assert.deepEqual(f.llamadas, [destino.apiUrl + '/checklists/patrols/recovery-scope', destino.apiUrl + '/sync/push']);
  assert.deepEqual(await f.sync(), { procesadas: 0, pendientes: 201 });
});

test('si falla una fracción del lote 413 solo se repite lo pendiente y en orden', async t => {
  let fallo = true;
  const f = fixture(ids => {
    if (ids.length > 1) return new Response(null, { status: 413 });
    if (fallo && ids[0] === 'b') return new Response(null, { status: 503 });
    return aplicado(ids);
  });
  t.after(() => f.sqlite.close());
  for (const id of ['a', 'b', 'cierre']) await f.encolar(id);
  await assert.rejects(f.sync(), /503/);
  assert.deepEqual(await f.sync(), { procesadas: 0, pendientes: 2 });
  fallo = false;
  f.sqlite.exec("UPDATE sync_queue SET next_attempt_at='2000-01-01'");
  assert.deepEqual(await f.sync(), { procesadas: 2, pendientes: 0 });
  assert.deepEqual(f.pedidos.filter(ids => ids.length === 1), [['a'], ['b'], ['b'], ['cierre']]);
});

test('el sondeo de 20 segundos omite una visita ajena y no bloquea trabajo del relevo', async t => {
  let reloj = Date.now();
  t.mock.method(Date, 'now', () => reloj);
  const f = fixture();
  t.after(() => f.sqlite.close());
  await f.escribir(visita('anterior', { expectedActorId: 'anterior' }));
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(await f.sync(), { procesadas: 0, pendientes: 1 });
    reloj += 20_000;
  }
  assert.equal(f.llamadas.length, 1);
  await f.escribir(visita('nueva'));
  assert.deepEqual(await f.sync(), { procesadas: 1, pendientes: 1 });
  assert.deepEqual(f.pedidos, [['nueva']]);
  reloj += 5 * 60_000;
  await f.sync();
  assert.equal(f.llamadas.filter(url => url.endsWith('/visits/guard/context')).length, 3);
  assert.equal(f.sqlite.prepare('SELECT attempts FROM sync_queue').get()?.attempts, 0);
});

test('pánico sin ronda y escaneo identificados requieren sesión del titular y conservan las horas', async t => {
  let user = { ...usuario, id: 'relevo' };
  const f = fixture(aplicado, () => Response.json({ user }));
  t.after(() => f.sqlite.close());
  const evento = panico('alarma');
  const marca: EncolarSyncPayload = { ...destino, operation: {
    type: 'scan', patrolId: 'ronda', clientId: 'marca', queuedAt: fecha,
    payload: { ...identidad, clientScanId: 'marca', signature: 'firma' },
  } };
  assert.equal(await f.escribir(evento), true);
  assert.equal(await f.escribir(marca), true);
  assert.deepEqual(await f.sync(), { procesadas: 0, pendientes: 2 });
  assert.deepEqual(f.llamadas, [destino.apiUrl + '/auth/session']);
  for (user of [{ ...usuario, tenantId: 'otra' }, { ...usuario, role: 'ADMIN' }]) {
    f.cola.revisarSesionCola();
    assert.deepEqual(await f.sync(), { procesadas: 0, pendientes: 2 });
  }
  user = usuario;
  f.cola.revisarSesionCola();
  assert.deepEqual(await f.sync(), { procesadas: 2, pendientes: 0 });
  assert.deepEqual(f.enviadas, [evento.operation, marca.operation]);
});

test('un pánico encolado sin ronda no se reasigna al renovar sesión en medio del envío', async t => {
  let user = usuario;
  const f = fixture(() => new Response(null, { status: 401 }), url => {
    if (url.endsWith('/auth/refresh')) user = { ...usuario, id: 'otro' };
    return Response.json({ user });
  });
  t.after(() => f.sqlite.close());
  await f.escribir(panico('alarma'));
  assert.deepEqual(await f.sync(), { procesadas: 0, pendientes: 1 });
  assert.deepEqual(f.pedidos, [['alarma']]);
  assert.deepEqual(f.llamadas.map(url => url.slice(destino.apiUrl.length)),
    ['/auth/session', '/sync/push', '/auth/refresh', '/auth/session']);
});

test('una novedad antigua sin autor ni ronda queda pendiente y nunca viaja con las demás', async t => {
  const f = fixture();
  t.after(() => f.sqlite.close());
  await f.encolar('marca');
  const sinAutor = { type: 'event', clientId: 'antes', queuedAt: fecha,
    payload: { clientEventId: 'antes', criticality: 'alta', text: 'prueba' } } as const;
  f.sqlite.prepare(`INSERT INTO sync_queue
    (client_id, api_url, portal_origin, operation_json, queued_at, next_attempt_at)
    VALUES (?,?,?,?,?,?)`).run('antes', destino.apiUrl, destino.portalOrigin, JSON.stringify(sinAutor), fecha, '2000-01-01');
  assert.deepEqual(await f.sync(), { procesadas: 1, pendientes: 1 });
  assert.deepEqual(await f.sync(), { procesadas: 0, pendientes: 1 });
  assert.deepEqual(f.pedidos, [['marca']]);
  assert.equal(await f.escribir({ ...destino, operation: sinAutor }), false);
  assert.equal(f.sqlite.prepare('SELECT operation_json FROM sync_queue').get()?.operation_json,
    JSON.stringify(sinAutor));
});

test('en formatos anteriores solo se consultan ids de ronda antes de subir escaneos o novedades', async t => {
  const f = fixture();
  t.after(() => f.sqlite.close());
  f.rondas.propias = ids => ids.filter(id => id === 'asignada');
  await f.encolar('marca');
  await f.escribir({ ...destino, operation: {
    type: 'event', clientId: 'novedad', queuedAt: fecha, payload: { patrolId: 'asignada', text: 'prueba' },
  } });
  await f.escribir({ ...destino, operation: {
    type: 'event', clientId: 'otra', queuedAt: fecha, patrolId: 'ronda', payload: { text: 'prueba' },
  } });
  assert.deepEqual(await f.sync(), { procesadas: 1, pendientes: 2 });
  assert.deepEqual(f.consultasRondas, [['asignada', 'ronda']]);
  assert.deepEqual(f.pedidos, [['novedad']]);
  await f.sync();
  assert.equal(f.consultasRondas.length, 1);
  f.rondas.propias = ids => ids;
  await puente(f).registrarFirma(destino);
  assert.deepEqual(await f.sync(), { procesadas: 2, pendientes: 0 });
  assert.deepEqual(f.pedidos[1], ['otra', 'marca']);
});

test('la recuperación antigua respeta el límite de 100 rondas sin consultar una cola vacía', async t => {
  const f = fixture();
  t.after(() => f.sqlite.close());
  await f.sync();
  assert.equal(f.llamadas.length, 0);
  for (let i = 0; i < 101; i++) {
    await f.escribir({ ...destino, operation: {
      type: 'scan', clientId: 'marca-' + i, queuedAt: fecha, patrolId: 'ronda-' + i, payload: {},
    } });
  }
  assert.deepEqual(await f.sync(), { procesadas: 101, pendientes: 0 });
  assert.equal(f.consultasRondas.length, 2);
  assert.ok(f.consultasRondas.every(ids => ids.length <= 100));
  assert.equal(f.consultasRondas.flat().length, 101);
});
