import type { MigrationInterface, QueryRunner } from 'typeorm';

export class GuardPresenceBySite1797000000000 implements MigrationInterface {
  name = 'GuardPresenceBySite1797000000000';

  async up(query: QueryRunner) {
    await query.query(`CREATE TABLE guard_site_presence (
      tenant_id uuid NOT NULL,
      guard_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      site_id uuid NOT NULL,
      entered_at timestamptz NOT NULL,
      session_id uuid,
      exited_at timestamptz,
      PRIMARY KEY (tenant_id, guard_id, site_id),
      FOREIGN KEY (tenant_id, site_id) REFERENCES sites(tenant_id, id) ON DELETE CASCADE
    )`);
    await query.query('ALTER TABLE guard_login_presence NO FORCE ROW LEVEL SECURITY');
    await query.query(`INSERT INTO guard_site_presence (tenant_id, guard_id, site_id, entered_at, session_id, exited_at)
      SELECT tenant_id, guard_id, site_id, entered_at, session_id, exited_at
      FROM guard_login_presence WHERE site_id IS NOT NULL`);
    await query.query('ALTER TABLE guard_login_presence FORCE ROW LEVEL SECURITY');
    await query.query('ALTER TABLE guard_site_presence ENABLE ROW LEVEL SECURITY');
    await query.query('ALTER TABLE guard_site_presence FORCE ROW LEVEL SECURITY');
    await query.query(`CREATE POLICY guard_site_presence_tenant ON guard_site_presence
      USING (tenant_id=app_tenant_id()) WITH CHECK (tenant_id=app_tenant_id())`);
    await query.query('GRANT SELECT, INSERT, UPDATE ON guard_site_presence TO sentrycore_app');
    await query.query('REVOKE DELETE ON guard_site_presence FROM sentrycore_app');
  }

  async down(query: QueryRunner) {
    await query.query('DROP TABLE guard_site_presence');
  }
}
