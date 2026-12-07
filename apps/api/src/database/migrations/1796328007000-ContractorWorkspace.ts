import type { MigrationInterface, QueryRunner } from 'typeorm';

const functions = [
  'contractor_workspace()', 'contractor_clients()', 'contractor_create_workspace_client(uuid,text,text)',
  'contractor_archive_client(uuid,boolean)', 'contractor_default_login(uuid[])',
  'contractor_site_team(uuid)', 'contractor_add_guard(uuid)', 'contractor_site_usage()',
];

export class ContractorWorkspace1796328007000 implements MigrationInterface {
  async up(query: QueryRunner) {
    await query.query(`
      ALTER TABLE public.tenants
        ADD COLUMN client_archived_at timestamptz,
        ADD COLUMN workspace_client boolean NOT NULL DEFAULT false;
      ALTER TABLE public.memberships
        ADD COLUMN workspace_shared boolean NOT NULL DEFAULT false;

      CREATE FUNCTION public.contractor_workspace()
      RETURNS TABLE(root_id uuid, root_name text, root_slug text, is_root boolean,
                    can_create boolean, is_trial boolean, managed_client boolean, current_name text, legacy_access boolean)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
        SELECT root.id,root.display_name,root.slug,t.id=root.id,
          t.id=root.id AND (public.can_manage_client_companies() OR ct.expires_at>now()
            OR EXISTS (SELECT 1 FROM public.billing_charges
              WHERE tenant_id=root.id AND payment_status='approved' AND access_until>now())),
          COALESCE(ct.expires_at>now(),false),t.workspace_client,t.display_name,
          (t.login_access_code_hash IS NOT NULL OR t.login_card_uid IS NOT NULL)
        FROM public.tenants t
        JOIN public.tenants root ON root.id=COALESCE(t.contracting_tenant_id,t.id)
        JOIN public.memberships m ON m.tenant_id=t.id AND m.role_key='ADMIN'
        JOIN public.memberships parent ON parent.tenant_id=root.id AND parent.role_key='ADMIN' AND parent.user_id=m.user_id
        JOIN public.users u ON u.id=m.user_id AND u.is_active
        LEFT JOIN public.commercial_trials ct ON ct.tenant_id=root.id
        WHERE t.id=public.app_tenant_id() AND t.status='active' AND root.status='active'
          AND u.id=NULLIF(current_setting('app.user_id',true),'')::uuid
          AND (root.contractor_enabled OR ct.tenant_id IS NOT NULL OR t.id<>root.id
            OR EXISTS (SELECT 1 FROM public.tenants child WHERE child.contracting_tenant_id=root.id))
      $$;

      CREATE FUNCTION public.contractor_clients()
      RETURNS TABLE(id uuid, name text, slug text, archived boolean, installations integer)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
        SELECT t.id,t.display_name,t.slug,t.client_archived_at IS NOT NULL,
          (SELECT count(*)::int FROM public.sites s WHERE s.tenant_id=t.id AND s.is_active)
        FROM public.contractor_workspace() w
        JOIN public.tenants t ON t.contracting_tenant_id=w.root_id
        JOIN public.memberships m ON m.tenant_id=t.id AND m.role_key='ADMIN'
        WHERE m.user_id=NULLIF(current_setting('app.user_id',true),'')::uuid
          AND (t.status='active' OR t.client_archived_at IS NOT NULL)
        ORDER BY t.client_archived_at IS NOT NULL,t.display_name,t.id
      $$;

      CREATE FUNCTION public.contractor_create_workspace_client(company uuid, legal_name text, company_name text)
      RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
      DECLARE
        scope record;
        actor uuid := NULLIF(current_setting('app.user_id',true),'')::uuid;
      BEGIN
        SELECT * INTO scope FROM public.contractor_workspace() WHERE is_root AND can_create;
        IF NOT FOUND THEN RETURN false; END IF;
        IF length(trim(legal_name)) NOT BETWEEN 3 AND 160 OR length(trim(company_name)) NOT BETWEEN 2 AND 100
          THEN RAISE EXCEPTION 'invalid client company' USING ERRCODE='22023'; END IF;

        INSERT INTO public.tenants(id,slug,legal_name,display_name,plan_key,contracting_tenant_id,workspace_client)
          VALUES(company,'cliente-'||company,trim(legal_name),trim(company_name),'base',scope.root_id,true);
        INSERT INTO public.memberships(tenant_id,user_id,role_key) VALUES(company,actor,'ADMIN');
        INSERT INTO public.commercial_trials(tenant_id,expires_at)
          SELECT company,expires_at FROM public.commercial_trials WHERE tenant_id=scope.root_id;
        INSERT INTO public.platform_audit_log(tenant_id,actor_user_id,action,metadata)
          VALUES(company,actor,'tenant.created',jsonb_build_object('source','contractor','parent_company',scope.root_id));
        RETURN true;
      END $$;

      CREATE FUNCTION public.contractor_archive_client(company uuid, archive boolean)
      RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
      DECLARE
        actor uuid := NULLIF(current_setting('app.user_id',true),'')::uuid;
        child public.tenants%ROWTYPE;
      BEGIN
        SELECT t.* INTO child FROM public.contractor_workspace() w
        JOIN public.tenants t ON t.contracting_tenant_id=w.root_id
        JOIN public.memberships m ON m.tenant_id=t.id AND m.role_key='ADMIN' AND m.user_id=actor
        WHERE w.is_root AND t.id=company FOR UPDATE OF t;
        IF NOT FOUND THEN RETURN 'missing'; END IF;
        IF archive AND child.client_archived_at IS NOT NULL THEN RETURN 'ok'; END IF;
        IF NOT archive AND child.client_archived_at IS NULL AND child.status='active' THEN RETURN 'ok'; END IF;
        IF (archive AND child.status<>'active') OR (NOT archive AND child.status<>'suspended')
          THEN RETURN 'missing'; END IF;

        IF archive THEN
          IF EXISTS (SELECT 1 FROM public.sites WHERE tenant_id=company AND is_active)
            OR EXISTS (SELECT 1 FROM public.patrols WHERE tenant_id=company AND status IN ('en_curso','pausada'))
            OR EXISTS (SELECT 1 FROM public.reference_walks WHERE tenant_id=company AND status='recording')
            THEN RETURN 'in_use'; END IF;
          IF EXISTS (SELECT 1 FROM public.billing_subscriptions WHERE tenant_id=company
            AND state IN ('creating','pending','authorized','paused'))
            THEN RETURN 'subscribed'; END IF;
        END IF;

        UPDATE public.tenants SET status=CASE WHEN archive THEN 'suspended' ELSE 'active' END,
          client_archived_at=CASE WHEN archive THEN now() ELSE NULL END WHERE id=company;
        INSERT INTO public.platform_audit_log(tenant_id,actor_user_id,action,metadata)
          VALUES(company,actor,CASE WHEN archive THEN 'tenant.suspended' ELSE 'tenant.reactivated' END,
            jsonb_build_object('source','contractor','parent_company',child.contracting_tenant_id));
        RETURN 'ok';
      END $$;

      CREATE FUNCTION public.contractor_default_login(candidates uuid[]) RETURNS uuid
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
        SELECT root.id FROM public.tenants root
        JOIN public.memberships m ON m.tenant_id=root.id AND m.role_key='ADMIN'
        JOIN public.users u ON u.id=m.user_id AND u.is_active
        WHERE root.id=ANY(candidates) AND root.status='active' AND root.contracting_tenant_id IS NULL
          AND u.id=NULLIF(current_setting('app.user_id',true),'')::uuid
          AND NOT EXISTS (
            SELECT 1 FROM unnest(candidates) AS candidate(id)
            WHERE candidate.id<>root.id AND NOT EXISTS (
              SELECT 1 FROM public.tenants child
              WHERE child.id=candidate.id AND child.contracting_tenant_id=root.id
            )
          )
      $$;

      CREATE FUNCTION public.contractor_site_team(target_site uuid)
      RETURNS TABLE(id uuid, given_name text, family_name text, assigned boolean)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
        SELECT u.id,u.given_name,u.family_name,EXISTS (
          SELECT 1 FROM public.guard_sites gs WHERE gs.tenant_id=s.tenant_id AND gs.site_id=s.id AND gs.guard_id=u.id
        )
        FROM public.contractor_workspace() w
        JOIN public.sites s ON s.tenant_id=public.app_tenant_id() AND s.id=target_site AND s.is_active
        JOIN public.users u ON u.is_active
        WHERE EXISTS (
          SELECT 1 FROM public.memberships m
          WHERE m.user_id=u.id AND m.role_key='GUARDIA' AND m.tenant_id IN (w.root_id,s.tenant_id)
        ) AND NOT EXISTS (
          SELECT 1 FROM public.memberships m
          WHERE m.user_id=u.id AND m.tenant_id=s.tenant_id AND m.role_key<>'GUARDIA'
        )
        ORDER BY u.given_name,u.family_name,u.id
      $$;

      CREATE FUNCTION public.contractor_add_guard(target_user uuid) RETURNS boolean
      LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
      DECLARE
        scope record;
        current_tenant uuid := public.app_tenant_id();
      BEGIN
        SELECT * INTO scope FROM public.contractor_workspace() WHERE NOT is_root;
        IF NOT FOUND THEN RETURN false; END IF;
        PERFORM 1 FROM public.users WHERE id=target_user AND is_active FOR UPDATE;
        IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM public.memberships
          WHERE tenant_id=scope.root_id AND user_id=target_user AND role_key='GUARDIA')
          OR EXISTS (SELECT 1 FROM public.memberships
            WHERE tenant_id=current_tenant AND user_id=target_user AND role_key<>'GUARDIA')
          THEN RETURN false; END IF;
        INSERT INTO public.memberships(tenant_id,user_id,role_key,workspace_shared)
          VALUES(current_tenant,target_user,'GUARDIA',true) ON CONFLICT DO NOTHING;
        RETURN true;
      END $$;

      CREATE FUNCTION public.contractor_site_usage() RETURNS integer
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
        SELECT count(*)::int FROM public.contractor_workspace() w
        JOIN public.tenants t ON t.id=w.root_id OR (t.contracting_tenant_id=w.root_id AND t.workspace_client)
        JOIN public.sites s ON s.tenant_id=t.id AND s.is_active
        WHERE w.is_root AND t.status='active'
      $$;
    `);
    for (const signature of functions) {
      await query.query(`REVOKE ALL ON FUNCTION public.${signature} FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION public.${signature} TO sentrycore_app`);
    }

    // Las licencias emitidas antes de esta migración conservan su ámbito.
    await this.sessionPolicy(query, true);
  }

  private sessionPolicy(query: QueryRunner, useContractor: boolean) {
    const trial = 'NOT EXISTS (SELECT 1 FROM public.commercial_trials WHERE tenant_id=t.id AND expires_at<=now())';
    const paid = `EXISTS (SELECT 1 FROM public.billing_charges
      WHERE ${useContractor ? '(tenant_id=t.id OR (t.workspace_client AND tenant_id=t.contracting_tenant_id))' : 'tenant_id=t.id'}
        AND payment_status='approved' AND access_until>now())`;
    const eligible = `(${trial} OR ${paid})`;
    const contractingActive = useContractor
      ? "AND (NOT t.workspace_client OR EXISTS (SELECT 1 FROM public.tenants root WHERE root.id=t.contracting_tenant_id AND root.status='active'))"
      : '';
    return query.query(`
      CREATE OR REPLACE FUNCTION public.is_active_tenant_session(session_user_id uuid, session_tenant_id uuid, session_role text)
      RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
        SELECT EXISTS (
          SELECT 1 FROM public.tenants t JOIN public.memberships m ON m.tenant_id=t.id
          JOIN public.users u ON u.id=m.user_id
          WHERE t.id=session_tenant_id AND t.status='active' AND m.user_id=session_user_id
            AND m.role_key=session_role AND u.is_active AND ${eligible} ${contractingActive}
        )
      $$;
      CREATE OR REPLACE FUNCTION public.billing_admin_only(p_user uuid,p_tenant uuid)
      RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
        SELECT EXISTS (
          SELECT 1 FROM public.tenants t JOIN public.memberships m ON m.tenant_id=t.id
          JOIN public.users u ON u.id=m.user_id
          WHERE t.id=p_tenant AND t.status='active' AND u.id=p_user AND u.is_active
            AND m.role_key='ADMIN' AND NOT ${eligible} ${contractingActive}
        )
      $$;
    `);
  }

  async down(query: QueryRunner) {
    await this.sessionPolicy(query, false);
    for (const signature of [...functions].reverse()) await query.query(`DROP FUNCTION public.${signature}`);
    await query.query(`ALTER TABLE public.memberships DROP COLUMN IF EXISTS workspace_shared;
      ALTER TABLE public.tenants DROP COLUMN workspace_client, DROP COLUMN client_archived_at`);
  }
}
