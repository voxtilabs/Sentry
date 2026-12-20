-- El único dato leído antes de perder privilegios es el catálogo de UUID.
-- El alcance de cada consulta se establece dentro de la transacción de lectura.
\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '3s';
SET LOCAL lock_timeout = '250ms';
SET LOCAL idle_in_transaction_session_timeout = '8s';
SET LOCAL timezone = 'UTC';
SET LOCAL search_path = pg_catalog,public;
SELECT coalesce(array_agg(id),'{}'::uuid[]) AS empresas FROM public.tenants \gset
SET LOCAL ROLE sentrycore_app;
SELECT 1 / CASE WHEN NOT rolsuper AND NOT rolbypassrls
   AND current_setting('transaction_read_only') = 'on' THEN 1 ELSE 0 END AS restringido
 FROM pg_roles WHERE rolname=current_user \gset
SELECT set_config('scl.desde', (now() - (:'seconds'::int * interval '1 second'))::text, true) AS desde \gset
SELECT set_config('scl.radio', :'default_radius', true) AS radio \gset

PREPARE scl_muestras AS
WITH limites AS MATERIALIZED (
  SELECT app_tenant_id() AS empresa, current_setting('scl.desde')::timestamptz AS desde
), movil AS MATERIALIZED (
  SELECT a.id, a.tenant_id, a.user_id, a.fatal, a.received_at, a.occurred_at,
         CASE WHEN a.app_version ~ '^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,4}$'
           THEN a.app_version END AS version,
         CASE WHEN a.android_version ~ '^(API )?[0-9]{1,2}(\.[0-9]{1,2})?$'
           THEN a.android_version END AS android,
         CASE WHEN a.error_name IN ('AndroidJavaCrash','AndroidNativeCrash','AndroidInitializationFailure',
             'AndroidANR','AndroidLowMemory','AndroidSystemExit','NativeCrash','GuardScan.sin_acuse',
             'GuardScan.lector_error','GuardScan.memoria','GuardScan.rechazo','NfcBridgeError') THEN a.error_name
           WHEN a.error_message LIKE 'NfcReaderRecovered:%' THEN 'NfcReaderRecovered'
           WHEN a.error_message IN ('WebViewRendererCrash','WebViewRendererKilled') THEN a.error_message
           ELSE 'AppError' END AS clase,
         CASE WHEN a.error_name='NfcBridgeError' THEN substring(a.error_message from
           '^Lectura de punto: (timeout|solicitud-en-pausa|reinicio-lector-fallido|ocupado|conexion-perdida|radio-apagada|desconocido)$')
           WHEN a.error_name='AndroidSystemExit' THEN substring(a.error_message from
             '^Motivo de Android: (resource_limit|signal|dependency_died|unspecified)\.')
           WHEN a.error_name LIKE 'GuardScan.%' THEN substring(a.error_message from
             '/(?:rechazo|sin_acuse|lector_error)-([1-5][0-9][0-9])$') END AS detalle,
         CASE WHEN a.error_name LIKE 'GuardScan.%' THEN
            ARRAY(SELECT m[1] FROM regexp_matches(left(a.error_message,450),
              '/(lector_error|lector|leido|en_cola|envio|confirmado|rechazo|acuses|sin_acuse|sin_red|oculta|visible|memoria)(?:-[1-5][0-9][0-9])?(?: |$)','g') m LIMIT 20) END AS pasos,
         CASE WHEN a.error_name='GuardScan.sin_acuse' THEN
           (substring(a.error_message from '/envio ([0-9]{1,3})/sin_acuse(?:-[1-5][0-9][0-9])?$'))::int
         END AS espera_decimas
  FROM limites l JOIN app_crash_reports a ON a.tenant_id=l.empresa AND a.received_at >= l.desde
), actividad AS MATERIALIZED (
  SELECT p.id, p.tenant_id,p.site_id,p.guard_id,p.started_at,p.closed_at,p.status,
         p.compliance_pct,p.expected_checkpoint_ids
  FROM limites l JOIN patrols p ON p.tenant_id=l.empresa
  WHERE p.started_at IS NOT NULL AND
    (p.status IN ('en_curso','pausada') OR p.closed_at>=l.desde OR p.started_at>=l.desde)
), lecturas AS MATERIALIZED (
  SELECT s.id, s.tenant_id, s.patrol_id, p.site_id, s.scanned_at_device, s.scanned_at_server,
         s.method,s.anomalies,s.accuracy_m,s.checkpoint_id,s.latitude,s.longitude,s.guard_id,p.started_at,p.closed_at,
         array_position(ARRAY(SELECT jsonb_array_elements_text(p.expected_checkpoint_ids)),s.checkpoint_id::text) AS punto
  FROM limites l JOIN scans s ON s.tenant_id=l.empresa AND s.scanned_at_server>=l.desde
  JOIN patrols p ON p.tenant_id=s.tenant_id AND p.id=s.patrol_id
)
SELECT json_build_object('src','app','id',a.id,'tenant',a.tenant_id,'at',a.occurred_at,'seen',a.received_at,
  'version',a.version,'android',a.android,'code',a.clase,'fatal',a.fatal,'detail',a.detalle,'steps',a.pasos,
  'site',coalesce(p.site_id,m.site_id,g.site_id),'patrol',coalesce(p.id,m.patrol_id),
  'place',CASE WHEN p.id IS NOT NULL THEN 'ronda' WHEN m.patrol_id IS NOT NULL THEN 'nfc_cercano'
               WHEN g.site_id IS NOT NULL THEN 'turno' END,
  'point',m.punto,'near_seconds',m.segundos,'wait_tenths',a.espera_decimas,
  'receipt_delta',m.receipt_delta,'repeat',m.reenvio)
FROM movil a
-- No inferir el recinto desde la sesión actual de quien reenvió una caída anterior.
LEFT JOIN LATERAL (
  SELECT (array_agg(r.id))[1] AS id, (array_agg(r.site_id))[1] AS site_id, count(*) AS total
  FROM patrols r WHERE r.tenant_id=a.tenant_id AND r.guard_id=a.user_id
    AND a.occurred_at BETWEEN r.started_at AND coalesce(r.closed_at, now())
    AND (r.closed_at IS NOT NULL OR r.status IN ('en_curso','pausada'))
    AND a.occurred_at <= a.received_at + interval '1 minute'
) p ON p.total=1
LEFT JOIN LATERAL (
   SELECT (array_agg(h.site_id))[1] AS site_id
   FROM guard_site_presence h WHERE h.tenant_id=a.tenant_id AND h.guard_id=a.user_id
     AND a.occurred_at BETWEEN h.entered_at AND coalesce(h.exited_at,least(now(),h.entered_at+interval '12 hours'))
     AND a.occurred_at <= a.received_at + interval '1 minute'
     AND NOT EXISTS (SELECT 1 FROM patrols x WHERE x.tenant_id=a.tenant_id AND x.guard_id=a.user_id
       AND (x.closed_at IS NOT NULL OR x.status IN ('en_curso','pausada'))
       AND a.occurred_at BETWEEN x.started_at AND coalesce(x.closed_at,now()))
   HAVING count(*)=1
) g ON p.id IS NULL
-- Correlación temporal, no identidad. Solo si existe una única marca NFC candidata.
LEFT JOIN LATERAL (
   SELECT min(array_position(ARRAY(SELECT jsonb_array_elements_text(r.expected_checkpoint_ids)),s.checkpoint_id::text)) AS punto,
          (array_agg(r.id))[1] AS patrol_id,(array_agg(r.site_id))[1] AS site_id,
          min(round(extract(epoch from s.scanned_at_device-a.occurred_at),1)) AS segundos,
          min(round(extract(epoch from s.scanned_at_server-a.occurred_at),3)) AS receipt_delta,
          min(o.status) AS reenvio
   FROM scans s JOIN patrols r ON r.tenant_id=s.tenant_id AND r.id=s.patrol_id AND r.guard_id=s.guard_id
   LEFT JOIN sync_operations o ON o.tenant_id=s.tenant_id AND o.guard_id=s.guard_id
     AND o.kind='scan' AND o.client_id=s.client_scan_id AND o.server_id=s.id
   WHERE s.tenant_id=a.tenant_id AND s.guard_id=a.user_id
     AND (p.id IS NULL OR p.id=s.patrol_id) AND length(s.device_signature)>0
     AND s.method='nfc' AND a.clase IN ('GuardScan.sin_acuse','GuardScan.lector_error','NfcBridgeError','GuardScan.rechazo')
     AND s.scanned_at_device BETWEEN a.occurred_at-interval '12 seconds' AND a.occurred_at+interval '12 seconds'
   HAVING count(*)=1
) m ON true
UNION ALL
SELECT json_build_object('src','scan','id',l.id,'tenant',l.tenant_id,'patrol',l.patrol_id,'site',l.site_id,
  'at',l.scanned_at_device,'seen',l.scanned_at_server,'method',l.method,'flags',l.anomalies,
  'precision_m',round(l.accuracy_m::numeric,1),'point',l.punto,'gps',d.muestras,
  'radius',coalesce(d.radio,nullif(current_setting('scl.radio'),'')))
FROM lecturas l
-- La ventana de decisión sigue siendo de 15 segundos. Etiquetar por separado
-- la muestra más próxima fuera de ella para diagnosticar huecos en la traza.
-- Las coordenadas no salen de PostgreSQL.
LEFT JOIN LATERAL (
  SELECT json_agg(json_build_object('phase',CASE WHEN abs(extract(epoch from z.t-l.scanned_at_device))>15
           THEN z.fase||'_distante' ELSE z.fase END,'dt',round(extract(epoch from z.t-l.scanned_at_device),2),
           'arrived',round(extract(epoch from z.recibida-l.scanned_at_device),2),
           'precision',round(z.precision_m::numeric,1),
           'distance',round((12742000*asin(sqrt(least(1,
             sin(radians((z.lat-c.latitude)::double precision)/2)^2
             +cos(radians(z.lat::double precision))*cos(radians(c.latitude::double precision))
             *sin(radians((z.lon-c.longitude)::double precision)/2)^2))))::numeric,1)) ORDER BY z.t) AS muestras,
         (SELECT coalesce(cr.overrides->>'gpsValidationRadiusM',sr.overrides->>'gpsValidationRadiusM',
             tr.overrides->>'gpsValidationRadiusM',pr.overrides->>'gpsValidationRadiusM')
          FROM platform_rules pr LEFT JOIN tenant_rules tr ON tr.tenant_id=l.tenant_id
          LEFT JOIN site_rules sr ON sr.tenant_id=l.tenant_id AND sr.site_id=l.site_id
          LEFT JOIN checkpoint_rules cr ON cr.tenant_id=l.tenant_id AND cr.checkpoint_id=l.checkpoint_id
          WHERE pr.id) AS radio
  FROM checkpoints c CROSS JOIN LATERAL (
      SELECT 'marca' AS fase,l.scanned_at_device AS t,l.scanned_at_server AS recibida,l.latitude AS lat,
             l.longitude AS lon,l.accuracy_m AS precision_m
      UNION ALL
      (SELECT 'antes',t.recorded_at_device,t.created_at,t.latitude,t.longitude,t.accuracy_m
       FROM patrol_tracks t WHERE t.tenant_id=l.tenant_id AND t.patrol_id=l.patrol_id AND t.guard_id=l.guard_id
         AND t.recorded_at_device BETWEEN l.scanned_at_device - interval '60s' AND l.scanned_at_device
         AND t.recorded_at_device>=l.started_at AND (l.closed_at IS NULL OR t.recorded_at_device<=l.closed_at)
       ORDER BY t.recorded_at_device DESC LIMIT 1)
      UNION ALL
      (SELECT 'despues',t.recorded_at_device,t.created_at,t.latitude,t.longitude,t.accuracy_m
       FROM patrol_tracks t WHERE t.tenant_id=l.tenant_id AND t.patrol_id=l.patrol_id AND t.guard_id=l.guard_id
         AND t.recorded_at_device BETWEEN l.scanned_at_device AND l.scanned_at_device + interval '60s'
         AND t.recorded_at_device>=l.started_at AND (l.closed_at IS NULL OR t.recorded_at_device<=l.closed_at)
       ORDER BY t.recorded_at_device LIMIT 1)
  ) z
  WHERE c.tenant_id=l.tenant_id AND c.id=l.checkpoint_id AND c.site_id=l.site_id
    AND c.latitude IS NOT NULL AND c.longitude IS NOT NULL AND z.lat IS NOT NULL AND z.lon IS NOT NULL
    AND l.anomalies ? 'fuera_de_radio_gps'
) d ON l.anomalies ? 'fuera_de_radio_gps'
UNION ALL
SELECT json_build_object('src','round','id',p.id,'tenant',p.tenant_id,'site',p.site_id,'patrol',p.id,
  'at',coalesce(p.closed_at,p.started_at),'seen',coalesce(p.closed_at,p.started_at),'code',p.status,
  'started',p.started_at,'pct',p.compliance_pct,'expected',jsonb_array_length(p.expected_checkpoint_ids),
  'marked',(SELECT count(distinct s.checkpoint_id) FROM scans s WHERE s.tenant_id=p.tenant_id AND s.patrol_id=p.id),
  'gps',(SELECT count(*) FROM patrol_tracks t WHERE t.tenant_id=p.tenant_id AND t.patrol_id=p.id),
  'photos',(SELECT count(*) FROM scan_photos f WHERE f.tenant_id=p.tenant_id AND f.patrol_id=p.id),
  'answers',(SELECT count(*) FROM checklist_responses x WHERE x.tenant_id=p.tenant_id AND x.patrol_id=p.id))
FROM actividad p
UNION ALL
SELECT json_build_object('src','sync','id',o.id,'tenant',o.tenant_id,'at',o.queued_at_device,
  'seen',o.synced_at_server,'code',o.status,'detail',o.kind,'attempts',o.attempts,
  'site',p.site_id,'patrol',p.id,
  'point',array_position(ARRAY(SELECT jsonb_array_elements_text(p.expected_checkpoint_ids)),s.checkpoint_id::text),
  'reason',CASE WHEN o.status<>'rechazado' THEN NULL
    WHEN o.reason ~* 'sesi[oó]n|credencial' THEN 'sesion'
    WHEN o.reason ~* 'etiqueta|punto|nfc' THEN 'punto'
    WHEN o.reason ~* 'vencid|cerrad|terminad|expir' THEN 'plazo'
    WHEN o.reason ~* 'permiso|autoriz' THEN 'permiso'
    ELSE 'otro' END)
FROM limites l JOIN sync_operations o ON o.tenant_id=l.empresa AND o.synced_at_server>=l.desde
LEFT JOIN scans s ON o.kind='scan' AND s.tenant_id=o.tenant_id AND s.id=o.server_id
  AND s.guard_id=o.guard_id AND s.client_scan_id=o.client_id
LEFT JOIN patrols p ON p.tenant_id=s.tenant_id AND p.id=s.patrol_id
UNION ALL
SELECT json_build_object('src','late','id',s.id,'tenant',s.tenant_id,'site',p.site_id,'patrol',p.id,
  'at',s.scanned_at_device,'seen',s.received_at_server,'minutes',s.minutes_late,'code',s.classification)
FROM limites l JOIN late_scans s ON s.tenant_id=l.empresa AND s.received_at_server>=l.desde
JOIN patrols p ON p.tenant_id=s.tenant_id AND p.id=s.patrol_id
UNION ALL
SELECT json_build_object('src','mail','id',d.id,'tenant',d.tenant_id,'site',p.site_id,'patrol',p.id,
  'at',coalesce(d.failed_at,d.queued_at),'seen',coalesce(d.failed_at,d.queued_at),'code',d.status)
FROM limites l JOIN mail_deliveries d ON d.tenant_id=l.empresa AND d.failed_at>=l.desde
LEFT JOIN patrols p ON p.tenant_id=d.tenant_id AND p.id=d.patrol_id
WHERE d.status IN ('fallido','rebotado','reclamo');

SELECT format('SELECT json_build_object(''src'',''scope'',''tenant'',set_config(''app.tenant_id'',%L,true)); EXECUTE scl_muestras;', ident)
FROM unnest(:'empresas'::uuid[]) AS ident \gexec
ROLLBACK;
