import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import type { AuditService } from '../audit/audit.service';
import type { TenantContextService } from './tenant-context/tenant-context.service';
import type { RulesService } from '../rules/rules.service';
import { SupervisorService } from '../supervisor/supervisor.service';
import { OperationsService } from '../operations/operations.service';
import { SchedulingService } from '../scheduling/scheduling.service';

const database = process.env.DATABASE_TEST_URL;
const conBase = database ? describe : describe.skip;

conBase('operación de supervisión con PostgreSQL y rol de aplicación', () => {
  let db: Client;
  let tenant: string, supervisor: string, admin: string, guard: string;

  beforeAll(async () => {
    db = new Client({ connectionString: database });
    await db.connect();
  });
  afterAll(async () => { await db.end(); });
  beforeEach(async () => {
    await db.query('BEGIN');
    tenant = randomUUID();
    supervisor = randomUUID();
    admin = randomUUID();
    guard = randomUUID();
    await db.query("INSERT INTO tenants(id,slug,display_name,legal_name) VALUES($1::uuid,$1::text,'Demo','Demo')", [tenant]);
  });
  afterEach(async () => { await db.query('ROLLBACK'); });

  async function actor(id: string, role: 'ADMIN' | 'SUPERVISOR' | 'GUARDIA') {
    await db.query("INSERT INTO users(id,username,password_hash,given_name,family_name) VALUES($1::uuid,$1::text,'inutilizable','Cuenta','Prueba')", [id]);
    await db.query('INSERT INTO memberships(tenant_id,user_id,role_key) VALUES($1,$2,$3)', [tenant,id,role]);
  }

  async function context(id: string) {
    await db.query('SET LOCAL ROLE sentrycore_app');
    await db.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.user_id',$2,true)", [tenant,id]);
  }

  it('crea una empresa exclusivamente para el admin de la demo y comparte el vencimiento', async () => {
    await actor(admin, 'ADMIN');
    await actor(supervisor, 'SUPERVISOR');
    await db.query("INSERT INTO commercial_trials(tenant_id,expires_at) VALUES($1,'2040-05-10T12:00Z')", [tenant]);
    const newCompany = randomUUID();
    const args = [newCompany, 'prueba-' + newCompany, 'Empresa demo', 'Nueva empresa', 'd'.repeat(64), Buffer.alloc(38)];
    const sql = 'SELECT trial_create_company($1,$2,$3,$4,$5,$6) AS deadline';
    await context(supervisor);
    expect((await db.query(sql, args)).rows[0].deadline).toBeNull();
    await context(admin);
    expect((await db.query(sql, args)).rows[0].deadline.toISOString()).toBe('2040-05-10T12:00:00.000Z');
    const portfolio = await db.query('SELECT tenant_id,role_key FROM staff_company_portfolio() WHERE tenant_id=$1', [newCompany]);
    expect(portfolio.rows).toEqual([{ tenant_id: newCompany, role_key: 'ADMIN' }]);
    expect((await db.query('SELECT id FROM tenants WHERE id=$1', [newCompany])).rowCount).toBe(0);
    await db.query('RESET ROLE');
    await db.query("UPDATE commercial_trials SET expires_at=now()-interval '1 day' WHERE tenant_id=$1", [tenant]);
    await context(admin);
    const another = randomUUID();
    expect((await db.query(sql, [another, 'prueba-' + another, ...args.slice(2)])).rows[0].deadline).toBeNull();
  });

  it('da de baja solo a guardias de los recintos que el supervisor controla', async () => {
    await actor(guard, 'GUARDIA');
    await actor(supervisor, 'SUPERVISOR');
    const site = randomUUID();
    await db.query("INSERT INTO sites(id,tenant_id,branch_name,name,address) VALUES($1,$2,'Sur','Patio','Av. Pruebas 100')", [site,tenant]);
    await db.query('INSERT INTO guard_sites(tenant_id,guard_id,site_id) VALUES($1,$2,$3)', [tenant,guard,site]);
    await context(supervisor);
    const archive = 'SELECT supervisor_archive_guard($1) AS state';
    expect((await db.query(archive, [guard])).rows[0].state).toBe('forbidden');
    await db.query('RESET ROLE');
    await db.query('INSERT INTO supervisor_sites(tenant_id,supervisor_id,site_id) VALUES($1,$2,$3)', [tenant,supervisor,site]);
    await context(supervisor);
    expect((await db.query(archive, [guard])).rows[0].state).toBe('archived');
    expect((await db.query('SELECT is_active FROM users WHERE id=$1', [guard])).rows).toEqual([{ is_active: false }]);
    expect((await db.query('SELECT 1 FROM guard_sites WHERE guard_id=$1', [guard])).rowCount).toBe(1);
  });

  it('agenda una ronda después de medianoche y conserva sus ventanas al ejecutar el generador', async () => {
    await actor(guard, 'GUARDIA');
    await actor(supervisor, 'SUPERVISOR');
    const site = randomUUID(), route = randomUUID(), shift = randomUUID();
    await db.query("INSERT INTO sites(id,tenant_id,branch_name,name,address,timezone) VALUES($1,$2,'Sur','Patio','Av. Pruebas 100','America/Santiago')", [site,tenant]);
    await db.query('INSERT INTO guard_sites(tenant_id,guard_id,site_id) VALUES($1,$2,$3)', [tenant,guard,site]);
    await db.query('INSERT INTO supervisor_sites(tenant_id,supervisor_id,site_id) VALUES($1,$2,$3)', [tenant,supervisor,site]);
    await db.query("INSERT INTO routes(id,tenant_id,site_id,name,estimated_duration_min) VALUES($1,$2,$3,'Ronda QA',45)", [route,tenant,site]);
    for (const position of [1,2]) {
      const point = randomUUID();
      await db.query("INSERT INTO checkpoints(id,tenant_id,site_id,name) VALUES($1,$2,$3,'Punto QA')", [point,tenant,site]);
      await db.query('INSERT INTO route_checkpoints(tenant_id,route_id,checkpoint_id,position,is_closing_point) VALUES($1,$2,$3,$4,$5)', [tenant,route,point,position,position===2]);
    }
    await db.query("INSERT INTO shifts(id,tenant_id,site_id,name,starts_at,ends_at) VALUES($1,$2,$3,'Noche','22:00','06:00')", [shift,tenant,site]);
    const serviceDate = new Date(Date.now()+48*60*60_000).toISOString().slice(0,10);
    await context(supervisor);
    const ctx = { manager: { query: async (sql: string, args?: unknown[]) => (await db.query(sql,args)).rows } } as unknown as TenantContextService;
    const rules = { effective: async () => ({ randomizeRouteOrder: false }) } as RulesService;
    const audit = { record: async () => undefined } as unknown as AuditService;
    const scheduling = new SchedulingService(ctx,new SupervisorService(ctx,rules,audit),rules,audit);
    const result = await scheduling.schedulePatrols(shift, supervisor, {
      guardId: guard, routeId: route, serviceDate, startsAt: '01:30', durationMinutes: 45, mode: 'fixed',
    });
    expect(result.count).toBe(1);
    const persisted = await db.query("SELECT to_char(scheduled_start_at AT TIME ZONE 'America/Santiago','HH24:MI') AS time FROM patrols WHERE route_id=$1", [route]);
    expect(persisted.rows).toEqual([{ time: '01:30' }]);
    await expect(scheduling.schedulePatrols(shift, supervisor, {
      guardId: guard, routeId: route, serviceDate, durationMinutes: 45, mode: 'random',
    })).rejects.toThrow('ya tiene rondas programadas');
    const generated = await scheduling.generateForDate({siteId: site, serviceDate},{kind:'supervisor',supervisorId:supervisor});
    expect(generated.generated).toBe(0);
    await db.query("UPDATE patrols SET scheduled_start_at=now()-interval '90 minutes',scheduled_end_at=now()-interval '10 minutes' WHERE route_id=$1",[route]);
    const operations=new OperationsService(ctx,rules);
    const supervisorActor={sub:supervisor,role:'SUPERVISOR' as const};
    const query={limit:50,offset:0,siteId:site};
    await expect(operations.reviews(query,supervisorActor)).rejects.toThrow();
    expect((await operations.recent({...query,status:'atrasada'},supervisorActor)).patrols).toHaveLength(1);
    const platformReviewer={sub:supervisor,role:'SUPERADMIN' as const};
    const queue=await operations.reviews(query,platformReviewer);
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({status:'pendiente'});
    await expect(operations.finishReview(queue[0].id,'Turno terminó sin marcas.',supervisorActor)).rejects.toThrow();
    await operations.finishReview(queue[0].id,'Turno terminó sin marcas.',platformReviewer);
    expect(await operations.reviews(query,platformReviewer)).toHaveLength(0);
    expect((await operations.recent({...query,status:'vencida'},supervisorActor)).patrols).toHaveLength(1);
    expect((await db.query('SELECT status,compliance_pct FROM patrols WHERE id=$1',[queue[0].id])).rows[0])
      .toMatchObject({status:'vencida',compliance_pct:'0.00'});
  });

});
