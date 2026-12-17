'use client';

import { useEffect, useState } from 'react';
import { operationRequest } from './operations-client';
import styles from './platform-qr-setting.module.css';

export function PlatformQrSetting({ apiUrl, tenantId, name }: {
  apiUrl: string;
  tenantId: string;
  name: string;
}) {
  const endpoint = `${apiUrl}/platform/features/tenants/${encodeURIComponent(tenantId)}`;
  const [open, setOpen] = useState(false);
  const [enabled, setEnabled] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setError('');
    setEnabled(undefined);
    void operationRequest<{ tenantId: string; qrFallback: boolean }>(
      endpoint, 'GET', undefined, controller.signal,
    ).then(result => {
      if (controller.signal.aborted) return;
      if (result.tenantId !== tenantId || typeof result.qrFallback !== 'boolean') throw new Error();
      setEnabled(result.qrFallback);
    }).catch(() => {
      if (!controller.signal.aborted) setError('No se pudo verificar el permiso QR.');
    });
    return () => controller.abort();
  }, [endpoint, tenantId, open, revision]);

  async function toggle() {
    if (enabled === undefined || saving) return;
    setSaving(true);
    try {
      const result = await operationRequest<{ tenantId: string; enabled: boolean }>(
        `${endpoint}/qr`, 'PUT', { enabled: !enabled },
      );
      if (result.tenantId !== tenantId || result.enabled !== !enabled) throw new Error();
      setEnabled(result.enabled);
    } catch {
      setError('No se confirmó el cambio. Vuelve a consultar el permiso.');
      setEnabled(undefined);
    } finally {
      setSaving(false);
    }
  }

  return <details className={styles.setting} open={open}
    onToggle={event => setOpen(event.currentTarget.open)}>
    <summary onClick={event => { if (saving) event.preventDefault(); }}>Respaldo QR</summary>
    <p>Permite escanear puntos con QR en todos los recintos de {name}. NFC sigue disponible.</p>
    {error ? <div role="alert">{error}
      <button type="button" className="secondary-button" onClick={() => setRevision(n => n + 1)}>Volver a consultar</button>
    </div> : <button type="button" role="switch" aria-checked={enabled === true}
      aria-label={`Respaldo QR en ${name}`} disabled={saving || enabled === undefined} onClick={() => void toggle()}>
      {saving ? 'Guardando…' : enabled === undefined ? 'Consultando…' : enabled ? 'Activado' : 'Desactivado'}
    </button>}
  </details>;
}
