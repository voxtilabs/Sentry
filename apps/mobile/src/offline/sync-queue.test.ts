import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

// SQLite en memoria para el SQL real de la cola. Una conexión nueva de Expo
// no hereda PRAGMA key del handle al que se le aplicó la clave de SQLCipher.
function fixture(server: (ids: string[]) => Response) {
  const sqlite = new DatabaseSync(':memory:');
  const schema = readFileSync(new URL('./route-store.ts', import.meta.url), 'utf8')
    .match(/CREATE TABLE IF NOT EXISTS sync_queue [\s\S]*?\);/)![0];
  sqlite.exec(schema);
  const db = {
    runAsync: async (sql: string, ...args: string[]) => sqlite.prepare(sql).run(...args),
    getAllAsync: async (sql: string, ...args: string[]) => sqlite.prepare(sql).all(...args),
    withExclusiveTransactionAsync: async () => { throw Error('SQLCipher: conexión nueva sin clave'); },
  };
  const exports = {} as typeof import('./sync-queue');
  const code = ts.transpileModule(readFileSync(new URL('./sync-queue.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const pedidos: string[][] = [];
  const fetchMock = async (_url: string, options: RequestInit) => {
    const ids = JSON.parse(String(options.body)).operations.map((op: { clientId: string }) => op.clientId);
    pedidos.push(ids);
    return server(ids);
  };
  new Function('require', 'exports', 'fetch', code)(
    () => ({ abrirBaseOperativa: async () => db }), exports, fetchMock);
  const encolar = (clientId: string) => exports.encolarOperacion({
    apiUrl: 'https://demo.test/api', portalOrigin: 'https://demo.test',
    operation: { type: 'scan', clientId, payload: {}, queuedAt: new Date().toISOString() },
  });
  return { sqlite, pedidos, encolar, sync: exports.sincronizarCola };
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
  await f.sync();
  assert.equal(f.pedidos.length, 1);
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
