import { randomUUID } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import type Redis from 'ioredis';
import { Client } from 'pg';
import type { DataSource } from 'typeorm';
import { hashAuthActionToken } from '../auth/auth-action-token';
import type { MailService } from '../auth/mail.service';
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
    expect(quote).toContain('$60.000 CLP');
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
});
