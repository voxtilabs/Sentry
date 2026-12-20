import type { PatrolRules } from '@sentrycore/shared';
import { haversineM } from '../geo/haversine';

// Un ciclo del muestreador Android por lado. Tomar las muestras contiguas
// ANTES de mirar su precisión o distancia, sin buscar otras más favorables.
const CICLO_MS = 15_000;
const vecina = (anterior: boolean) => `(
  SELECT jsonb_build_object(
    'lat', t.latitude, 'lng', t.longitude, 'error', t.accuracy_m,
    'ms', EXTRACT(EPOCH FROM (t.recorded_at_device - s.scanned_at_device)) * 1000
  )
  FROM patrol_tracks t
  WHERE t.tenant_id = s.tenant_id AND t.patrol_id = s.patrol_id AND t.guard_id = s.guard_id
    AND t.recorded_at_device ${anterior ? '<=' : '>='} s.scanned_at_device
    AND t.recorded_at_device >= p.started_at
    AND (p.closed_at IS NULL OR t.recorded_at_device <= p.closed_at)
  ORDER BY t.recorded_at_device ${anterior ? 'DESC' : 'ASC'}
  LIMIT 1
)`;

// Consulta aislada de la escritura, las alertas de supervisión y el PDF.
// patrol_tracks identifica al guardia, no al dispositivo. En caso de relevo
// o de otra marca en el intervalo nunca se mezclan sus observaciones.
export const SQL_CONTEXTO_GPS = `
  SELECT s.checkpoint_id, p.site_id,
    jsonb_build_object('lat', c.latitude, 'lng', c.longitude) AS punto,
    jsonb_build_object('lat', s.latitude, 'lng', s.longitude, 'error', s.accuracy_m) AS marca,
    ${vecina(true)} AS antes, ${vecina(false)} AS despues
  FROM scans s
  JOIN patrols p ON p.tenant_id=s.tenant_id AND p.id=s.patrol_id AND p.guard_id=s.guard_id
  JOIN checkpoints c ON c.tenant_id=p.tenant_id AND c.id=s.checkpoint_id AND c.site_id=p.site_id
  WHERE s.tenant_id=app_tenant_id() AND s.patrol_id=$1 AND s.id=$2 AND s.guard_id=$3
    AND ($4::uuid IS NULL OR p.site_id=$4)
    AND s.method='nfc' AND s.device_id IS NOT NULL AND length(s.device_signature)>0
    AND s.scanned_at_device IS NOT NULL AND s.anomalies='["fuera_de_radio_gps"]'::jsonb
    AND NOT EXISTS (
      SELECT 1 FROM scans otra
      WHERE otra.tenant_id=s.tenant_id AND otra.patrol_id=s.patrol_id AND otra.id<>s.id
        AND (otra.guard_id IS DISTINCT FROM s.guard_id OR otra.device_id IS DISTINCT FROM s.device_id
             OR otra.scanned_at_device IS NULL OR otra.scanned_at_device BETWEEN
                s.scanned_at_device - interval '${CICLO_MS} milliseconds'
                AND s.scanned_at_device + interval '${CICLO_MS} milliseconds')
    )`;

type Lugar = { lat: number; lng: number };
type Medicion = Lugar & { error: number };
type Vecina = Medicion & { ms: number };
export interface ContextoGps {
  checkpoint_id: string;
  site_id: string;
  punto: Lugar;
  marca: Medicion;
  antes: Vecina | null;
  despues: Vecina | null;
}
type Limites = Pick<PatrolRules, 'gpsTrackingEnabled' | 'gpsValidationRadiusM' |
  'gpsTrackMaxAccuracyM' | 'impossibleSpeedKmh'>;
const distancia = (a: Lugar, b: Lugar) => haversineM(a.lat, a.lng, b.lat, b.lng);
const ubicable = (a: Lugar) => Number.isFinite(a.lat) && Math.abs(a.lat) <= 90 &&
  Number.isFinite(a.lng) && Math.abs(a.lng) <= 180;

/** Solo afecta la presentación al guardia. Ninguna medición se sustituye. */
export function saltoGpsAislado({ punto, marca, antes, despues }: ContextoGps, reglas: Limites): boolean {
  const { gpsValidationRadiusM: radio, gpsTrackMaxAccuracyM: precision, impossibleSpeedKmh: velocidad } = reglas;
  if (!reglas.gpsTrackingEnabled || !antes || !despues || !ubicable(punto) ||
      ![radio, precision, velocidad].every(n => Number.isFinite(n) && n > 0) ||
      ![antes, marca, despues].every(p => ubicable(p) && Number.isFinite(p.error) && p.error > 0) ||
      !(antes.ms < 0 && antes.ms >= -CICLO_MS && despues.ms > 0 && despues.ms <= CICLO_MS)) return false;

  const a = distancia(antes, punto), b = distancia(marca, punto), c = distancia(despues, punto);
  // Las dos deben estar adentro. Una lectura de arranque menos precisa solo
  // sirve de apoyo si la otra cabe dentro del radio incluso con su margen.
  if (a > radio || c > radio || b - marca.error <= radio ||
      Math.max(antes.error, despues.error) > radio ||
      !((antes.error <= precision && a + antes.error <= radio) ||
        (despues.error <= precision && c + despues.error <= radio))) return false;

  const ida = distancia(antes, marca), vuelta = distancia(marca, despues);
  const entreVecinas = distancia(antes, despues);
  const minimoIda = ida - antes.error - marca.error;
  const minimoVuelta = vuelta - despues.error - marca.error;
  // Requerir un salto y retorno nítidos. Aun descontando la incertidumbre,
  // al menos uno de los dos trayectos sería demasiado rápido para el recinto.
  return minimoIda > 0 && minimoVuelta > 0 && entreVecinas <= radio &&
    entreVecinas * 3 < ida + vuelta &&
    entreVecinas * 3600 <= velocidad * (despues.ms - antes.ms) &&
    (minimoIda * 3600 > velocidad * Math.max(1000, -antes.ms) ||
     minimoVuelta * 3600 > velocidad * Math.max(1000, despues.ms));
}
