import { marcaParcial, modulosParciales, reglasParciales } from './partial-settings';

describe('Cambios parciales de configuración', () => {
  for (const schema of [reglasParciales, marcaParcial, modulosParciales]) {
    it('vacío no materializa configuraciones y las claves ajenas se rechazan', () => {
      expect(schema.parse({})).toStrictEqual({});
      expect(schema.safeParse({ claveAjena: true }).success).toBe(false);
    });
  }
  it('mantiene valores explícitos, límites y nulos sin completar el resto', () => {
    expect(reglasParciales.parse({ complianceThreshold: 0 })).toStrictEqual({ complianceThreshold: 0 });
    expect(reglasParciales.safeParse({ complianceThreshold: 101 }).success).toBe(false);
    expect(marcaParcial.parse({ logoUri: null })).toStrictEqual({ logoUri: null });
    expect(modulosParciales.parse({ crashReporting: false })).toStrictEqual({ crashReporting: false });
  });
});
