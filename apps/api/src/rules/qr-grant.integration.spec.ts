import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';

import { AuditService } from '../audit/audit.service';
import { TenantContextService } from '../database/tenant-context/tenant-context.service';
import { FeatureFlagsPlatformService } from './feature-flags-platform.service';
import { RulesLayersCache } from './rules-layers.cache';
import { RulesService } from './rules.service';

const describeDb = process.env.DATABASE_TEST_URL ? describe : describe.skip;

describeDb('Respaldo QR por empresa con PostgreSQL y RLS', () => {
  it('solo se concede por plataforma, conserva otros módulos e invalida el caché', async () => {
    const db = await new DataSource({ type: 'postgres', url: process.env.DATABASE_TEST_URL }).initialize();
    const q = db.createQueryRunner();
    const company = randomUUID(), other = randomUUID(), owner = randomUUID(), admin = randomUUID();
    await q.connect();
    await q.startTransaction();
    try {
      for (const id of [company, other]) {
        await q.query("INSERT INTO tenants(id,slug,legal_name,display_name) VALUES($1::uuid,$1::text,'Prueba','Prueba')", [id]);
      }
      for (const id of [owner, admin]) {
        await q.query("INSERT INTO users(id,username,password_hash,given_name,family_name) VALUES($1::uuid,$1::text,'unusable','Prueba','Prueba')", [id]);
      }
      await q.query("INSERT INTO platform_memberships(user_id,role_key) VALUES($1,'SUPERADMIN')", [owner]);
      await q.query("SELECT set_config('app.tenant_id',$1,true)", [company]);
      await q.query("INSERT INTO memberships(tenant_id,user_id,role_key) VALUES($1,$2,'ADMIN')", [company, admin]);
      await q.query('SET LOCAL ROLE sentrycore_app');
      const ctx = new TenantContextService();
      const cache = new RulesLayersCache();
      const rules = new RulesService(ctx, new AuditService(ctx), cache);
      // El manager utiliza el mismo QueryRunner y anida las escrituras en savepoints.
      const platform = new FeatureFlagsPlatformService(q.manager as unknown as DataSource, cache);
      const read = async (tenant: string) => {
        await q.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
        return ctx.run(q, tenant, () => rules.effective());
      };
      expect((await read(company)).allowQrFallback).toBe(false);
      await expect(platform.setTenantQr(admin, company, true)).rejects.toThrow('SUPERADMIN');
      await platform.replaceTenantFeatures(owner, company, { map: false, chartsBySite: true });
      await platform.setTenantQr(owner, company, true);
      expect((await read(company)).allowQrFallback).toBe(true);
      expect((await read(other)).allowQrFallback).toBe(false);
      expect(await platform.tenantFeatures(owner, company)).toMatchObject({
        qrFallback: true, grants: { map: false, chartsBySite: true },
      });
      expect(await platform.replaceTenantFeatures(owner, company, { map: true })).toMatchObject({ qrFallback: true });
      await platform.setTenantQr(owner, company, false);
      expect((await read(company)).allowQrFallback).toBe(false);
      expect((await platform.tenantFeatures(owner, company)).grants).toEqual({ map: true });
    } finally {
      await q.rollbackTransaction();
      await q.release();
      await db.destroy();
    }
  });
});
