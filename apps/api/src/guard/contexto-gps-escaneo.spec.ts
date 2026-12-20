import { DEFAULT_PATROL_RULES } from '@sentrycore/shared';
import { saltoGpsAislado, type ContextoGps } from './contexto-gps-escaneo';

const reglas = { ...DEFAULT_PATROL_RULES, gpsValidationRadiusM: 30, gpsTrackMaxAccuracyM: 20, impossibleSpeedKmh: 15 };
// Posiciones sintéticas en metros, sin coordenadas reales de los guardias.
const posicion = (m: number, error: number, ms = 0) => ({ lat: m * 180 / (Math.PI * 6371000), lng: 0, error, ms });
const caso = {
  checkpoint_id: 'p1', site_id: 'r1', punto: { lat: 0, lng: 0 },
  antes: posicion(6.64, 26.75, -3500), marca: posicion(61.91, 2.29),
  despues: posicion(12.22, 11.89, 10700),
};

it('reconoce un salto inicial entre dos muestras del punto sin reescribirlas', () => {
  const copia = structuredClone(caso);
  expect(saltoGpsAislado(caso, reglas)).toBe(true);
  expect(caso).toEqual(copia);
  expect(saltoGpsAislado(caso, { ...reglas, gpsTrackingEnabled:false })).toBe(false);
  expect(saltoGpsAislado(caso, { ...reglas, gpsValidationRadiusM:10 })).toBe(false);
  expect(saltoGpsAislado(caso, { ...reglas, impossibleSpeedKmh:100 })).toBe(false);
  expect(saltoGpsAislado(caso, { ...reglas, gpsTrackMaxAccuracyM:10 })).toBe(false);
});

it.each<[string, Partial<ContextoGps>]>([
  ['sin posición anterior', { antes: null }],
  ['sin posición posterior', { despues: null }],
  ['muestra simultánea', { antes: { ...caso.antes, ms: 0 } }],
  ['posición anterior posterior al NFC', { antes: { ...caso.antes, ms: 1 } }],
  ['posición posterior anterior al NFC', { despues: { ...caso.despues, ms: -1 } }],
  ['muestra anterior obsoleta', { antes: { ...caso.antes, ms:-15001 } }],
  ['muestra posterior tardía', { despues: { ...caso.despues, ms:15001 } }],
  ['deriva sostenida', { despues: posicion(58, 2, 5400) }],
  ['viene desde afuera', { antes: posicion(32, 3, -2500) }],
  ['precisión insuficiente', { antes: posicion(4, 31, -2500) }],
  ['ambos márgenes atraviesan el radio', { despues: posicion(25, 9, 5100) }],
  ['sin precisión', { marca: posicion(62, 0) }],
  ['punto sin coordenadas', { punto: { lat: null as unknown as number, lng: 0 } }],
  ['lectura no finita', { despues: posicion(NaN, 2, 700) }],
  ['viaje posible', { antes: posicion(8, 3, -14000), marca: posicion(37, 3), despues: posicion(8, 2, 12000) }],
  ['vecinas incompatibles', { antes: posicion(-16, 4, -4000), despues: posicion(16, 5, 6200) }],
  ['salto dentro del margen de error', { marca: posicion(34, 6) }],
])('mantiene la advertencia por %s', (_, cambio) => {
  expect(saltoGpsAislado({ ...caso, ...cambio }, reglas)).toBe(false);
});
