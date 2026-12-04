import { createHmac, randomInt } from 'node:crypto';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';

import { pepperDeCodigo } from './login-code';
import { decryptCompanyCode, encryptCompanyCode, rememberCompanyCode } from './company-code-display';

export const COMPANY_CODE_LENGTH = 10;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

export function generateCompanyCode(): string {
  let code: string;
  do {
    code = Array.from({ length: COMPANY_CODE_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  } while (!/[A-Z]/.test(code) || !/[0-9]/.test(code));
  return code;
}

/** Separado del código personal; la base nunca conserva la credencial legible. */
export function companyCodeLookup(code: string, pepper = pepperDeCodigo()): string {
  return createHmac('sha256', pepper).update(`company-access-code:v1:${code}`).digest('hex');
}

export function siteCodeLookup(code: string, pepper = pepperDeCodigo()): string {
  return createHmac('sha256', pepper).update(`site-access-code:v1:${code}`).digest('hex');
}

export async function siteCodeStatus(manager: EntityManager, siteId: string) {
  const [row] = await manager.query<Array<{ lookup: string | null; encrypted: Buffer | null }>>(
    `SELECT guard_access_code_hash AS lookup,guard_access_code_encrypted AS encrypted FROM sites
     WHERE tenant_id=app_tenant_id() AND id=$1 AND is_active`, [siteId]);
  if (!row) throw new NotFoundException('Recinto no disponible');
  const code = row.lookup && row.encrypted ? decryptCompanyCode(row.encrypted,row.lookup) : null;
  return { configured: Boolean(row.lookup), code };
}

export async function renewSiteCode(manager: EntityManager, siteId: string) {
  const code = generateCompanyCode();
  const lookup = siteCodeLookup(code);
  const rows = await manager.query<Array<{ id: string }>>(`WITH updated AS (
    UPDATE sites SET guard_access_code_hash=$2,guard_access_code_encrypted=$3
    WHERE tenant_id=app_tenant_id() AND id=$1 AND is_active RETURNING id)
    SELECT id FROM updated`, [siteId,lookup,encryptCompanyCode(code,lookup)]);
  if (!rows[0]) throw new NotFoundException('Recinto no disponible');
  return { configured: true, code };
}

export async function companyCodeStatus(manager: EntityManager) {
  const [row] = await manager.query<Array<{ lookup: string | null; encrypted: Buffer | null; updatedAt: Date | null }>>(
    `SELECT login_access_code_hash AS lookup, login_access_code_encrypted AS encrypted, login_access_code_updated_at AS "updatedAt"
     FROM tenants WHERE id=app_tenant_id()`,
  );
  const code = row?.lookup && row.encrypted ? decryptCompanyCode(row.encrypted, row.lookup) : null;
  return { configured: Boolean(row?.lookup), updatedAt: row?.updatedAt ?? null, ...(code ? { code } : {}) };
}

export async function renewCompanyCode(manager: EntityManager) {
  const code = generateCompanyCode();
  const lookup = companyCodeLookup(code);
  const rows = await manager.query<Array<{ updatedAt: Date }>>(
    `UPDATE tenants SET login_access_code_hash=$1, login_access_code_encrypted=$2, login_access_code_updated_at=now()
     WHERE id=app_tenant_id() RETURNING login_access_code_updated_at AS "updatedAt"`,
    [lookup, encryptCompanyCode(code, lookup)]);
  if (!rows[0]) throw new ForbiddenException('No existe contexto de empresa');
  return { code, configured: true };
}


export async function setPlatformCompanyCode(manager: EntityManager, actorId: string, tenantId: string, code: string) {
  const lookup = companyCodeLookup(code);
  await manager.query('SELECT platform_set_company_code($1,$2,$3)', [actorId, tenantId, lookup]);
  await manager.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
  await rememberCompanyCode(manager, code, lookup);
}
