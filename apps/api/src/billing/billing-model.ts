import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';

export const UNIT_PRICE_CLP = 15_000;
export const VAT_PERCENT = 19;
export const BILLING_WEBHOOK_PATH = '/api/billing/webhooks/mercado-pago';
const text = (max: number) => z.string().trim().min(2).max(max).regex(/^[^<>\p{Cc}\p{Cf}\u2028\u2029]+$/u);

function validRut(value: string) {
  if (!/^\d{6,8}-[0-9K]$/.test(value)) return false;
  const [body, check] = value.split('-') as [string, string];
  let sum = 0;
  for (const [index, digit] of [...body].reverse().entries()) sum += Number(digit) * (2 + index % 6);
  const result = 11 - sum % 11;
  return check === (result === 11 ? '0' : result === 10 ? 'K' : String(result));
}

export const profileSchema = z.object({
  rut: z.string().max(16).transform(value => value.trim().replace(/\./g, '').toUpperCase()).refine(validRut),
  legalName: text(100),
  activity: text(80),
  address: text(120),
  commune: text(50),
  city: text(50),
  email: z.string().trim().email().max(254).transform(value => value.toLowerCase()),
}).strict();
export type BillingProfile = z.infer<typeof profileSchema>;

export const selectionSchema = z.object({
  sites: z.number().int().min(1).max(1000),
  extraSupervisors: z.number().int().min(0).max(1000),
  whiteLabel: z.boolean(),
}).strict();
export type BillingSelection = z.infer<typeof selectionSchema>;

export const connectorSchema = z.object({
  accessToken: z.string().trim().regex(/^APP_USR-[a-zA-Z0-9-]{20,244}$/).optional(),
  signingSecret: z.string().trim().regex(/^[a-zA-Z0-9_-]{20,256}$/).optional(),
  enabled: z.boolean(),
}).strict();

export function parseBilling<S extends z.ZodTypeAny>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value);
  if (!result.success) throw new BadRequestException('Revisa los datos ingresados.');
  return result.data;
}

export function billingPrice(input: BillingSelection) {
  const net = UNIT_PRICE_CLP * (input.sites + input.extraSupervisors + Number(input.whiteLabel));
  const vat = Math.round(net * VAT_PERCENT / 100);
  return { net, vat, total: net + vat };
}
