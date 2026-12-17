'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { listarPendientes } from './guard-photo-store';
import { cargarEstadoTareas } from './guard-tareas-modelo';
import { cierreDeResumenPendiente, resumenCompleto, solicitarCierreResumen } from './guard-round-finish';

import { GuardChecklist } from './guard-checklist';
import {
  ETIQUETAS_CRITICIDAD,
  puntosPorQr,
  puntosSinFoto,
  type EstadoRonda,
  type PuntoRuta,
} from './guard-shift-state';

/**
 * Cierre y resumen de la ronda. La jornada continúa aunque termine un recorrido.
 *
 * Aparece sola al escanear el punto de cierre: el servidor cierra la ronda con
 * su porcentaje real y esta pantalla lo muestra. El porcentaje NO se calcula
 * acá — el umbral de cumplimiento es configuración de cada empresa y el teléfono
 * no lo conoce ni tiene por qué. Cuando el cierre viaja en la cola, se muestran
 * los conteos. El porcentaje solo aparece con el acuse del servidor.
 *
 * Las novedades listadas son las de ESTE teléfono: el guardia no tiene permiso
 * para leer la bandeja del recinto (`patrols:monitor` es del supervisor), y está
 * bien que así sea.
 */

const hora = new Intl.DateTimeFormat('es-CL', {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'America/Santiago',
});

export function GuardShiftSummary({
  estado,
  puntos,
  apiUrl,
  recoveryScope,
  onVolver,
}: {
  estado: EstadoRonda;
  puntos: readonly PuntoRuta[];
  apiUrl: string;
  recoveryScope?: string;
  onVolver: () => void;
}) {
  const [fotosLocales, setFotosLocales] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    let vivo = true;
    const leer = async () => {
      const pendientes = await listarPendientes();
      const tareas = cargarEstadoTareas(estado.patrolId);
      const capturas = [...tareas.cola, ...Object.values(tareas.borradores ?? {})];
      const ids = new Set(pendientes.filter((f) => f.destino === 'escaneo').map((f) => f.clientEventId));
      for (const r of capturas) if (r.clientScanId && r.fotos?.length) ids.add(r.clientScanId);
      if (vivo) setFotosLocales(ids);
    };
    const refrescar = () => { void leer().catch(() => undefined); };
    refrescar();
    window.addEventListener('sentrycore:tareas', refrescar);
    return () => { vivo = false; window.removeEventListener('sentrycore:tareas', refrescar); };
  }, [estado.patrolId]);
  const [closing,setClosing]=useState(false);
  const finishing = useRef<AbortController | null>(null);
  const [pendiente, setPendiente] = useState(false);
  const [finishError,setFinishError]=useState('');
  const completo = resumenCompleto(estado, puntos);
  // Un nuevo acuse actualiza los datos, sin iniciar otro cierre ni interrumpir el actual.
  const datos = useRef({ estado, puntos });
  useEffect(() => { datos.current = { estado, puntos }; }, [estado, puntos]);
  const finish = useCallback(async (reanudar = false) => {
    if (finishing.current) return;
    const controller = new AbortController();
    finishing.current = controller;
    setClosing(true);setFinishError('');
    try {
      await solicitarCierreResumen({ apiUrl, ...datos.current, recoveryScope, signal: controller.signal, reanudar,
        navegar: path => window.location.replace(path), alEsperar: () => setPendiente(true) });
    } catch(e) {
      if (controller.signal.aborted) return;
      setFinishError(e instanceof Error?e.message:'Conéctate para confirmar el cierre de la ronda.');
    } finally {
      if (finishing.current === controller) {
        finishing.current = null;
        setPendiente(false);
        setClosing(false);
      }
    }
  }, [apiUrl, recoveryScope]);
  useEffect(() => {
    setClosing(false);
    setPendiente(false);
    setFinishError('');
    let vigente = true;
    if (completo && cierreDeResumenPendiente(estado.patrolId, recoveryScope)) {
      // Esperar el montaje del guardia. Strict Mode desmonta el primer efecto
      // antes de esta microtarea y no alcanza a lanzar una petición duplicada.
      queueMicrotask(() => { if (vigente) void finish(true); });
    }
    return () => {
      vigente = false;
      finishing.current?.abort();
      finishing.current = null;
    };
  }, [completo, estado.patrolId, finish, recoveryScope]);
  const cierre = estado.cierre;
  if (!cierre) return null;

  const faltantes = puntos.filter((punto) => cierre.faltantes.includes(punto.id));
  const porQr = puntosPorQr(estado);
  // Puntos marcados que debían foto y no la tienen. Se listan uno por uno: un
  // conteo no le dice al guardia a qué puerta tiene que volver.
  const sinFoto = puntosSinFoto(puntos, estado.puntos).filter((p) =>
    !fotosLocales.has(estado.puntos[p.id]?.clientScanId ?? ''));

  return (
    <section className="guardia-resumen" aria-labelledby="guardia-resumen-titulo">
      <h2 id="guardia-resumen-titulo">
        Resumen de ronda
      </h2>

      {cierre.pct === undefined ? null : (
        <p className="guardia-cumplimiento">
          <strong>{cierre.pct}%</strong>
          <span>de cumplimiento</span>
        </p>
      )}

      <p className="guardia-resumen-conteo">
        {cierre.scanned} de {cierre.expected} puntos escaneados
      </p>

      {/* El respaldo se dice en el cierre, no solo punto por punto: es el número
          que el supervisor mira para saber si esa ronda vale lo mismo que las
          otras, y es el que delata una etiqueta rota que nadie fue a cambiar. */}
      {porQr > 0 ? (
        <p className="guardia-resumen-conteo por-qr">
          {porQr === 1
            ? '1 punto marcado por QR (respaldo)'
            : `${porQr} puntos marcados por QR (respaldo)`}
        </p>
      ) : null}

      {faltantes.length ? (
        <div className="guardia-faltantes">
          <h3>Puntos sin escanear</h3>
          <ul>
            {faltantes.map((punto) => (
              <li key={punto.id}>
                {punto.position}. {punto.name}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {sinFoto.length ? (
        <div className="guardia-faltantes">
          <h3>Puntos sin la foto obligatoria</h3>
          <ul>
            {sinFoto.map((punto) => (
              <li key={punto.id}>
                {punto.position}. {punto.name}
              </li>
            ))}
          </ul>
          <p className="guardia-nota">
            Quedan registrados sin evidencia del acceso. Tu supervisor los ve así en el informe.
          </p>
        </div>
      ) : null}

      {cierre.alertaEnviada ? (
        <p className="guardia-aviso">
          El cumplimiento quedó bajo el umbral de tu empresa y se avisó al administrador.
        </p>
      ) : null}

      {estado.novedades.length > 0 ? (
        <div className="guardia-novedades-turno">
          <h3>Novedades de la ronda en este teléfono</h3>
          <ul>
            {estado.novedades.map((novedad) => (
              <li key={novedad.clientEventId}>
                <span className={`guardia-chip criticidad-${novedad.criticidad}`}>
                  {ETIQUETAS_CRITICIDAD[novedad.criticidad]}
                </span>
                <time dateTime={novedad.reportadaAt}>
                  {hora.format(new Date(novedad.reportadaAt))}
                </time>
                <p>{novedad.texto ?? 'Alerta de pánico'}</p>
                {novedad.confirmada ? null : <span className="guardia-chip sin-subir">Sin subir</span>}
                {novedad.conFoto && !novedad.fotoSubida ? (
                  <span className="guardia-chip sin-subir">Foto sin subir</span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : <p className="guardia-nota">No registraste novedades en esta ronda.</p>}

      <GuardChecklist apiUrl={apiUrl} patrolId={estado.patrolId} />

      <button
        className="guardia-boton-primario"
        disabled={closing}
        onClick={() => void finish()}
        type="button"
      >
        {pendiente ? 'Esperando confirmación…' : closing ? 'Cerrando ronda…' : 'TÉRMINO DE RONDA'}
      </button>
      {finishError ? <p role="alert">{finishError}</p> : null}
      <p className="guardia-nota">
        {faltantes.length || sinFoto.length ? 'Lo que falta quedará en el informe. ' : null}
        Tu jornada sigue abierta.
      </p>

      <button className="guardia-boton-secundario ancho" disabled={closing && !pendiente} onClick={() => {
        finishing.current?.abort();
        onVolver();
      }} type="button">
        Volver a la ronda
      </button>
    </section>
  );
}
