'use client';

import { useId, useRef, useState } from 'react';
import { operationError, operationRequest } from './operations-client';
import styles from './delete-site.module.css';

export function DeleteSite({ apiUrl, site, supervisor = false, disabled, onDeleted }: {
  apiUrl: string;
  site: { id: string; name: string; address: string };
  supervisor?: boolean;
  disabled: boolean;
  onDeleted: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  async function remove() {
    if (pending || disabled) return;
    setPending(true);
    setError('');
    try {
      const result = await operationRequest<{ id: string; deleted: boolean }>(
        `${apiUrl}/${supervisor ? 'personnel' : 'admin'}/sites/${encodeURIComponent(site.id)}`, 'DELETE',
      );
      if (result.id !== site.id || !result.deleted) throw new Error('No se pudo confirmar la eliminación. Actualiza el catálogo.');
    } catch (cause) {
      setError(cause instanceof TypeError ? 'No se pudo confirmar la eliminación. Revisa tu conexión y el catálogo.' : operationError(cause));
      setPending(false);
      return;
    }
    dialog.current?.close();
    onDeleted();
  }

  return <>
    <button type="button" className="danger-button" disabled={disabled || pending}
      onClick={() => { setError(''); dialog.current?.showModal(); }}>Eliminar definitivamente</button>
    <dialog ref={dialog} aria-labelledby={title} className={styles.dialog}
      onCancel={event => { if (pending) event.preventDefault(); }}>
      <h3 id={title}>¿Eliminar «{site.name}»?</h3>
      <p>{site.address}</p>
      <p>Se eliminarán el código de acceso, los puntos, rutas, horarios y capturas de ronda patrón.
        Las etiquetas NFC quedarán disponibles. Esta acción es irreversible.</p>
      <p>Solo se pueden eliminar instalaciones sin ingresos de guardias, rondas operativas, novedades ni visitas.</p>
      {error && <p role="alert">{error}</p>}
      <div className="row-actions">
        <button type="button" className="secondary-button" disabled={pending} onClick={() => dialog.current?.close()}>Cancelar</button>
        <button type="button" className="danger-button" disabled={disabled || pending} onClick={() => void remove()}>
          {pending ? 'Eliminando…' : 'Confirmar eliminación'}
        </button>
      </div>
    </dialog>
  </>;
}
