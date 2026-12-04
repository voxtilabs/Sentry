import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import type Redis from 'ioredis';
import { Client } from 'pg';
import type { DataSource, QueryRunner } from 'typeorm';
import { AdminController } from '../admin/admin.controller';
import { AdminService } from '../admin/admin.service';
import type { AuditService } from '../audit/audit.service';
import { hashAuthActionToken } from '../auth/auth-action-token';
import type { AuthService } from '../auth/auth.service';
import type { MailService } from '../auth/mail.service';
import { TenantContextService } from '../database/tenant-context/tenant-context.service';
import { GuardQuotaService } from '../operations/guard-quota.service';
import { GuardPersonalService } from '../operations/guard-personal.service';
import type { RulesService } from '../rules/rules.service';
import { DEFAULT_PATROL_RULES } from '@sentrycore/shared';
import { CommercialTrialController, TRIAL_LANDING_ORIGIN } from './commercial-trial.controller';
import { ProvisioningService } from './provisioning.service';

const database = process.env.DATABASE_TEST_URL;
const withDatabase = database ? describe : describe.skip;

withDatabase('Prueba comercial con PostgreSQL y los permisos reales de aplicación', () => {
  let db: Client;
  let actor: string;
  const sendMail = jest.fn<Promise<{ estado: 'encolado'; jobId: string }>, [string, string, string, string, string]>();
  const request = {
    is: () => 'application/json',
    get: () => TRIAL_LANDING_ORIGIN,
  } as unknown as Request;

  beforeAll(async () => {
    db = new Client({ connectionString: database });
    await db.connect();
  });

  afterAll(async () => { await db.end(); });

  beforeEach(async () => {
    jest.replaceProperty(process, 'env', { ...process.env, LOGIN_CODE_PEPPER: 'commercial-trial-test-pepper-unused-outside-tests' });
    await db.query('BEGIN');
    actor = randomUUID();
    await db.query(`INSERT INTO users(id, email, given_name, family_name, password_hash)
      VALUES($1, $2, 'Usuario', 'Plataforma', 'hash-inutilizable')`, [actor, actor + '@example.com']);
    await db.query("INSERT INTO platform_memberships(user_id,role_key) VALUES($1, 'SUPERADMIN')", [actor]);
    await db.query('SET LOCAL ROLE sentrycore_app');
    sendMail.mockResolvedValue({ estado: 'encolado', jobId: 'prueba' });
  });

  afterEach(async () => {
    await db.query('ROLLBACK');
    jest.restoreAllMocks();
    sendMail.mockReset();
  });

  function controller() {
    const datasource = {
      transaction: (run: (manager: unknown) => unknown) =>
        run({ query: async (sql: string, params: unknown[]) => (await db.query(sql, params)).rows }),
    } as unknown as DataSource;
    const config = {
      get: (name: string) => ({
        TRIAL_PROVISION_ACTOR_ID: actor,
        TRIAL_TURNSTILE_SITE_KEY: 'llave-publica-ficticia',
        TRIAL_TURNSTILE_SECRET_KEY: 'llave-privada-ficticia',
      })[name],
    } as unknown as ConfigService;
    const redis = {
      status: 'ready',
      eval: jest.fn().mockResolvedValue(1),
      set: jest.fn().mockResolvedValue('OK'),
    } as unknown as Redis;
    const provisioning = new ProvisioningService(datasource, { trialInvitation: sendMail } as unknown as MailService);
    return new CommercialTrialController(config, provisioning, redis);
  }

  function input() {
    return {
      givenName: 'Ana', familyName: 'Pérez', email: randomUUID() + '@example.com',
      company: 'Empresa de prueba', sites: 2, extraSupervisors: 1, whiteLabel: true,
      turnstileToken: 'token-ficticio', website: '',
    };
  }

  it('rechaza HTML, campos extra y tokens de un dominio distinto antes de mandar el correo', async () => {
    const endpoint = controller();
    const verify = jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
      success: true, hostname: 'otro.example.com', action: 'commercial_trial',
    }));
    await expect(endpoint.requestTrial({ ...input(), company: '<script>' }, request)).rejects.toThrow('Revisa los datos');
    await expect(endpoint.requestTrial({ ...input(), role: 'SUPERADMIN' }, request)).rejects.toThrow('Revisa los datos');
    expect(verify).not.toHaveBeenCalled();
    await expect(endpoint.requestTrial(input(), request)).rejects.toThrow('verificación de seguridad');
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('aprovisiona un ADMIN y aplica el mismo vencimiento a la invitación y todas las sesiones', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
      success: true, hostname: 'sentry.voxtilabs.cl', action: 'commercial_trial',
    }));
    const form = input();
    await expect(controller().requestTrial(form, request)).resolves.toEqual({ accepted: true });
    const [recipient, token, tenant, , quote] = sendMail.mock.calls[0]!;
    expect(recipient).toBe(form.email);
    expect(quote).toContain('$71.400 CLP');
    const activated = await db.query('SELECT consume_auth_action_token($1,$2,$3) AS id', [
      hashAuthActionToken(token), 'invitation', 'test-hash-password',
    ]);
    const user = activated.rows[0]?.id;
    expect(user).toBeTruthy();
    expect((await db.query("SELECT is_active_tenant_session($1,$2,'ADMIN') AS active", [user, tenant])).rows[0]).toEqual({ active: true });
    expect((await db.query("SELECT consume_auth_action_token($1,'invitation','other') AS id", [hashAuthActionToken(token)])).rows[0]).toEqual({ id: null });
    await db.query('RESET ROLE');
    const { rows: [{ matched, withinWindow }] } = await db.query(`SELECT
      t.expires_at = a.expires_at AS matched,
      t.expires_at > clock_timestamp() + interval '4 days' AS "withinWindow"
      FROM commercial_trials t JOIN auth_action_tokens a ON a.tenant_id=t.tenant_id WHERE t.tenant_id=$1`, [tenant]);
    expect(matched).toBe(true);
    expect(withinWindow).toBe(true);
    await db.query("UPDATE commercial_trials SET expires_at=now()-interval '1 second' WHERE tenant_id=$1", [tenant]);
    await db.query('SET LOCAL ROLE sentrycore_app');
    expect((await db.query("SELECT is_active_tenant_session($1,$2,'ADMIN') AS active", [user, tenant])).rows[0]).toEqual({ active: false });
  });

  it('permite al administrador de la demo crear guardias y supervisores', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
      success: true, hostname: 'sentry.voxtilabs.cl', action: 'commercial_trial',
    }));
    await controller().requestTrial(input(), request);
    const [,token,tenant] = sendMail.mock.calls[0]!;
    const { rows } = await db.query('SELECT consume_auth_action_token($1,$2,$3) AS id', [
      hashAuthActionToken(token), 'invitation', 'test-hash-password',
    ]);
    await db.query(`SELECT set_config('app.tenant_id',$1,true),set_config('app.user_id',$2,true)`, [tenant,rows[0].id]);
    const query = async (sql:string, params:unknown[]) => (await db.query(sql,params)).rows;
    const runner = { manager: { query } } as unknown as QueryRunner;
    const ctx = new TenantContextService();
    const rules = { effective: async () => DEFAULT_PATROL_RULES } as unknown as RulesService;
    const invite = jest.fn().mockResolvedValue({estado:'encolado',jobId:'prueba'});
    const audit = { record: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const admin = new AdminService(ctx,{} as AuthService,{invitation:invite} as unknown as MailService,
      audit,new GuardQuotaService(ctx,rules));
    const personal = new GuardPersonalService(ctx, new ConfigService({ JWT_SECRET: 'fixture-key' }), audit);
    const accounts = new AdminController(admin, personal);
    const demoAdmin = { sub: rows[0].id, tenant_id: tenant, role: 'ADMIN' as const };
    const adminRequest = { user: demoAdmin } as Parameters<AdminController['createUser']>[1];
    const guard = { givenName:'Guardia',familyName:'De prueba',role:'GUARDIA' as const };
    const [first, second] = await ctx.run(runner, tenant, async () => [
      await accounts.createUser(guard, adminRequest),
      await accounts.createUser({ ...guard, rut: '12.345.678–5' }, adminRequest),
    ]);
    expect(first.invitationSent || second.invitationSent).toBe(false);
    expect(first.id).not.toBe(second.id);
    await ctx.run(runner, tenant, async () => {
      expect((await personal.read(first.id, demoAdmin)).rut).toBeNull();
      expect((await personal.read(second.id, demoAdmin)).rut).toBe('12345678-5');
      await expect(accounts.createUser({ ...guard, rut: '12.345.678-1' }, adminRequest)).rejects.toThrow('dígito verificador');
    });
    expect(await query(`SELECT u.username::text,u.email::text FROM users u JOIN memberships m ON m.user_id=u.id
      WHERE m.role_key='GUARDIA' AND m.tenant_id=$1 ORDER BY u.username`,[tenant])).toEqual(
      [`guard.${first.id}`,`guard.${second.id}`].sort().map(username=>({username,email:null})),
    );
    expect(invite).not.toHaveBeenCalled();
    const supervisor = {givenName:'Supervisor',familyName:'De prueba',role:'SUPERVISOR' as const};
    const email = `${randomUUID()}@example.com`;
    const [invited,manual] = await ctx.run(runner,tenant,async () => [
      await admin.createUser({...supervisor,email}),
      await admin.createUser({...supervisor,username:`sup.${randomUUID()}`,password:'clave inicial de prueba'}),
    ]);
    expect(invited.invitationSent).toBe(true);
    expect(manual.invitationSent).toBe(false);
    expect(invite).toHaveBeenCalledTimes(1);
    expect(invite).toHaveBeenCalledWith(email,expect.any(String),tenant,expect.any(String));
    expect(await query(`SELECT count(*)::int AS total FROM memberships WHERE tenant_id=$1 AND role_key='SUPERVISOR'`,[tenant]))
      .toEqual([{total:2}]);
  });
});
