import { createHmac } from 'node:crypto';
import { billingPrice, profileSchema } from './billing-model';
import { checkoutUrl, MercadoPago, validWebhook } from './mercado-pago';

describe('Mercado Pago CLP y validación de notificaciones', () => {
  afterEach(() => jest.restoreAllMocks());

  it('calcula neto, IVA y total sobre cantidades seleccionadas', () => {
    expect(billingPrice({ sites: 2, extraSupervisors: 1, whiteLabel: true }))
      .toEqual({ net: 60000, vat: 11400, total: 71400 });
  });

  it('normaliza y valida el RUT de la ficha tributaria', () => {
    const sample = {
      rut: '12.345.678-5', legalName: 'Prueba SpA', activity: 'Software',
      address: 'Dirección de prueba', city: 'Santiago', commune: 'Santiago', email: 'CUENTAS@example.com',
    };
    expect(profileSchema.parse(sample)).toMatchObject({rut:'12345678-5',email:'cuentas@example.com'});
    expect(profileSchema.safeParse({...sample,rut:'12.345.678-0'}).success).toBe(false);
  });

  it('requiere la firma del recurso real y rechaza su alteración o vencimiento', () => {
    const timestamp = 1795420000000;
    const hash = createHmac('sha256','example-secret')
      .update(`id:mp123;request-id:solicitud;ts:${timestamp};`).digest('hex');
    const signature = `ts=${timestamp},v1=${hash}`;
    expect(validWebhook('example-secret','MP123','solicitud',signature,timestamp)).toBe(true);
    expect(validWebhook('example-secret','124','solicitud',signature,timestamp)).toBe(false);
    expect(validWebhook('example-secret','MP123','solicitud',signature,timestamp+300001)).toBe(false);
  });

  it('abre el checkout hospedado y prepara el cargo mensual en CLP', async () => {
    const ref = 'bd29c9b6-dc5c-447e-b331-e43fccdcc45b';
    const result = {id:'mp123',collector_id:1234,external_reference:ref, status:'pending',
      init_point:'https://www.mercadopago.cl/subscriptions/checkout?preapproval_id=mp123',
      auto_recurring:{ transaction_amount:17850,currency_id:'CLP' }};
    const fetchSpy = jest.spyOn(globalThis,'fetch').mockResolvedValue(Response.json(result));
    const pending = await new MercadoPago().create('test-fixture',ref,17850,'admin@example.com','https://sentrycore.example.com/app/admin?vista=facturacion');
    expect(checkoutUrl(pending.init_point)).toContain('www.mercadopago.cl');
    expect(() => checkoutUrl('https://otro.example.com/subscriptions/checkout')).toThrow();
    expect(fetchSpy).toHaveBeenCalledWith('https://api.mercadopago.com/preapproval', expect.objectContaining({
      method:'POST',redirect:'error',headers:expect.objectContaining({'X-Idempotency-Key':ref}),
    }));
    expect(JSON.parse(fetchSpy.mock.calls[0]?.[1]?.body as string).auto_recurring)
      .toEqual({ frequency:1, frequency_type:'months',transaction_amount:17850,currency_id:'CLP' });
  });
});
