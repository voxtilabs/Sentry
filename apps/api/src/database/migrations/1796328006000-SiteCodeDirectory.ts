import type { MigrationInterface, QueryRunner } from 'typeorm';

import { newSiteAccessCode } from '../../auth/company-code';

export class SiteCodeDirectory1796328006000 implements MigrationInterface {
  name = 'SiteCodeDirectory1796328006000';

  async up(runner: QueryRunner) {
    await runner.query(`ALTER TABLE sites ADD COLUMN guard_access_is_dedicated boolean NOT NULL DEFAULT false`);
    // Los códigos emitidos antes del catálogo distinguían puestos dedicados (Maquinaria).
    await runner.query('UPDATE sites SET guard_access_is_dedicated=true WHERE guard_access_code_hash IS NOT NULL');
    const missing: Array<{ id: string }> = await runner.query(
      'SELECT id FROM sites WHERE guard_access_code_hash IS NULL ORDER BY id',
    );
    for (const { id } of missing) {
      const { lookup, encrypted } = newSiteAccessCode();
      await runner.query(`UPDATE sites SET guard_access_code_hash=$2,guard_access_code_encrypted=$3
        WHERE id=$1 AND guard_access_code_hash IS NULL`,[id,lookup,encrypted]);
    }
    await runner.query(`CREATE FUNCTION staff_guard_site_codes()
      RETURNS TABLE(site_id uuid,lookup text,encrypted bytea)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
        SELECT s.id,s.guard_access_code_hash,s.guard_access_code_encrypted
        FROM public.staff_company_portfolio() p
        CROSS JOIN LATERAL jsonb_array_elements(p.sites) AS visible(site)
        JOIN public.sites s ON s.tenant_id=p.tenant_id AND s.id=(visible.site->>'id')::uuid
        WHERE s.is_active AND s.guard_access_code_hash IS NOT NULL AND s.guard_access_code_encrypted IS NOT NULL
      $$`);
    await runner.query('REVOKE ALL ON FUNCTION staff_guard_site_codes() FROM PUBLIC');
    await runner.query('GRANT EXECUTE ON FUNCTION staff_guard_site_codes() TO sentrycore_app');
  }

  async down(runner: QueryRunner) {
    await runner.query('DROP FUNCTION staff_guard_site_codes()');
    // Los códigos entregados sobreviven una reversión de la pantalla.
    await runner.query('ALTER TABLE sites DROP COLUMN guard_access_is_dedicated');
  }
}
