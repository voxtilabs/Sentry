import type { MigrationInterface, QueryRunner } from 'typeorm';

function sessionCheck(expiryCondition: string) {
  return `
    CREATE OR REPLACE FUNCTION public.is_active_tenant_session(
      session_user_id uuid, session_tenant_id uuid, session_role text
    )
    RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path = pg_catalog, public
    AS $$
      SELECT EXISTS (
        SELECT 1
        FROM public.tenants
        JOIN public.memberships ON memberships.tenant_id = tenants.id
        JOIN public.users ON users.id = memberships.user_id
        WHERE tenants.id = session_tenant_id
          AND tenants.status = 'active'
          ${expiryCondition}
          AND memberships.user_id = session_user_id
          AND memberships.role_key = session_role
          AND users.is_active
      )
    $$
  `;
}

export class CommercialTrial1795370400000 implements MigrationInterface {
  name = 'CommercialTrial1795370400000';

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(`
      CREATE TABLE public.commercial_trials (
        tenant_id uuid PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
        expires_at timestamptz NOT NULL
      );
      ALTER TABLE public.commercial_trials ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.commercial_trials FORCE ROW LEVEL SECURITY;
      REVOKE ALL ON TABLE public.commercial_trials FROM PUBLIC, sentrycore_app;
    `);
    await runner.query(`
      CREATE FUNCTION public.platform_mark_commercial_trial(actor_id uuid, new_tenant_id uuid, invitation_hash text)
      RETURNS void LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = pg_catalog, public
      AS $$
      BEGIN
        PERFORM public.assert_platform_superadmin(actor_id);
        INSERT INTO public.commercial_trials (tenant_id, expires_at)
        SELECT tenant.id, token.expires_at
        FROM public.tenants AS tenant
        JOIN public.auth_action_tokens AS token ON token.tenant_id = tenant.id
        WHERE tenant.id = new_tenant_id AND tenant.slug LIKE 'prueba-%'
          AND tenant.created_at = now() AND token.token_hash = invitation_hash
          AND token.purpose = 'invitation' AND token.used_at IS NULL
          AND token.expires_at > now() AND token.expires_at <= clock_timestamp() + interval '120 hours';
        IF NOT FOUND THEN
          RAISE EXCEPTION 'invalid commercial trial' USING ERRCODE = '22023';
        END IF;
      END;
      $$;
      REVOKE ALL ON FUNCTION public.platform_mark_commercial_trial(uuid, uuid, text) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION public.platform_mark_commercial_trial(uuid, uuid, text) TO sentrycore_app;
    `);
    await runner.query(sessionCheck(`AND NOT EXISTS (
            SELECT 1 FROM public.commercial_trials AS trial
            WHERE trial.tenant_id = tenants.id AND trial.expires_at <= now()
          )`));
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(sessionCheck(''));
    await runner.query('DROP FUNCTION public.platform_mark_commercial_trial(uuid, uuid, text)');
    await runner.query('DROP TABLE public.commercial_trials');
  }
}
