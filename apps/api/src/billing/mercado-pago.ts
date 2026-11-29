import { BadGatewayException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

const api = 'https://api.mercadopago.com';
export const remoteId = z.string().regex(/^[a-z0-9_-]{1,100}$/i);
const numericId = z.union([z.number().int().positive().safe(), z.string().regex(/^\d{1,30}$/)]).transform(String);
const recurring = z.object({
  transaction_amount: z.number().int().positive(),
  currency_id: z.literal('CLP'),
});
const preapproval = z.object({
  id: remoteId,
  collector_id: numericId,
  external_reference: z.string().uuid(),
  last_modified: z.string().datetime({ offset: true }).optional(),
  status: z.enum(['pending','authorized','paused','cancelled','canceled']).transform(value => value === 'canceled' ? 'cancelled' : value),
  init_point: z.string().url().optional(),
  auto_recurring: recurring,
});
export type Preapproval = z.infer<typeof preapproval>;

const authorizedPayment = z.object({
  id: numericId,
  preapproval_id: remoteId,
  debit_date: z.string().datetime({ offset: true }).nullish(),
  payment: z.object({ id: numericId }).nullish(),
});
export type AuthorizedPayment = z.infer<typeof authorizedPayment>;
const payment = z.object({
  id: numericId,
  collector_id: numericId,
  currency_id: z.literal('CLP'),
  transaction_amount: z.number().int().positive(),
  live_mode: z.boolean().optional(),
  date_approved: z.string().datetime({ offset: true }).nullish(),
  date_last_updated: z.string().datetime({ offset: true }),
  status: z.string(),
  transaction_amount_refunded: z.number().min(0).optional(),
});

export class MercadoPagoError extends BadGatewayException {
  constructor(readonly providerStatus?: number) {
    super('Mercado Pago no pudo procesar la operación.');
  }
}

@Injectable()
export class MercadoPago {
  merchant(token: string) {
    return this.request(token, '/users/me', z.object({ id: numericId, site_id: z.literal('MLC') }));
  }

  create(token: string, ref: string, total: number, email: string, backUrl: string) {
    return this.request(token, '/preapproval', preapproval, 'POST', {
      reason: 'SentryCore · suscripción mensual',
      external_reference: ref,
      payer_email: email,
      back_url: backUrl,
      status: 'pending',
      auto_recurring: { frequency: 1, frequency_type: 'months', transaction_amount: total, currency_id: 'CLP' },
    }, ref);
  }

  subscription(token: string, id: string) {
    return this.request(token, '/preapproval/' + remoteId.parse(id), preapproval);
  }

  async findByReference(token: string, ref: string) {
    const query = new URLSearchParams({ external_reference: ref });
    const response = await this.request(token, '/preapproval/search?' + query, z.object({ results: z.array(preapproval) }));
    return response.results.find(row => row.external_reference === ref);
  }

  cancel(token: string, id: string) {
    return this.request(token, '/preapproval/' + remoteId.parse(id), preapproval, 'PUT', { status: 'canceled' });
  }

  authorizedPayment(token: string, id: string) {
    return this.request(token, '/authorized_payments/' + numericId.parse(id), authorizedPayment);
  }

  async findAuthorizedPayment(token: string, paymentId: string) {
    const query = new URLSearchParams({ payment_id: numericId.parse(paymentId) });
    const result = await this.request(token, '/authorized_payments/search?' + query, z.object({ results: z.array(authorizedPayment) }));
    return result.results.find(row => row.payment?.id === paymentId);
  }

  async latestAuthorization(token: string, subscriptionId: string) {
    const query = new URLSearchParams({ preapproval_id: remoteId.parse(subscriptionId), limit: '10' });
    const result = await this.request(token, '/authorized_payments/search?' + query, z.object({ results: z.array(authorizedPayment) }));
    return result.results.filter(row => row.preapproval_id === subscriptionId && row.payment?.id)
      .sort((a,b) => (b.debit_date ?? '').localeCompare(a.debit_date ?? ''))[0];
  }

  payment(token: string, id: string) {
    return this.request(token, '/v1/payments/' + numericId.parse(id), payment);
  }

  private async request<S extends z.ZodTypeAny>(token: string, path: string, schema: S, method = 'GET', data?: unknown, ref?: string): Promise<z.output<S>> {
    const headers: Record<string, string> = { Authorization: 'Bearer ' + token, Accept: 'application/json' };
    if (data) headers['Content-Type'] = 'application/json';
    if (ref) headers['X-Idempotency-Key'] = ref;
    const response = await fetch(api + path, {
      headers, method, body: data ? JSON.stringify(data) : undefined,
      redirect: 'error', signal: AbortSignal.timeout(6500),
    }).catch(() => { throw new MercadoPagoError(); });
    if (!response.ok) throw new MercadoPagoError(response.status);
    const result = schema.safeParse(await response.json().catch(() => null));
    if (!result.success) throw new MercadoPagoError();
    return result.data;
  }
}

export function checkoutUrl(value: string | undefined): string {
  if (!value) throw new ServiceUnavailableException('Mercado Pago aún no devolvió el enlace de pago.');
  const url = new URL(value);
  if (url.origin !== 'https://www.mercadopago.cl' && url.origin !== 'https://mercadopago.cl') {
    throw new ServiceUnavailableException('El enlace de pago no corresponde a Mercado Pago Chile.');
  }
  return url.href;
}

export function validWebhook(secret: string, id: string, requestId: string, signature: string, now = Date.now()) {
  if (!remoteId.safeParse(id).success || !/^[A-Za-z0-9._-]{1,128}$/.test(requestId) || signature.length > 512) return false;
  const parts = signature.split(',').map(part => part.trim().split('='));
  const timestamps = parts.filter(part => part[0] === 'ts');
  const signatures = parts.filter(part => part[0] === 'v1');
  const timestamp = timestamps[0]?.[1];
  const received = signatures[0]?.[1];
  if (timestamps.length !== 1 || signatures.length !== 1 || !timestamp || !received
    || !/^\d{10}(?:\d{3})?$/.test(timestamp) || !/^[0-9a-f]{64}$/i.test(received)) return false;
  const millis = Number(timestamp) * (timestamp.length === 10 ? 1000 : 1);
  if (Math.abs(now - millis) > 300_000) return false;
  const expected = createHmac('sha256', secret)
    .update(`id:${id.toLowerCase()};request-id:${requestId};ts:${timestamp};`).digest();
  return timingSafeEqual(expected, Buffer.from(received, 'hex'));
}
