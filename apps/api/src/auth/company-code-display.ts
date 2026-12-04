import { ConflictException } from '@nestjs/common';
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import type { EntityManager } from 'typeorm';

import { filasAfectadas } from '../consent/sql-result';
import { pepperDeCodigo } from './login-code';

const key = () => createHmac('sha256', pepperDeCodigo()).update('sentrycore:company-code-display:v1').digest();

// Bind the display value to the effective lookup, so rotation cannot show an old code.
export function encryptCompanyCode(code: string, lookup: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(Buffer.from(lookup));
  return Buffer.concat([iv, cipher.update(code, 'ascii'), cipher.final(), cipher.getAuthTag()]);
}

export function decryptCompanyCode(encrypted: Buffer, lookup: string): string | null {
  try {
    const cipher = createDecipheriv('aes-256-gcm', key(), encrypted.subarray(0, 12));
    cipher.setAAD(Buffer.from(lookup));
    cipher.setAuthTag(encrypted.subarray(22));
    return Buffer.concat([cipher.update(encrypted.subarray(12, 22)), cipher.final()]).toString('ascii');
  } catch {
    return null;
  }
}

export async function rememberCompanyCode(manager: EntityManager, code: string, lookup: string) {
  const result = await manager.query(
    `UPDATE tenants SET login_access_code_encrypted=$2
     WHERE id=app_tenant_id() AND login_access_code_hash=$1 RETURNING id`,
    [lookup, encryptCompanyCode(code, lookup)],
  );
  if (!filasAfectadas(result)) throw new ConflictException('El código no coincide con el código vigente de la empresa.');
  return { configured: true, code };
}
