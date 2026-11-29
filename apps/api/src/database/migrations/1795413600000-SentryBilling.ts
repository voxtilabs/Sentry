import type { MigrationInterface, QueryRunner } from 'typeorm';

const trialCondition = `NOT EXISTS (SELECT 1 FROM public.commercial_trials
  WHERE tenant_id=t.id AND expires_at<=now())`;
const paidCondition = `EXISTS (SELECT 1 FROM public.billing_charges
  WHERE tenant_id=t.id AND payment_status='approved' AND access_until>now())`;

function sessionCheck(condition: string) {
  return `CREATE OR REPLACE FUNCTION public.is_active_tenant_session(
    session_user_id uuid, session_tenant_id uuid, session_role text
  ) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
    SELECT EXISTS (
      SELECT 1 FROM public.tenants t
      JOIN public.memberships m ON m.tenant_id=t.id
      JOIN public.users u ON u.id=m.user_id
      WHERE t.id=session_tenant_id AND t.status='active' AND m.user_id=session_user_id
        AND m.role_key=session_role AND u.is_active AND (${condition})
    )
  $$`;
}

export class SentryBilling1795413600000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    await runner.query(`
      CREATE TABLE public.billing_connector_settings (
        singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
        credentials bytea NOT NULL,
        collector_id text NOT NULL,
        enabled boolean NOT NULL DEFAULT false,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE public.billing_connector_settings ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.billing_connector_settings FORCE ROW LEVEL SECURITY;
      REVOKE ALL ON public.billing_connector_settings FROM PUBLIC, sentrycore_app;

      CREATE TABLE public.billing_profiles (
        tenant_id uuid PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
        profile jsonb NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE public.billing_subscriptions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
        merchant_subscription text UNIQUE,
        checkout_url text,
        merchant_updated_at timestamptz,
        state text NOT NULL CHECK (state IN ('creating','pending','authorized','paused','cancelled','failed')),
        recintos integer NOT NULL CHECK (recintos BETWEEN 1 AND 1000),
        extra_supervisors integer NOT NULL CHECK (extra_supervisors BETWEEN 0 AND 1000),
        white_label boolean NOT NULL,
        net_clp integer NOT NULL CHECK (net_clp>0),
        vat_clp integer NOT NULL CHECK (vat_clp>=0),
        profile jsonb NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE(tenant_id,id)
      );
      CREATE UNIQUE INDEX billing_one_open_subscription ON public.billing_subscriptions(tenant_id)
        WHERE state IN ('creating','pending','authorized','paused');
      CREATE TABLE public.billing_charges (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
        subscription_id uuid NOT NULL,
        merchant_payment text NOT NULL UNIQUE,
        payment_status text NOT NULL CHECK (payment_status IN ('approved','refunded','charged_back')),
        payment_updated_at timestamptz NOT NULL,
        paid_at timestamptz NOT NULL,
        access_until timestamptz NOT NULL,
        fiscal_profile jsonb NOT NULL,
        tax_folio text UNIQUE,
        tax_pdf bytea,
        uploaded_at timestamptz,
        notified_at timestamptz,
        FOREIGN KEY (tenant_id,subscription_id) REFERENCES public.billing_subscriptions(tenant_id,id) ON DELETE CASCADE,
        CHECK ((tax_folio IS NULL)=(tax_pdf IS NULL))
      );
      CREATE INDEX billing_charges_by_tenant ON public.billing_charges(tenant_id, access_until DESC);
      CREATE POLICY billing_profile_scope ON public.billing_profiles
        USING (tenant_id=public.app_tenant_id()) WITH CHECK (tenant_id=public.app_tenant_id());
      CREATE POLICY billing_subscription_read ON public.billing_subscriptions FOR SELECT
        USING (tenant_id=public.app_tenant_id());
      CREATE POLICY billing_charge_read ON public.billing_charges FOR SELECT
        USING (tenant_id=public.app_tenant_id());
    `);
    for (const table of ['billing_profiles', 'billing_subscriptions', 'billing_charges']) {
      await runner.query(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;
        ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;
        REVOKE ALL ON public.${table} FROM PUBLIC, sentrycore_app;
        GRANT SELECT ON public.${table} TO sentrycore_app;`);
    }
    await runner.query('GRANT INSERT, UPDATE ON public.billing_profiles TO sentrycore_app');
    await runner.query(`
      CREATE FUNCTION public.billing_admin_only(p_user uuid,p_tenant uuid)
      RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
        SELECT EXISTS (
          SELECT 1 FROM public.tenants t JOIN public.memberships m ON m.tenant_id=t.id
          JOIN public.users u ON u.id=m.user_id
          WHERE t.id=p_tenant AND t.status='active' AND u.id=p_user AND u.is_active
            AND m.role_key='ADMIN' AND NOT (${trialCondition} OR ${paidCondition})
        )
      $$;

      CREATE FUNCTION public.billing_trial_deadline()
      RETURNS timestamptz LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
        SELECT expires_at FROM public.commercial_trials WHERE tenant_id=public.app_tenant_id()
      $$;

      CREATE FUNCTION public.billing_read_connector()
      RETURNS TABLE(credentials bytea,collector_id text,enabled boolean,updated_at timestamptz)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
        SELECT s.credentials,s.collector_id,s.enabled,s.updated_at FROM public.billing_connector_settings s
        WHERE singleton
      $$;

      CREATE FUNCTION public.billing_set_connector(p_actor uuid,p_payload bytea,p_collector text,p_enabled boolean)
      RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
      BEGIN
        PERFORM public.assert_platform_superadmin(p_actor);
        IF EXISTS (SELECT 1 FROM public.billing_connector_settings s WHERE s.collector_id<>p_collector)
          AND EXISTS (SELECT 1 FROM public.billing_subscriptions WHERE merchant_subscription IS NOT NULL AND state<>'cancelled') THEN
          RAISE EXCEPTION 'active subscriptions for another merchant' USING ERRCODE='23514';
        END IF;
        INSERT INTO public.billing_connector_settings(credentials,collector_id,enabled)
        VALUES(p_payload,p_collector,p_enabled) ON CONFLICT(singleton) DO UPDATE
          SET credentials=EXCLUDED.credentials,collector_id=EXCLUDED.collector_id,
            enabled=EXCLUDED.enabled,updated_at=now();
      END $$;

      CREATE FUNCTION public.billing_begin_checkout(
        p_tenant uuid,p_actor uuid,p_sites integer,p_supervisors integer,p_white boolean,p_net integer,p_vat integer
      ) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
      DECLARE next_id uuid;
      BEGIN
        IF NOT (public.billing_admin_only(p_actor,p_tenant)
          OR public.is_active_tenant_session(p_actor,p_tenant,'ADMIN')) THEN
          RAISE EXCEPTION 'billing scope denied' USING ERRCODE='42501';
        END IF;
        PERFORM pg_advisory_xact_lock(hashtext('billing-capacity'),hashtext(p_tenant::text));
        IF EXISTS (SELECT 1 FROM public.billing_charges
          WHERE tenant_id=p_tenant AND payment_status='approved' AND access_until>now()) THEN
          RAISE EXCEPTION 'billing period already paid' USING ERRCODE='23505';
        END IF;
        IF p_sites < (SELECT count(*) FROM public.sites WHERE tenant_id=p_tenant AND is_active)
          OR p_sites+p_supervisors < (SELECT count(*) FROM public.memberships m JOIN public.users u ON u.id=m.user_id
            WHERE m.tenant_id=p_tenant AND m.role_key='SUPERVISOR' AND u.is_active) THEN
          RAISE EXCEPTION 'insufficient billing capacity' USING ERRCODE='23514';
        END IF;
        INSERT INTO public.billing_subscriptions(tenant_id,state,recintos,extra_supervisors,white_label,net_clp,vat_clp,profile)
        SELECT p_tenant,'creating',p_sites,p_supervisors,p_white,p_net,p_vat,p.profile
        FROM public.billing_profiles p WHERE p.tenant_id=p_tenant
        RETURNING id INTO next_id;
        RETURN next_id;
      END $$;

      CREATE FUNCTION public.billing_reconcile_subscription(
        p_id uuid,p_remote text,p_state text,p_url text,p_total integer,p_updated timestamptz
      ) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
        UPDATE public.billing_subscriptions SET merchant_subscription=coalesce(merchant_subscription,p_remote),
          state=p_state,checkout_url=coalesce(p_url,checkout_url),merchant_updated_at=coalesce(p_updated,merchant_updated_at),updated_at=now()
        WHERE id=p_id AND (merchant_subscription IS NULL OR merchant_subscription=p_remote)
          AND net_clp+vat_clp=p_total AND state NOT IN ('cancelled','failed')
          AND (p_updated IS NULL OR merchant_updated_at IS NULL OR p_updated>=merchant_updated_at)
      $$;

      CREATE FUNCTION public.billing_checkout_failed(p_id uuid)
      RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
        UPDATE public.billing_subscriptions SET state='failed',updated_at=now()
        WHERE id=p_id AND state='creating' AND merchant_subscription IS NULL
      $$;

      CREATE FUNCTION public.billing_apply_charge(
        p_remote text,p_payment text,p_status text,p_amount integer,
        p_paid timestamptz,p_cycle timestamptz,p_updated timestamptz
      ) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
        INSERT INTO public.billing_charges(tenant_id,subscription_id,merchant_payment,payment_status,payment_updated_at,paid_at,access_until,fiscal_profile)
        SELECT s.tenant_id,s.id,p_payment,p_status,p_updated,p_paid,p_cycle+interval '1 month',coalesce(p.profile,s.profile)
        FROM public.billing_subscriptions s LEFT JOIN public.billing_profiles p ON p.tenant_id=s.tenant_id
        WHERE s.merchant_subscription=p_remote AND s.net_clp+s.vat_clp=p_amount
        ON CONFLICT(merchant_payment) DO UPDATE SET payment_status=EXCLUDED.payment_status,
          payment_updated_at=EXCLUDED.payment_updated_at
        WHERE billing_charges.subscription_id=EXCLUDED.subscription_id
          AND billing_charges.payment_updated_at<=EXCLUDED.payment_updated_at
          AND billing_charges.payment_status='approved'
      $$;
    `);

    await runner.query(`
      CREATE FUNCTION public.billing_platform_documents(p_actor uuid)
      RETURNS TABLE(id uuid,company text,profile jsonb,amount integer,paid_at timestamptz,
        payment_status text,tax_folio text,notified_at timestamptz)
      LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
      BEGIN
        PERFORM public.assert_platform_superadmin(p_actor);
        RETURN QUERY SELECT c.id,p.display_name,c.fiscal_profile,s.net_clp+s.vat_clp,
          c.paid_at,c.payment_status,c.tax_folio,c.notified_at
        FROM public.billing_charges c JOIN public.billing_subscriptions s ON c.subscription_id=s.id
        JOIN public.tenants p ON p.id=c.tenant_id
        ORDER BY (c.tax_folio IS NULL AND c.payment_status='approved') DESC,c.paid_at DESC LIMIT 200;
      END $$;

      CREATE FUNCTION public.billing_attach_document(p_actor uuid,p_id uuid,p_folio text,p_file bytea)
      RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
      BEGIN
        PERFORM public.assert_platform_superadmin(p_actor);
        UPDATE public.billing_charges SET tax_folio=p_folio,tax_pdf=p_file,uploaded_at=now()
        WHERE id=p_id AND payment_status='approved' AND tax_folio IS NULL;
        RETURN FOUND;
      END $$;

      CREATE FUNCTION public.billing_document_notice(p_actor uuid,p_id uuid)
      RETURNS TABLE(tenant_id uuid,email text,folio text)
      LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public AS $$
      BEGIN
        PERFORM public.assert_platform_superadmin(p_actor);
        RETURN QUERY SELECT c.tenant_id,(c.fiscal_profile->>'email'),c.tax_folio
        FROM public.billing_charges c
        WHERE c.id=p_id AND c.tax_folio IS NOT NULL AND c.notified_at IS NULL;
      END $$;

      CREATE FUNCTION public.billing_mark_notified(p_actor uuid,p_id uuid)
      RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
      BEGIN
        PERFORM public.assert_platform_superadmin(p_actor);
        UPDATE public.billing_charges SET notified_at=now() WHERE id=p_id AND tax_folio IS NOT NULL;
      END $$;
    `);
    await runner.query(`
      CREATE FUNCTION public.billing_assert_capacity(p_tenant uuid)
      RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
      DECLARE
        cap_sites integer;
        cap_supervisors integer;
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM public.billing_subscriptions WHERE tenant_id=p_tenant) THEN RETURN; END IF;
        PERFORM pg_advisory_xact_lock(hashtext('billing-capacity'),hashtext(p_tenant::text));
        SELECT s.recintos,s.recintos+s.extra_supervisors INTO cap_sites,cap_supervisors
        FROM public.billing_subscriptions s WHERE s.tenant_id=p_tenant AND (
          s.state IN ('creating','pending','authorized','paused')
          OR EXISTS (SELECT 1 FROM public.billing_charges c
            WHERE c.subscription_id=s.id AND c.payment_status='approved' AND c.access_until>now())
        ) ORDER BY s.updated_at DESC LIMIT 1;
        IF NOT FOUND THEN RETURN; END IF;
        IF cap_sites < (SELECT count(*) FROM public.sites WHERE tenant_id=p_tenant AND is_active)
          OR cap_supervisors < (SELECT count(*) FROM public.memberships m JOIN public.users u ON u.id=m.user_id
            WHERE m.tenant_id=p_tenant AND m.role_key='SUPERVISOR' AND u.is_active) THEN
          RAISE EXCEPTION 'El cambio supera los recintos o supervisores contratados. Revisa Facturación.'
            USING ERRCODE='23514', CONSTRAINT='billing_capacity';
        END IF;
      END $$;

      CREATE FUNCTION public.billing_site_change() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
      BEGIN
        IF NEW.is_active THEN PERFORM public.billing_assert_capacity(NEW.tenant_id); END IF;
        RETURN NEW;
      END $$;

      CREATE FUNCTION public.billing_membership_change() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
      BEGIN
        IF NEW.role_key='SUPERVISOR' THEN PERFORM public.billing_assert_capacity(NEW.tenant_id); END IF;
        RETURN NEW;
      END $$;

      CREATE FUNCTION public.billing_user_activation() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
      DECLARE scope record;
      BEGIN
        IF NEW.is_active AND NOT OLD.is_active THEN
          FOR scope IN SELECT tenant_id FROM public.memberships
            WHERE user_id=NEW.id AND role_key='SUPERVISOR' ORDER BY tenant_id
          LOOP
            PERFORM public.billing_assert_capacity(scope.tenant_id);
          END LOOP;
        END IF;
        RETURN NEW;
      END $$;

      CREATE TRIGGER billing_site_capacity AFTER INSERT OR UPDATE OF is_active ON public.sites
        FOR EACH ROW EXECUTE FUNCTION public.billing_site_change();
      CREATE TRIGGER billing_membership_capacity AFTER INSERT OR UPDATE OF role_key ON public.memberships
        FOR EACH ROW EXECUTE FUNCTION public.billing_membership_change();
      CREATE TRIGGER billing_activation_capacity AFTER UPDATE OF is_active ON public.users
        FOR EACH ROW EXECUTE FUNCTION public.billing_user_activation();
      REVOKE ALL ON FUNCTION public.billing_assert_capacity(uuid),public.billing_site_change(),
        public.billing_membership_change(),public.billing_user_activation() FROM PUBLIC,sentrycore_app;
    `);
    await runner.query(sessionCheck(`${trialCondition} OR ${paidCondition}`));
    await runner.query(`REVOKE ALL ON FUNCTION ${functions.join(', ')} FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION ${functions.join(', ')} TO sentrycore_app;`);
  }

  async down(runner: QueryRunner) {
    await runner.query(sessionCheck(trialCondition));
    await runner.query(`
      DROP TRIGGER billing_site_capacity ON public.sites;
      DROP TRIGGER billing_membership_capacity ON public.memberships;
      DROP TRIGGER billing_activation_capacity ON public.users;
      DROP FUNCTION public.billing_site_change(),public.billing_membership_change(),public.billing_user_activation(),
        public.billing_assert_capacity(uuid);
    `);
    await runner.query(`DROP FUNCTION ${functions.join(', ')}`);
    await runner.query('DROP TABLE public.billing_charges,public.billing_subscriptions,public.billing_profiles,public.billing_connector_settings');
  }
}

const functions = [
  'public.billing_admin_only(uuid,uuid)', 'public.billing_trial_deadline()', 'public.billing_read_connector()',
  'public.billing_set_connector(uuid,bytea,text,boolean)',
  'public.billing_begin_checkout(uuid,uuid,integer,integer,boolean,integer,integer)',
  'public.billing_reconcile_subscription(uuid,text,text,text,integer,timestamptz)',
  'public.billing_checkout_failed(uuid)', 'public.billing_apply_charge(text,text,text,integer,timestamptz,timestamptz,timestamptz)',
  'public.billing_platform_documents(uuid)', 'public.billing_attach_document(uuid,uuid,text,bytea)',
  'public.billing_document_notice(uuid,uuid)', 'public.billing_mark_notified(uuid,uuid)',
];
