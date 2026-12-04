import type { MigrationInterface, QueryRunner } from 'typeorm';

export class PatrolReviewAndClientScope1796328001000 implements MigrationInterface {
  name = 'PatrolReviewAndClientScope1796328001000';

  async up(query: QueryRunner) {
    await query.query(`INSERT INTO permissions(key,description)
      VALUES ('reference:manage','Configurar y grabar una ronda patrón') ON CONFLICT DO NOTHING`);
    await query.query(`INSERT INTO role_permissions(role_key,permission_key) VALUES
      ('ADMIN','reference:manage'),('SUPERVISOR','reference:manage'),('ADMIN','device:signing-key:enroll')
      ON CONFLICT DO NOTHING`);
    await query.query('ALTER TABLE reference_walks ADD COLUMN location_notice_acknowledged_at timestamptz');
    await query.query('ALTER TABLE routes ADD COLUMN reference_setup_points uuid[]');
    await query.query(`ALTER TABLE tenants ADD COLUMN contracting_tenant_id uuid REFERENCES tenants(id) ON DELETE SET NULL
      CHECK (contracting_tenant_id != id), ADD COLUMN contractor_enabled boolean NOT NULL DEFAULT false`);
    await query.query('CREATE INDEX tenants_contracting_tenant_idx ON tenants(contracting_tenant_id) WHERE contracting_tenant_id IS NOT NULL');
    await query.query(`CREATE TABLE patrol_reviews (
      tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      patrol_id uuid NOT NULL,
      reviewed_by uuid REFERENCES users(id) ON DELETE SET NULL,
      reviewed_at timestamptz NOT NULL DEFAULT now(),
      note text NOT NULL CHECK (length(trim(note)) BETWEEN 3 AND 300),
      PRIMARY KEY (tenant_id,patrol_id),
      FOREIGN KEY (tenant_id,patrol_id) REFERENCES patrols(tenant_id,id) ON DELETE CASCADE
    )`);
    await query.query('ALTER TABLE patrol_reviews ENABLE ROW LEVEL SECURITY');
    await query.query('ALTER TABLE patrol_reviews FORCE ROW LEVEL SECURITY');
    await query.query(`CREATE POLICY patrol_reviews_tenant ON patrol_reviews
      USING (tenant_id=app_tenant_id()) WITH CHECK (tenant_id=app_tenant_id())`);
    await query.query('GRANT SELECT,INSERT ON patrol_reviews TO sentrycore_app');
    await query.query('REVOKE UPDATE,DELETE ON patrol_reviews FROM sentrycore_app');
    await query.query(`CREATE FUNCTION can_manage_client_companies() RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
        SELECT EXISTS (
          SELECT 1 FROM public.tenants t JOIN public.memberships m ON m.tenant_id=t.id
          JOIN public.users u ON u.id=m.user_id
          WHERE t.id=public.app_tenant_id() AND t.status='active' AND t.contractor_enabled
            AND t.contracting_tenant_id IS NULL AND m.role_key='ADMIN' AND u.is_active
            AND u.id=NULLIF(current_setting('app.user_id',true),'')::uuid
            AND NOT EXISTS (SELECT 1 FROM public.commercial_trials WHERE tenant_id=t.id)
        )
      $$`);
    await query.query('REVOKE ALL ON FUNCTION can_manage_client_companies() FROM PUBLIC');
    await query.query('GRANT EXECUTE ON FUNCTION can_manage_client_companies() TO sentrycore_app');
    await query.query(`CREATE FUNCTION contractor_create_client(
      company uuid, company_slug text, legal_name text, company_name text, code_hash text, encrypted_code bytea
    ) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
      DECLARE
        parent uuid := public.app_tenant_id();
        actor uuid := NULLIF(current_setting('app.user_id',true),'')::uuid;
      BEGIN
        IF NOT public.can_manage_client_companies() THEN RETURN false; END IF;
        IF company_slug !~ '^cliente-[a-f0-9-]{36}$' OR length(trim(legal_name)) NOT BETWEEN 3 AND 160
          OR length(trim(company_name)) NOT BETWEEN 2 AND 100 OR code_hash !~ '^[a-f0-9]{64}$'
          OR octet_length(encrypted_code) <> 38 THEN RAISE EXCEPTION 'invalid client company' USING ERRCODE='22023'; END IF;

        INSERT INTO public.tenants(id,slug,legal_name,display_name,plan_key,contracting_tenant_id,
          login_access_code_hash,login_access_code_encrypted,login_access_code_updated_at)
          VALUES(company,company_slug,trim(legal_name),trim(company_name),'base',parent,code_hash,encrypted_code,now());
        INSERT INTO public.memberships(tenant_id,user_id,role_key) VALUES(company,actor,'ADMIN');
        INSERT INTO public.platform_audit_log(tenant_id,actor_user_id,action,metadata)
          VALUES(company,actor,'tenant.created',jsonb_build_object('source','contractor','parent_company',parent));
        RETURN true;
      END $$`);
    await query.query('REVOKE ALL ON FUNCTION contractor_create_client(uuid,text,text,text,text,bytea) FROM PUBLIC');
    await query.query('GRANT EXECUTE ON FUNCTION contractor_create_client(uuid,text,text,text,text,bytea) TO sentrycore_app');
    await query.query(`CREATE FUNCTION remember_company_contractor(child uuid, parent uuid) RETURNS void
      LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
      DECLARE
        actor uuid := NULLIF(current_setting('app.user_id',true),'')::uuid;
      BEGIN
        IF parent<>public.app_tenant_id() OR NOT EXISTS (
          SELECT 1 FROM public.commercial_trials p JOIN public.commercial_trials c ON c.expires_at=p.expires_at
          JOIN public.memberships m ON m.tenant_id=p.tenant_id AND m.user_id=actor AND m.role_key='ADMIN'
          JOIN public.memberships n ON n.tenant_id=c.tenant_id AND n.user_id=actor AND n.role_key='ADMIN'
          JOIN public.tenants t ON t.id=c.tenant_id
          WHERE p.tenant_id=parent AND c.tenant_id=child AND p.expires_at>now()
            AND t.created_at=now() AND t.contracting_tenant_id IS NULL
        ) THEN RAISE EXCEPTION 'invalid contractor mapping' USING ERRCODE='42501'; END IF;
        UPDATE public.tenants child_t SET contracting_tenant_id=coalesce(parent_t.contracting_tenant_id,parent_t.id)
          FROM public.tenants parent_t WHERE child_t.id=child AND parent_t.id=parent;
      END $$`);
    await query.query('REVOKE ALL ON FUNCTION remember_company_contractor(uuid,uuid) FROM PUBLIC');
    await query.query('GRANT EXECUTE ON FUNCTION remember_company_contractor(uuid,uuid) TO sentrycore_app');
    await query.query(`CREATE FUNCTION staff_client_companies()
      RETURNS TABLE(id uuid,name text,contractor_id uuid,contractor_name text,group_name text)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
        SELECT child.id,child.display_name,parent.id,parent.display_name,g.name
        FROM public.staff_company_portfolio() own
        JOIN public.tenants child ON child.id=own.tenant_id
        JOIN public.tenants parent ON parent.id=child.contracting_tenant_id
        LEFT JOIN public.company_group_tenants m ON m.tenant_id=child.id
        LEFT JOIN public.company_groups g ON g.id=m.group_id
        WHERE EXISTS (SELECT 1 FROM public.memberships WHERE tenant_id=parent.id
          AND user_id=NULLIF(current_setting('app.user_id',true),'')::uuid AND role_key='ADMIN')
        ORDER BY child.display_name
      $$`);
    await query.query('REVOKE ALL ON FUNCTION staff_client_companies() FROM PUBLIC');
    await query.query('GRANT EXECUTE ON FUNCTION staff_client_companies() TO sentrycore_app');
  }

  async down(query: QueryRunner) {
    await query.query('DROP FUNCTION staff_client_companies()');
    await query.query('DROP FUNCTION remember_company_contractor(uuid,uuid)');
    await query.query('DROP FUNCTION contractor_create_client(uuid,text,text,text,text,bytea)');
    await query.query('DROP FUNCTION can_manage_client_companies()');
    await query.query('DROP TABLE patrol_reviews');
    await query.query('ALTER TABLE tenants DROP COLUMN contracting_tenant_id, DROP COLUMN contractor_enabled');
    await query.query('ALTER TABLE routes DROP COLUMN reference_setup_points');
    await query.query('ALTER TABLE reference_walks DROP COLUMN location_notice_acknowledged_at');
    await query.query(`DELETE FROM role_permissions WHERE permission_key='reference:manage'
      OR (role_key='ADMIN' AND permission_key='device:signing-key:enroll')`);
    await query.query("DELETE FROM permissions WHERE key='reference:manage'");
  }
}
