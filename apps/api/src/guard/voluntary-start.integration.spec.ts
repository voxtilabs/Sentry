import { randomUUID } from 'node:crypto';
import { setTimeout as esperar } from 'node:timers/promises';
import { DataSource, type QueryRunner } from 'typeorm';
import { TenantContextService } from '../database/tenant-context/tenant-context.service';
import { CONSULTA_HOME, GuardService } from './guard.service';

const { DATABASE_TEST_URL, DATABASE_APP_TEST_URL } = process.env;
const conPostgres = DATABASE_TEST_URL && DATABASE_APP_TEST_URL ? describe : describe.skip;

conPostgres('inicio voluntario concurrente con el rol de la aplicación', () => {
  const admin = new DataSource({ type: 'postgres', url: DATABASE_TEST_URL });
  const app = new DataSource({ type: 'postgres', url: DATABASE_APP_TEST_URL });
  const tenant = randomUUID(), guardia = randomUUID(), sitio = randomUUID(), ruta = randomUUID();
  const p1 = randomUUID(), p2 = randomUUID();
  const contexto = new TenantContextService();
  const servicio = new GuardService(contexto, {} as never, {} as never, {} as never, {} as never, {} as never);

  beforeAll(async () => {
    await admin.initialize();
    await app.initialize();
    await admin.transaction(async db => {
      await db.query("INSERT INTO tenants(id,slug,legal_name,display_name) VALUES($1,$2,'QA','QA')", [tenant, tenant]);
      await db.query(`INSERT INTO users(id,email,password_hash,given_name,family_name)
        VALUES($1,$2,'test','Guardia','QA')`, [guardia, guardia + '@example.test']);
      await db.query("INSERT INTO memberships(tenant_id,user_id,role_key) VALUES($1,$2,'GUARDIA')", [tenant, guardia]);
      await db.query("INSERT INTO sites(id,tenant_id,branch_name,name,address) VALUES($1,$2,'QA','QA','QA')", [sitio, tenant]);
      await db.query("INSERT INTO routes(id,tenant_id,site_id,name,estimated_duration_min) VALUES($1,$2,$3,'QA',30)", [ruta, tenant, sitio]);
      await db.query("INSERT INTO checkpoints(id,tenant_id,site_id,name) VALUES($3,$1,$2,'A'),($4,$1,$2,'B')", [tenant, sitio, p1, p2]);
      await db.query("INSERT INTO route_checkpoints(tenant_id,route_id,checkpoint_id,position) VALUES($1,$2,$3,1),($1,$2,$4,2)", [tenant, ruta, p1, p2]);
    });
  });

  afterAll(async () => {
    await app.destroy();
    try {
      await admin.transaction(async db => {
        for (const tabla of ['scans', 'patrols', 'route_checkpoints', 'checkpoints', 'routes', 'sites', 'memberships']) {
          await db.query(`DELETE FROM ${tabla} WHERE tenant_id=$1`, [tenant]);
        }
        await db.query('DELETE FROM tenants WHERE id=$1', [tenant]);
        await db.query('DELETE FROM users WHERE id=$1', [guardia]);
      });
    } finally { await admin.destroy(); }
  });

  async function abrir(q: QueryRunner) {
    await q.startTransaction('READ COMMITTED');
    await q.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.user_id',$2,true)", [tenant, guardia]);
    await q.query("SET LOCAL lock_timeout = '5s'");
  }

  const iniciar = (q: QueryRunner) => contexto.run(q, tenant,
    () => servicio.startVoluntaryPatrol(guardia, ruta), sitio);

  it('el reintento espera a la primera transacción y recupera la ronda con marcas', async () => {
    const a = app.createQueryRunner(), b = app.createQueryRunner();
    try {
      await abrir(a);
      await abrir(b);
      const primera = await iniciar(a);
      const [{ pid }] = await b.query('SELECT pg_backend_pid() AS pid');
      const reintento = iniciar(b);
      // Observar el bloqueo real en vez de suponer que el segundo POST llegó.
      let esperando = false;
      for (let i = 0; i < 100 && !esperando; i++) {
        const [lock] = await admin.query("SELECT 1 FROM pg_locks WHERE pid=$1 AND locktype='advisory' AND NOT granted", [pid]);
        esperando = !!lock;
        if (!esperando) await esperar(10);
      }
      await a.commitTransaction();
      expect(await reintento).toEqual(primera);
      expect(esperando).toBe(true);
      expect(await b.query('SELECT id FROM patrols WHERE guard_id=$1', [guardia])).toEqual([{ id: primera.id }]);

      // Simular el duplicado histórico más reciente sin escaneos.
      await b.query(`INSERT INTO patrols(tenant_id,site_id,route_id,guard_id,status,is_voluntary,started_at,
        scheduled_start_at,scheduled_end_at,expected_checkpoint_ids)
        SELECT tenant_id,site_id,route_id,guard_id,status,true,now(),scheduled_start_at + interval '18 seconds',
          scheduled_end_at,expected_checkpoint_ids FROM patrols WHERE id=$1`, [primera.id]);
      await b.query(`INSERT INTO scans(tenant_id,patrol_id,checkpoint_id,method,client_scan_id)
        VALUES($1,$2,$3,'nfc',gen_random_uuid())`, [tenant, primera.id, p1]);
      expect(await iniciar(b)).toEqual(primera);
      // En marcas heredadas faltan el guard_id y la hora del equipo. No
      // volver a pedir un escaneo que la misma consulta ya está contando.
      expect(await b.query(CONSULTA_HOME, [guardia, sitio])).toMatchObject([{
        id: primera.id, completed_checkpoint_count: 1,
        checkpoints: expect.arrayContaining([expect.objectContaining({ id: p1, scannedAt: expect.any(String) })]),
      }]);
      await b.query("UPDATE patrols SET status='pausada' WHERE guard_id=$1", [guardia]);
      await expect(iniciar(b)).rejects.toThrow(/ya tienes una ronda abierta/i);
    } finally {
      for (const q of [a, b]) {
        if (q.isTransactionActive) await q.rollbackTransaction();
        await q.release();
      }
    }
  }, 15_000);
});
