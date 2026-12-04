import { normalizarRun } from './visits';

export const MENSAJE_RUT_GUARDIA = 'Ingresa el RUT completo con su dígito verificador, por ejemplo 12.345.678-5.';

export function normalizarRutGuardia(value: string): string | null {
  const digits = value.normalize('NFKC').replace(/[.\s\u2010-\u2015\u2212-]/g, '');
  return normalizarRun(digits.slice(0, -1) + '-' + digits.slice(-1));
}
