import { randomUUID } from 'node:crypto';
import { Client } from 'pg';

const database = process.env.DATABASE_TEST_URL;
const withDatabase = database ? describe : describe.skip;

withDatabase('Facturación con PostgreSQL, permisos reales y documentos privados', () => {
  let db: Client;
  const tenant = randomUUID();
  const other = randomUUID();
  const admin = randomUUID();
  const guard = randomUUID();
  const superadmin = randomUUID();
  const remote = 'mp-subscription-123';
  const fiscal = { email: 'facturas@example.com', legalName: 'Empresa QA' };

  beforeAll(async () => {
    db = new Client({ connectionString: database });
    await db.connect();
  });
  afterAll(async () => { await db.end(); });

  beforeEach(async () => {
    await db.query('BEGIN');
    for (const scope of [tenant,other]) {
      await db.query("INSERT INTO tenants(id,slug,legal_name,display_name) VALUES($1,$2,'QA','QA')", [scope,scope]);
    }
    for (const id of [admin,guard,superadmin]) {
      await db.query(`INSERT INTO users(id,email,password_hash,given_name,family_name)
        VALUES($1,$2,'not-a-password','Usuario','Prueba')`, [id,id + '@example.com']);
    }
    await db.query("INSERT INTO memberships(tenant_id,user_id,role_key) VALUES($1,$2,'ADMIN'),($1,$3,'GUARDIA')", [tenant,admin,guard]);
    await db.query("INSERT INTO platform_memberships(user_id,role_key) VALUES($1,'SUPERADMIN')", [superadmin]);
    await db.query("INSERT INTO commercial_trials(tenant_id,expires_at) VALUES($1,now()-interval '1 day')", [tenant]);
    await db.query('SET LOCAL ROLE sentrycore_app');
    await db.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.user_id',$2,true)", [tenant,admin]);
    await db.query('INSERT INTO billing_profiles(tenant_id,profile) VALUES($1,$2)', [tenant,fiscal]);
  });

  afterEach(async () => { await db.query('ROLLBACK'); });

  async function active(user: string, role: string) {
    return (await db.query('SELECT is_active_tenant_session($1,$2,$3) AS active', [user,tenant,role])).rows[0]?.active;
  }

  async function checkout() {
    return (await db.query('SELECT billing_begin_checkout($1,$2,1,0,false,15000,2850) AS id', [tenant,admin])).rows[0]?.id as string;
  }

  it('deja al admin de una prueba expirada entrar solo a facturación hasta un cobro confirmado', async () => {
    expect(await active(admin,'ADMIN')).toBe(false);
    expect((await db.query('SELECT billing_admin_only($1,$2) AS active',[admin,tenant])).rows[0]?.active).toBe(true);
    expect((await db.query('SELECT billing_admin_only($1,$2) AS active',[guard,tenant])).rows[0]?.active).toBe(false);
    const id = await checkout();
    await db.query("SELECT billing_reconcile_subscription($1,$2,'authorized',NULL,17850,now())", [id,remote]);
    expect(await active(admin,'ADMIN')).toBe(false);
    await db.query("SELECT billing_apply_charge($1,'100','approved',15000,now(),now(),now())",[remote]);
    expect(await active(guard,'GUARDIA')).toBe(false);
    await db.query("SELECT billing_apply_charge($1,'100','approved',17850,now(),now(),now())",[remote]);
    await db.query("SELECT billing_apply_charge($1,'100','approved',17850,now()+interval '5 days',now()+interval '5 days',now())",[remote]);
    expect(await active(guard,'GUARDIA')).toBe(true);
    expect((await db.query("SELECT count(*)::int AS count FROM billing_charges WHERE access_until=now()+interval '1 month'")).rows[0]?.count).toBe(1);
    await db.query("SELECT billing_reconcile_subscription($1,$2,'cancelled',NULL,17850,now())", [id,remote]);
    expect(await active(guard,'GUARDIA')).toBe(true);
    await db.query("SELECT billing_apply_charge($1,'100','refunded',17850,now(),now(),now()+interval '1 second')",[remote]);
    await db.query("SELECT billing_apply_charge($1,'100','approved',17850,now(),now(),now())",[remote]);
    expect(await active(admin,'ADMIN')).toBe(false);
  });

  it('previene el sobrecupo y separa los PDF de cada empresa', async () => {
    const id = await checkout();
    await db.query(`INSERT INTO sites(tenant_id,name,branch_name,address) VALUES($1,'Recinto 1','Sede','Dirección')`,[tenant]);
    await db.query('SAVEPOINT exceeding');
    await expect(db.query(`INSERT INTO sites(tenant_id,name,branch_name,address) VALUES($1,'Recinto 2','Sede','Dirección')`,[tenant]))
      .rejects.toMatchObject({ constraint: 'billing_capacity' });
    await db.query('ROLLBACK TO SAVEPOINT exceeding');
    await db.query("SELECT billing_reconcile_subscription($1,$2,'authorized',NULL,17850,now())", [id,remote]);
    await db.query("SELECT billing_apply_charge($1,'101','approved',17850,now(),now(),now())",[remote]);
    const [charge] = (await db.query('SELECT id FROM billing_charges')).rows;
    const pdf = Buffer.from('%PDF-1.5');
    await db.query('SAVEPOINT denied');
    await expect(db.query("SELECT billing_attach_document($1,$2,'123',$3)",[superadmin,charge.id,pdf]))
      .rejects.toMatchObject({code:'42501'});
    await db.query('ROLLBACK TO SAVEPOINT denied');
    await db.query("SELECT set_config('app.user_id',$1,true)", [superadmin]);
    await db.query("SELECT billing_attach_document($1,$2,'123',$3)",[superadmin,charge.id,pdf]);
    expect((await db.query('SELECT tax_pdf FROM billing_charges WHERE id=$1',[charge.id])).rows[0]?.tax_pdf).toEqual(pdf);
    await db.query("SELECT set_config('app.tenant_id',$1,true)", [other]);
    expect((await db.query('SELECT tax_pdf FROM billing_charges WHERE id=$1',[charge.id])).rows).toEqual([]);
  });
});
