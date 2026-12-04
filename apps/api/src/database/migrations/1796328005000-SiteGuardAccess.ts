import type { MigrationInterface, QueryRunner } from 'typeorm';

export class SiteGuardAccess1796328005000 implements MigrationInterface {
  name = 'SiteGuardAccess1796328005000';

  async up(runner: QueryRunner) {
    await runner.query(`ALTER TABLE sites ADD COLUMN guard_access_code_hash text
      CHECK (guard_access_code_hash IS NULL OR guard_access_code_hash ~ '^[0-9a-f]{64}$'),
      ADD COLUMN guard_access_code_encrypted bytea`);
    await runner.query(`CREATE UNIQUE INDEX sites_guard_access_code_idx ON sites(guard_access_code_hash)
      WHERE guard_access_code_hash IS NOT NULL`);
    await runner.query(`CREATE FUNCTION authenticate_site_code(code_lookup text)
      RETURNS TABLE (user_id uuid, tenant_id uuid, tenant_name text, tenant_slug text,
        role_key text, guard_name text, site_id uuid, site_name text)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
        SELECT u.id,t.id,t.display_name,t.slug,m.role_key,
          trim(u.given_name||' '||u.family_name),s.id,s.name
        FROM public.sites s JOIN public.tenants t ON t.id=s.tenant_id AND t.status='active'
        JOIN public.guard_sites gs ON gs.tenant_id=s.tenant_id AND gs.site_id=s.id
        JOIN public.memberships m ON m.tenant_id=gs.tenant_id AND m.user_id=gs.guard_id AND m.role_key='GUARDIA'
        JOIN public.users u ON u.id=m.user_id AND u.is_active
        WHERE s.is_active AND s.guard_access_code_hash=code_lookup
        ORDER BY u.given_name,u.family_name,u.id
      $$`);
    await runner.query('REVOKE ALL ON FUNCTION authenticate_site_code(text) FROM PUBLIC');
    await runner.query('GRANT EXECUTE ON FUNCTION authenticate_site_code(text) TO sentrycore_app');
    await runner.query(`ALTER TABLE guard_login_presence
      ADD COLUMN site_id uuid, ADD COLUMN session_id uuid, ADD COLUMN exited_at timestamptz,
      ADD FOREIGN KEY(tenant_id,site_id) REFERENCES sites(tenant_id,id) ON DELETE SET NULL (site_id)`);
    await runner.query(`CREATE INDEX visitor_history_idx ON visitor_sessions(tenant_id,site_id,entered_at_device DESC,id DESC)`);
  }

  async down(runner: QueryRunner) {
    await runner.query('DROP INDEX visitor_history_idx');
    await runner.query('ALTER TABLE guard_login_presence DROP COLUMN site_id, DROP COLUMN session_id, DROP COLUMN exited_at');
    await runner.query('DROP FUNCTION authenticate_site_code(text)');
    await runner.query('ALTER TABLE sites DROP COLUMN guard_access_code_hash, DROP COLUMN guard_access_code_encrypted');
  }
}
