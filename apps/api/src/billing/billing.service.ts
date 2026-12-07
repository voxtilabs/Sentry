import {
  BadRequestException, ConflictException, Inject, Injectable, NotFoundException, ServiceUnavailableException, UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import type Redis from 'ioredis';
import { DataSource, QueryFailedError, type EntityManager } from 'typeorm';
import type { AuthenticatedUser } from '../auth/auth.guard';
import { AUTH_REDIS } from '../auth/redis.provider';
import { MailQueueService } from '../mail/mail-queue.service';
import { BillingConnectorService } from './billing-connector.service';
import { billingPrice, parseBilling, profileSchema, selectionSchema, type BillingProfile } from './billing-model';
import { checkoutUrl, MercadoPago, MercadoPagoError, validWebhook, type AuthorizedPayment, type Preapproval } from './mercado-pago';

interface Subscription {
  id: string;
  checkout_url: string | null;
  merchant_subscription: string | null;
  state: string;
  recintos: number;
  extra_supervisors: number;
  white_label: boolean;
  net_clp: number;
  vat_clp: number;
  profile: BillingProfile;
}
type User = Pick<AuthenticatedUser,'sub'|'tenant_id'>;

@Injectable()
export class BillingService {
  constructor(
    private readonly db: DataSource,
    private readonly config: ConfigService,
    private readonly connector: BillingConnectorService,
    private readonly mercado: MercadoPago,
    private readonly mail: MailQueueService,
    @Inject(AUTH_REDIS) private readonly redis: Redis,
  ) {}

  async overview(user: User) {
    return this.tenant(user, async manager => {
      const profile = await manager.query<Array<{profile: BillingProfile}>>('SELECT profile FROM billing_profiles');
      const subscription = await this.latest(manager);
      const invoiceRows = await manager.query(`
        SELECT c.id,c.paid_at,c.access_until,c.payment_status,c.tax_folio,c.uploaded_at,
          s.net_clp,s.vat_clp FROM billing_charges c
        JOIN billing_subscriptions s ON s.id=c.subscription_id
        ORDER BY c.paid_at DESC LIMIT 100
      `);
      const [usage] = await manager.query(`
        SELECT GREATEST((SELECT count(*)::int FROM sites WHERE is_active), contractor_site_usage()) AS sites,
          (SELECT count(*)::int FROM memberships m JOIN users u ON m.user_id=u.id
            WHERE m.role_key='SUPERVISOR' AND u.is_active) AS supervisors
      `);
      const [trial] = await manager.query('SELECT billing_trial_deadline() AS expires_at');
      const billing = await this.connector.publicStatus();
      return {
        profile: profile[0]?.profile ?? null, usage, trialEndsAt: trial?.expires_at ?? null,
        checkoutEnabled: billing.enabled,
        subscription: subscription ? {
          state: subscription.state, sites: subscription.recintos, extraSupervisors: subscription.extra_supervisors,
          whiteLabel: subscription.white_label, net: subscription.net_clp, vat: subscription.vat_clp,
          checkoutReady: subscription.state === 'pending' && Boolean(subscription.checkout_url),
        } : null,
        invoices: invoiceRows,
      };
    });
  }

  saveProfile(user: User, body: unknown) {
    const profile = parseBilling(profileSchema, body);
    return this.tenant(user, async manager => {
      await manager.query(`INSERT INTO billing_profiles(tenant_id,profile) VALUES($1,$2::jsonb)
        ON CONFLICT(tenant_id) DO UPDATE SET profile=EXCLUDED.profile,updated_at=now()`,
      [user.tenant_id, JSON.stringify(profile)]);
      return profile;
    });
  }

  async checkout(user: User, body: unknown) {
    const choice = parseBilling(selectionSchema, body);
    const settings = await this.connector.settings(true);
    return this.lock(user, async () => {
      const current = await this.tenant(user, manager => this.latest(manager));
      if (current?.state === 'pending' && current.checkout_url) return { url: checkoutUrl(current.checkout_url) };
      if (current && ['authorized','paused','pending'].includes(current.state)) {
        throw new ConflictException('Ya existe una suscripción para esta empresa.');
      }

      let subscription = current?.state === 'creating' ? current : undefined;
      const resuming = Boolean(subscription);
      if (!subscription) {
        const price = billingPrice(choice);
        subscription = await this.tenant(user, async manager => {
          let row: { id: string | null } | undefined;
          try {
            [row] = await manager.query(`SELECT billing_begin_checkout($1,$2,$3,$4,$5,$6,$7) AS id`,
              [user.tenant_id,user.sub,choice.sites,choice.extraSupervisors,choice.whiteLabel,price.net,price.vat]);
          } catch (error) {
            if (error instanceof QueryFailedError && error.driverError?.code === '23514') {
              throw new ConflictException('Incluye todos los recintos y supervisores activos de tu empresa.');
            }
            if (error instanceof QueryFailedError && error.driverError?.code === '23505') {
              throw new ConflictException('Ya hay una suscripción o un período pagado para esta empresa.');
            }
            throw error;
          }
          if (!row?.id) throw new BadRequestException('Guarda los datos tributarios antes de suscribirte.');
          return (await manager.query<Subscription[]>('SELECT * FROM billing_subscriptions WHERE id=$1', [row.id]))[0];
        });
      }
      if (!subscription) throw new ServiceUnavailableException('No pudimos preparar la suscripción.');
      const total = subscription.net_clp + subscription.vat_clp;
      const found = resuming ? await this.mercado.findByReference(settings.accessToken, subscription.id) : undefined;
      let remote: Preapproval;
      try {
        remote = found ?? await this.mercado.create(settings.accessToken, subscription.id, total,
          subscription.profile.email, this.webUrl() + '/app/admin?vista=facturacion');
      } catch (error) {
        if (error instanceof MercadoPagoError && error.providerStatus && [400,401,403,422].includes(error.providerStatus)) {
          await this.db.query('SELECT billing_checkout_failed($1)', [subscription.id]);
        }
        throw error;
      }
      if (remote.external_reference !== subscription.id || remote.auto_recurring.transaction_amount !== total) {
        throw new ServiceUnavailableException('Mercado Pago devolvió una suscripción distinta.');
      }
      await this.syncSubscription(remote, settings.collector);
      const reconciled = await this.tenant(user, manager => this.latest(manager));
      if (reconciled?.state !== 'pending' || reconciled.merchant_subscription !== remote.id) {
        throw new ConflictException('La suscripción se actualizó. Recarga su estado.');
      }
      return { url: checkoutUrl(reconciled.checkout_url ?? undefined) };
    });
  }

  async cancel(user: User) {
    return this.lock(user, async () => {
      const settings = await this.connector.settings();
      const current = await this.tenant(user, manager => this.latest(manager));
      if (current?.state === 'creating') {
        const remote = await this.mercado.findByReference(settings.accessToken, current.id);
        if (remote) await this.syncSubscription(remote, settings.collector);
        else throw new ConflictException('Mercado Pago todavía no confirma esta solicitud.');
      }
      const latest = await this.tenant(user, manager => this.latest(manager));
      if (!latest?.merchant_subscription || latest.state === 'cancelled' || latest.state === 'failed') return;
      const remote = await this.mercado.cancel(settings.accessToken, latest.merchant_subscription);
      if (remote.id !== latest.merchant_subscription || remote.external_reference !== latest.id || remote.status !== 'cancelled') {
        throw new ServiceUnavailableException('Mercado Pago aún no confirma la cancelación.');
      }
      await this.syncSubscription(remote, settings.collector);
    });
  }

  async refreshSubscription(user: User) {
    const current = await this.tenant(user, manager => this.latest(manager));
    if (!current?.merchant_subscription) return;
    const settings = await this.connector.settings();
    const remote = await this.mercado.subscription(settings.accessToken, current.merchant_subscription);
    if (remote.external_reference !== current.id || remote.id !== current.merchant_subscription) {
      throw new ServiceUnavailableException('Mercado Pago devolvió una suscripción distinta.');
    }
    await this.syncSubscription(remote, settings.collector);
    const invoice = await this.mercado.latestAuthorization(settings.accessToken, remote.id);
    if (invoice) await this.recordCharge(invoice, settings);
  }

  async webhook(id: string, requestId: string, signature: string, topic: unknown) {
    const settings = await this.connector.settings();
    if (!validWebhook(settings.signingSecret, id, requestId, signature)) throw new UnauthorizedException('Firma inválida.');
    if (topic === 'subscription_preapproval') {
      const remote = await this.mercado.subscription(settings.accessToken, id);
      await this.syncSubscription(remote, settings.collector);
      return;
    }
    if (topic !== 'payment' && topic !== 'subscription_authorized_payment') return;
    if (!/^\d{1,30}$/.test(id)) throw new BadRequestException('Identificador inválido.');
    const invoice = topic === 'payment'
      ? await this.mercado.findAuthorizedPayment(settings.accessToken, id)
      : await this.mercado.authorizedPayment(settings.accessToken, id);
    if (!invoice?.payment?.id) return;
    await this.syncSubscription(await this.mercado.subscription(settings.accessToken, invoice.preapproval_id), settings.collector);
    await this.recordCharge(invoice, settings);
  }

  private async recordCharge(invoice: AuthorizedPayment, settings: { accessToken: string; collector: string }) {
    if (!invoice.payment?.id) return;
    const pay = await this.mercado.payment(settings.accessToken, invoice.payment.id);
    if (pay.live_mode !== true || pay.collector_id !== settings.collector || !pay.date_approved
      || !['approved','refunded','charged_back'].includes(pay.status)) return;
    const status = pay.transaction_amount_refunded && pay.transaction_amount_refunded >= pay.transaction_amount
      ? 'refunded' : pay.status;
    await this.db.query('SELECT billing_apply_charge($1,$2,$3,$4,$5,$6,$7)', [
      invoice.preapproval_id,pay.id,status,pay.transaction_amount,
      pay.date_approved,invoice.debit_date ?? pay.date_approved,pay.date_last_updated,
    ]);
  }

  async document(user: User, id: string) {
    return this.tenant(user, async manager => {
      const [entry] = await manager.query<Array<{ tax_pdf: Buffer; tax_folio: string }>>(
        'SELECT tax_pdf,tax_folio FROM billing_charges WHERE id=$1 AND tax_pdf IS NOT NULL', [id]);
      if (!entry) throw new NotFoundException('Factura no disponible.');
      return entry;
    });
  }

  documents(actor: string) {
    return this.platform(actor, manager => manager.query('SELECT * FROM billing_platform_documents($1)', [actor]));
  }

  async attach(actor: string, id: string, folio: unknown, document?: { buffer: Buffer; mimetype: string }) {
    if (typeof folio !== 'string' || !/^[1-9]\d{0,12}$/.test(folio)
      || document?.mimetype !== 'application/pdf' || document.buffer.subarray(0,5).toString() !== '%PDF-') {
      throw new BadRequestException('Ingresa el folio del SII y adjunta el PDF.');
    }
    try {
      await this.platform(actor, async manager => {
        const [result] = await manager.query<Array<{ stored: boolean }>>(
          'SELECT billing_attach_document($1,$2,$3,$4) AS stored', [actor,id,folio,document.buffer]);
        if (!result?.stored) throw new ConflictException('La factura no está pendiente de emisión.');
      });
    } catch (error) {
      if (error instanceof QueryFailedError && error.driverError?.code === '23505') throw new ConflictException('Ese folio ya está registrado.');
      throw error;
    }
    return this.notify(actor, id);
  }

  async notify(actor: string, id: string) {
    const [entry] = await this.platform(actor, manager => manager.query<Array<{ email: string; tenant_id: string; folio: string }>>(
      'SELECT * FROM billing_document_notice($1,$2)', [actor,id]));
    if (!entry) return { queued: false };
    const result = await this.mail.enqueue({
      to: entry.email,
      tenantId: entry.tenant_id,
      template: {
        subject: 'Factura SentryCore · folio ' + entry.folio,
        text: 'Tu factura electrónica ya está disponible. Inicia sesión como administrador para descargarla:\n'
          + this.webUrl() + '/app/admin?vista=facturacion',
      },
      variables: {},
    }, { idempotencyKey: 'billing-document:' + id }).catch(() => null);
    if (result?.estado !== 'encolado') return { queued: false };
    await this.platform(actor, manager => manager.query('SELECT billing_mark_notified($1,$2)', [actor,id]));
    return { queued: true };
  }

  private async syncSubscription(remote: Preapproval, collector: string) {
    if (remote.collector_id !== collector) throw new UnauthorizedException('Cuenta de cobro inválida.');
    const url = remote.status === 'pending' && remote.init_point ? checkoutUrl(remote.init_point) : null;
    await this.db.query('SELECT billing_reconcile_subscription($1,$2,$3,$4,$5,$6)', [
      remote.external_reference,remote.id,remote.status,url,remote.auto_recurring.transaction_amount,remote.last_modified ?? null,
    ]);
  }

  private async latest(manager: EntityManager) {
    return (await manager.query<Subscription[]>(`SELECT * FROM billing_subscriptions
      ORDER BY (state IN ('creating','pending','authorized','paused')) DESC,updated_at DESC LIMIT 1`))[0];
  }

  private webUrl() {
    return new URL(this.config.getOrThrow<string>('WEB_PUBLIC_URL')).origin;
  }

  private tenant<T>(user: User, run: (manager: EntityManager) => Promise<T>) {
    return this.db.transaction(async manager => {
      await manager.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.user_id',$2,true)", [user.tenant_id,user.sub]);
      const [scope] = await manager.query<Array<{ workspace_client: boolean }>>(
        'SELECT workspace_client FROM tenants WHERE id=app_tenant_id()',
      );
      if (scope?.workspace_client) throw new ConflictException('Gestiona la suscripción desde tu cuenta contratante.');
      return run(manager);
    });
  }

  private platform<T>(actor: string, run: (manager: EntityManager) => Promise<T>) {
    return this.db.transaction(async manager => {
      await manager.query("SELECT set_config('app.user_id',$1,true)", [actor]);
      return run(manager);
    });
  }

  private async lock<T>(user: User, run: () => Promise<T>) {
    if (this.redis.status === 'wait') await this.redis.connect();
    const key = 'billing:checkout:' + user.tenant_id;
    const owner = randomUUID();
    if (!await this.redis.set(key, owner, 'PX', 30000, 'NX')) throw new ConflictException('Espera a que termine la operación anterior.');
    try { return await run(); }
    finally {
      await this.redis.eval("if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end", 1, key, owner)
        .catch(() => undefined);
    }
  }
}
