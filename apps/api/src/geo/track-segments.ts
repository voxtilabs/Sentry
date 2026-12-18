import { haversineM } from './haversine';

export interface TrackSample {
  recordedAt: Date;
  latitude: number;
  longitude: number;
  accuracyM: number | null;
}

interface TrackLimits {
  maxAccuracyM: number; maxGapSeconds: number; maxSpeedKmh: number;
  nearSignedScanTimes?: ReadonlySet<number>;
}

function usable(point: TrackSample, rules: TrackLimits): boolean {
  return Number.isFinite(point.recordedAt.getTime()) && Number.isFinite(point.latitude) &&
    Number.isFinite(point.longitude) && Math.abs(point.latitude) <= 90 && Math.abs(point.longitude) <= 180 &&
    (point.accuracyM === null || (Number.isFinite(point.accuracyM) && point.accuracyM >= 0 &&
      point.accuracyM <= rules.maxAccuracyM));
}

function distance(a: TrackSample, b: TrackSample): number {
  return haversineM(a.latitude, a.longitude, b.latitude, b.longitude);
}

/**
 * A → B → C. El GPS puede saltar y volver entre dos mediciones válidas
 * aun declarando precisión submétrica. Comparar solo A → B descartaría C
 * si la vuelta excede la velocidad permitida. Ante esa ambigüedad se corta
 * la línea en B y se conserva la serie original para revisión.
 */
function isolatedReversal(a: TrackSample, b: TrackSample, c: TrackSample, limits: TrackLimits): boolean {
  if (!usable(c, limits) || limits.nearSignedScanTimes?.has(b.recordedAt.getTime())) return false;
  const abSeconds = (b.recordedAt.getTime() - a.recordedAt.getTime()) / 1000;
  const bcSeconds = (c.recordedAt.getTime() - b.recordedAt.getTime()) / 1000;
  // Como máximo dos ciclos del receptor móvil (15 s) por lado. Un regreso
  // separado por una pausa o por una visita con marca puede ser real.
  if (bcSeconds <= 0 || bcSeconds >= limits.maxGapSeconds || Math.max(abSeconds, bcSeconds) > 30) return false;
  if (!a.accuracyM || !b.accuracyM || !c.accuracyM) return false;
  const ab = distance(a, b), bc = distance(b, c);
  if (ab <= a.accuracyM + b.accuracyM || bc <= b.accuracyM + c.accuracyM) return false;
  // Retorno casi al origen, en un solo intervalo y a un ritmo elevado
  // relativo al configurado. Un giro o una caminata de ida y vuelta no basta.
  return (ab + bc) * 3.6 / (abSeconds + bcSeconds) > limits.maxSpeedKmh / 2 &&
    distance(a, c) * 3 < ab + bc;
}

/** Only consecutive, usable measurements form a measured segment. Raw evidence stays intact. */
export function splitTrack<T extends TrackSample>(points: readonly T[], rules: TrackLimits): T[][] {
  const segments: T[][] = [];
  let previous: T | null = null;
  let interrupted = true;
  const ordered = [...points].sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime());
  for (const [index, point] of ordered.entries()) {
    const time = point.recordedAt.getTime();
    if (!usable(point, rules)) {
      interrupted = true;
      continue;
    }
    const seconds = previous ? (time - previous.recordedAt.getTime()) / 1000 : 0;
    if (previous && seconds <= 0) continue;
    const gap = previous !== null && seconds >= rules.maxGapSeconds;
    const next = ordered[index + 1];
    if (previous && !gap && (distance(previous, point) / seconds * 3.6 > rules.maxSpeedKmh ||
        (!interrupted && next && isolatedReversal(previous, point, next, rules)))) {
      interrupted = true;
      continue;
    }
    if (interrupted || gap || !previous) segments.push([]);
    segments[segments.length - 1]!.push(point);
    previous = point;
    interrupted = false;
  }
  return segments;
}

export function measuredDistance(segments: readonly (readonly TrackSample[])[]): number {
  let distance = 0;
  for (const segment of segments) for (let i = 1; i < segment.length; i++) {
    const a = segment[i - 1]!, b = segment[i]!;
    distance += haversineM(a.latitude, a.longitude, b.latitude, b.longitude);
  }
  return distance;
}
