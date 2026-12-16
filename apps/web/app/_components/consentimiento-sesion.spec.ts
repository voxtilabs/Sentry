import { claveDeAviso } from './consentimiento-sesion';

const cookie = (changes = {}) => 'header.' + Buffer.from(JSON.stringify({
  tenant_id: 'tenant-a', sub: 'guard-a', role: 'GUARDIA', sid: 'family-a', ...changes,
})).toString('base64url') + '.signature';

describe('Responder más tarde durante el turno', () => {
  const key = claveDeAviso(cookie(), '1');
  it('sobrevive a renovar el token en la misma sesión sin guardar el JWT', () => {
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(claveDeAviso(cookie({ exp: 123 }), '1')).toBe(key);
  });
  it('separa usuario, cuenta, sesión y versión del aviso', () => {
    for (const change of [{ sub: 'otro' }, { tenant_id: 'otra' }, { sid: 'otra' }]) {
      expect(claveDeAviso(cookie(change), '1')).not.toEqual(key);
    }
    expect(claveDeAviso(cookie(), '2')).not.toEqual(key);
  });
  it('ante datos insuficientes o un rol distinto mantiene la puerta normal', () => {
    for (const input of [undefined, 'malformado', cookie({ sid: '' }), cookie({ role: 'ADMIN' })]) {
      expect(claveDeAviso(input, '1')).toBeNull();
    }
    expect(claveDeAviso(cookie(), undefined)).toBeNull();
  });
});
