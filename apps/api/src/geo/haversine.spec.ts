import { haversineM } from './haversine';

describe('haversineM', () => {
  it('mide en metros y conserva el cero para puntos coincidentes', () => {
    expect(haversineM(0, 0, 0, 0)).toBe(0);
    expect(haversineM(0, 0, 0.001, 0)).toBeCloseTo(111.195, 3);
  });

  it('mide el arco corto al cruzar el antimeridiano en ambos sentidos', () => {
    expect(haversineM(0, 179.999, 0, -179.999)).toBeCloseTo(222.39, 2);
    expect(haversineM(0, -179.999, 0, 179.999)).toBeCloseTo(222.39, 2);
  });

  it('mantiene una distancia finita incluso cuando el redondeo excede el dominio del arcoseno', () => {
    // En V8 el cálculo intermedio para estas coordenadas casi antípodas da 1.0000000000000004.
    const distancia = haversineM(51.995172, 0, -51.995171999, 180);
    expect(distancia).toBeCloseTo(Math.PI * 6_371_000, 0);
  });
});
