import { PATROL_RULE_CATALOG } from '@sentrycore/shared';

// El último NFC cierra el recorrido. El guardia todavía puede estar tomando
// la última foto y el POST de respuestas puede llegar después de finish-early.
// La lista y la descarga usan exactamente la misma condición, bajo RLS.
export const MAX_ESPERA_EVIDENCIA = PATROL_RULE_CATALOG.reportEvidenceGraceSeconds.max!;
export const SQL_EVIDENCIA_EN_CURSO = `
  CASE WHEN p.status IN ('completada','incompleta')
        AND p.closed_at > now() - make_interval(secs => ${MAX_ESPERA_EVIDENCIA})
    THEN NOT p.guard_flow_completed OR EXISTS (
      SELECT FROM checklist_items i
      WHERE i.tenant_id=p.tenant_id AND i.template_id=p.checklist_template_id
        AND (i.checkpoint_id IS NULL OR EXISTS (
          SELECT FROM scans s WHERE s.tenant_id=p.tenant_id AND s.patrol_id=p.id
            AND s.checkpoint_id=i.checkpoint_id
        ))
        AND NOT EXISTS (
          SELECT FROM checklist_responses r WHERE r.tenant_id=p.tenant_id
            AND r.patrol_id=p.id AND r.item_id=i.id
        )
    )
    ELSE false END`;

export function enPlazoDeEvidencia(cierre: Date | null, segundos: number, ahora = Date.now()) {
  return !!cierre && segundos > 0 && ahora - cierre.getTime() < segundos * 1000;
}
