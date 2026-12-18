import { measuredDistance, splitTrack, type TrackSample } from './track-segments';

const rules = { maxAccuracyM: 20, maxGapSeconds: 120, maxSpeedKmh: 15 };
const m = 180 / (Math.PI * 6_371_000);
function point(seconds: number, x: number, y = 0, accuracyM = 3): TrackSample {
  return { recordedAt: new Date(seconds * 1000), latitude: y * m, longitude: x * m, accuracyM };
}

describe('Trayecto medido, sin rectas ocultas ni correcciones de coordenadas', () => {
  it.each([
    [15, 35, 15, 4, 3],
    [19, 52, 13, -4, 0.82],
    [15, 54, 19, 13, 8],
  ])('separa un rebote aislado a los %i s, a %i m, sin perder la vuelta', (ida, salto, vuelta, regreso, error) => {
    const fin = ida + vuelta;
    const rows = [point(0, -10), point(15, 0), point(15 + ida, salto, 0, error),
      point(15 + fin, regreso), point(30 + fin, regreso + 10)];
    const raw = JSON.stringify(rows);
    const result = splitTrack([rows[4]!, ...rows.slice(0, 4)], rules);
    expect(result).toEqual([rows.slice(0, 2), rows.slice(3)]);
    expect(measuredDistance(result)).toBeCloseTo(20, 4);
    expect(JSON.stringify(rows)).toBe(raw);
  });

  it('no borra un cambio de sentido rápido con escaneo firmado en el extremo', () => {
    const rows = [point(0, 0), point(15, 41), point(30, 0)];
    const withProof = { ...rules, nearSignedScanTimes: new Set([15_000]) };
    expect(splitTrack(rows, withProof)).toEqual([rows]);
    expect(measuredDistance(splitTrack(rows, withProof))).toBeCloseTo(82, 4);
  });

  it('no trata como rebote una vuelta normal, una esquina, una parada o un tramo rápido sin regreso', () => {
    for (const path of [
      [point(0, 0), point(15, 16), point(30, 0)],
      [point(0, 0), point(15, 40), point(30, 40, 40)],
      [point(0, 0), point(15, 40), point(30, 41), point(45, 0)],
      [point(0, 0), point(15, 48), point(30, 97)],
      [point(0, 0), point(40, 100), point(80, 0)],
    ]) expect(splitTrack(path, rules)).toEqual([path]);
  });

  it('un hueco anterior no convierte el punto de destino siguiente en un salto', () => {
    const rows = [point(0, 0), point(15, 1200, 0, 45), point(150, 3000), point(165, 3012)];
    expect(splitTrack(rows, rules)).toEqual([[rows[0]], rows.slice(2)]);
  });

  it('los límites propios del recinto gobiernan la velocidad aunque haya escaneo', () => {
    const rows = [point(0, 0), point(15, 500), point(30, 0)];
    const withProof = { ...rules, nearSignedScanTimes: new Set([15_000]) };
    expect(measuredDistance(splitTrack(rows, withProof))).toBe(0);
  });
});
