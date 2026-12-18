/**
 * Solo una pista temporal para no eliminar un giro junto a una marca real.
 * La app utiliza fixes de hasta cinco segundos para el escaneo. Se cotejan los
 * dos relojes del dispositivo, nunca la hora a la que llegó un lote atrasado.
 * El lugar configurado del punto no interviene en el trazado.
 */
export const NEAR_SIGNED_SCAN_SQL = `EXISTS (
  SELECT 1 FROM scans s
  WHERE s.tenant_id = patrol_tracks.tenant_id AND s.patrol_id = patrol_tracks.patrol_id
    AND s.guard_id = patrol_tracks.guard_id AND s.device_signature IS NOT NULL
    AND s.scanned_at_device BETWEEN patrol_tracks.recorded_at_device - interval '5 seconds'
                                AND patrol_tracks.recorded_at_device + interval '5 seconds'
) AS near_signed_scan`;

export interface TrackRowTime {
  readonly recorded_at_device: Date | string;
  readonly near_signed_scan?: boolean;
}

export function nearSignedScanTimes(rows: readonly TrackRowTime[]): ReadonlySet<number> {
  const times = new Set<number>();
  for (const row of rows) {
    if (row.near_signed_scan) times.add(new Date(row.recorded_at_device).getTime());
  }
  return times;
}
