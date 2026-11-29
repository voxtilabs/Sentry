import { SetMetadata } from '@nestjs/common';

export const ALLOW_BILLING_ONLY = 'auth:allowBillingOnly';

/** Habilita únicamente acciones de facturación y el descubrimiento de sesión del ADMIN. */
export const AllowBillingOnly = () => SetMetadata(ALLOW_BILLING_ONLY, true);
