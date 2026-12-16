import { featureFlagsSchema, patrolRulesSchema, tenantBrandingSchema } from '@sentrycore/shared';
import { z } from 'zod';

// En Zod 4, .partial() también materializa los valores predeterminados de
// campos omitidos. Una edición parcial debe respetar los valores heredados.
// Quitamos únicamente el default exterior, conservando límites y nullables.
function parciales<S extends Record<string, z.ZodDefault<z.ZodType>>>(shape: S) {
  const campos = Object.fromEntries(
    Object.entries(shape).map(([key, field]) => [key, field.removeDefault().optional()]),
  ) as { [K in keyof S]: z.ZodOptional<ReturnType<S[K]['removeDefault']>> };
  return z.strictObject(campos);
}

export const reglasParciales = parciales(patrolRulesSchema.shape);
export const modulosParciales = parciales(featureFlagsSchema.shape);
export const marcaParcial = parciales(tenantBrandingSchema.shape);
