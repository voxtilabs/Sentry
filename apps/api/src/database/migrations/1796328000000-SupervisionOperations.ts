import type { MigrationInterface, QueryRunner } from 'typeorm';

export class SupervisionOperations1796328000000 implements MigrationInterface {
  name = 'SupervisionOperations1796328000000';

  async up(query: QueryRunner) {
    await query.query(`ALTER TABLE tenants ADD COLUMN login_access_code_encrypted bytea
      CHECK (octet_length(login_access_code_encrypted) = 38)`);
    await query.query(`ALTER TABLE shift_assignments ADD COLUMN has_manual_patrols boolean NOT NULL DEFAULT false`);
    await query.query(`CREATE TABLE guard_login_presence (
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      guard_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      entered_at timestamptz NOT NULL,
      PRIMARY KEY(tenant_id,guard_id)
    )`);
    await query.query('ALTER TABLE guard_login_presence ENABLE ROW LEVEL SECURITY');
    await query.query('ALTER TABLE guard_login_presence FORCE ROW LEVEL SECURITY');
    await query.query(`CREATE POLICY guard_login_presence_tenant ON guard_login_presence
      USING (tenant_id=app_tenant_id()) WITH CHECK (tenant_id=app_tenant_id())`);
    await query.query('GRANT SELECT,INSERT,UPDATE ON guard_login_presence TO sentrycore_app');
    await query.query('REVOKE DELETE ON guard_login_presence FROM sentrycore_app');
    await query.query(`ALTER TABLE guard_personal_data
      ALTER COLUMN encrypted_rut DROP NOT NULL,
      ADD COLUMN encrypted_contacts bytea CHECK (octet_length(encrypted_contacts) BETWEEN 29 AND 1024),
      ADD COLUMN shift_category text CHECK (shift_category IN ('dia','tarde','noche'))`);
    await query.query('CREATE POLICY commercial_trials_no_direct_access ON commercial_trials USING (false) WITH CHECK (false)');
    await query.query(`CREATE FUNCTION trial_create_company(
      company uuid, company_slug text, legal_name text, company_name text, code_hash text, encrypted_code bytea
    ) RETURNS timestamptz LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
      DECLARE
        parent uuid := public.app_tenant_id();
        actor uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
        deadline timestamptz;
      BEGIN
        SELECT ct.expires_at INTO deadline FROM public.commercial_trials ct
        JOIN public.tenants t ON t.id=ct.tenant_id
        JOIN public.memberships m ON m.tenant_id=t.id
        JOIN public.users u ON u.id=m.user_id
        WHERE t.id=parent AND t.status='active' AND u.id=actor AND u.is_active
          AND m.role_key='ADMIN' AND ct.expires_at>now();
        IF deadline IS NULL THEN RETURN NULL; END IF;
        IF company_slug !~ '^prueba-[a-f0-9-]{36}$' OR length(trim(legal_name)) NOT BETWEEN 3 AND 160
          OR length(trim(company_name)) NOT BETWEEN 2 AND 100 OR code_hash !~ '^[a-f0-9]{64}$'
          OR octet_length(encrypted_code) <> 38 THEN
          RAISE EXCEPTION 'invalid trial company' USING ERRCODE='22023';
        END IF;

        INSERT INTO public.tenants(id,slug,legal_name,display_name,plan_key,login_access_code_hash,
          login_access_code_encrypted,login_access_code_updated_at)
          VALUES(company,company_slug,trim(legal_name),trim(company_name),'base',code_hash,encrypted_code,now());
        INSERT INTO public.memberships(tenant_id,user_id,role_key) VALUES(company,actor,'ADMIN');
        INSERT INTO public.commercial_trials(tenant_id,expires_at) VALUES(company,deadline);
        INSERT INTO public.platform_audit_log(tenant_id,actor_user_id,action,metadata)
          VALUES(company,actor,'tenant.created',jsonb_build_object('source','commercial_trial','parent_company',parent));
        RETURN deadline;
      END $$`);
    await query.query('REVOKE ALL ON FUNCTION trial_create_company(uuid,text,text,text,text,bytea) FROM PUBLIC');
    await query.query('GRANT EXECUTE ON FUNCTION trial_create_company(uuid,text,text,text,text,bytea) TO sentrycore_app');
    await query.query(`CREATE FUNCTION supervisor_archive_guard(target_user uuid) RETURNS text
      LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
      DECLARE
        company uuid := public.app_tenant_id();
        actor uuid := NULLIF(current_setting('app.user_id', true), '')::uuid;
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM public.memberships m JOIN public.users u ON u.id=m.user_id
          WHERE m.user_id=actor AND m.tenant_id=company AND m.role_key='SUPERVISOR' AND u.is_active
        ) OR NOT EXISTS (
          SELECT 1 FROM public.memberships m WHERE m.user_id=target_user
          AND m.tenant_id=company AND m.role_key='GUARDIA'
        ) OR EXISTS (
          SELECT 1 FROM public.memberships m WHERE m.user_id=target_user AND m.tenant_id<>company
        ) OR EXISTS (
          SELECT 1 FROM public.platform_memberships WHERE user_id=target_user
        ) OR NOT EXISTS (
          SELECT 1 FROM public.guard_sites WHERE tenant_id=company AND guard_id=target_user
        ) OR EXISTS (
          SELECT 1 FROM public.guard_sites gs WHERE gs.tenant_id=company AND gs.guard_id=target_user
          AND NOT EXISTS (SELECT 1 FROM public.supervisor_sites ss WHERE ss.tenant_id=company
            AND ss.supervisor_id=actor AND ss.site_id=gs.site_id)
        ) THEN RETURN 'forbidden'; END IF;

        PERFORM 1 FROM public.users WHERE id=target_user FOR UPDATE;
        IF EXISTS (SELECT 1 FROM public.patrols WHERE tenant_id=company
          AND guard_id=target_user AND status IN ('en_curso','pausada')) THEN RETURN 'busy'; END IF;

        UPDATE public.users SET is_active=false,updated_at=now() WHERE id=target_user;
        RETURN 'archived';
      END $$`);
    await query.query('REVOKE ALL ON FUNCTION supervisor_archive_guard(uuid) FROM PUBLIC');
    await query.query('GRANT EXECUTE ON FUNCTION supervisor_archive_guard(uuid) TO sentrycore_app');
  }

  async down(query: QueryRunner) {
    await query.query('DROP FUNCTION supervisor_archive_guard(uuid)');
    await query.query('DROP FUNCTION trial_create_company(uuid,text,text,text,text,bytea)');
    await query.query('DROP POLICY commercial_trials_no_direct_access ON commercial_trials');
    await query.query('DROP TABLE guard_login_presence');
    await query.query('ALTER TABLE shift_assignments DROP COLUMN has_manual_patrols');
    await query.query('DELETE FROM guard_personal_data WHERE encrypted_rut IS NULL');
    await query.query(`ALTER TABLE guard_personal_data
      DROP COLUMN shift_category, DROP COLUMN encrypted_contacts, ALTER COLUMN encrypted_rut SET NOT NULL`);
    await query.query('ALTER TABLE tenants DROP COLUMN login_access_code_encrypted');
  }
}
