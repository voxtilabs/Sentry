/** Mantiene la ronda abierta durante el cambio y prefiere recintos sin código dedicado para el acceso general. */
export const DEFAULT_GUARD_SITE = `SELECT s.id FROM guard_sites g
  JOIN sites s ON s.id=g.site_id AND s.tenant_id=g.tenant_id AND s.is_active
  WHERE g.guard_id=$1 AND g.tenant_id=app_tenant_id()
  ORDER BY EXISTS (SELECT 1 FROM patrols p WHERE p.tenant_id=g.tenant_id AND p.site_id=s.id
    AND p.guard_id=g.guard_id AND p.status IN ('en_curso','pausada')) DESC,
    (s.guard_access_code_hash IS NOT NULL),g.created_at,s.id LIMIT 1`;
