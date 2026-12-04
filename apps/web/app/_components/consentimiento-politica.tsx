'use client';

/**
 * Publicacion del aviso de geolocalizacion — panel del ADMIN (#78).
 *
 * Lo que se publica aca es lo que el trabajador lee y acepta, y lo que se le
 * muestra a un fiscalizador si pregunta que se informo. Por eso:
 *
 *  - Un texto publicado NO se edita. Se publica una version nueva y la anterior
 *    queda en el historial. Editar "la v2" despues de que 40 personas la
 *    aceptaron dejaria la aceptacion sin respaldo.
 *  - Publicar una version nueva puede dejar a toda la operacion pendiente de
 *    re-aceptar. El servidor devuelve a cuanta gente afecto y se muestra sin
 *    adornos: es informacion operativa, no una advertencia decorativa.
 *  - Los limites del texto NO se repiten aca. Los valida el servidor y se
 *    muestra su mensaje; duplicarlos en el navegador es garantizar que un dia
 *    digan cosas distintas.
 */
import { useState } from 'react';

import { mensajeDeError } from './consentimiento-aviso';

export interface VersionAviso {
  id: string;
  version: string;
  privacyPolicyUrl: string;
  publishedAt: string;
  retiredAt: string | null;
  publishedBy: string | null;
  acceptances: number;
  activeAcceptances: number;
  isCurrent: boolean;
}

interface Aviso {
  tono: 'ok' | 'error';
  texto: string;
}

export function ConsentimientoPolitica({
  historialInicial,
  versionVigente,
  apiUrl,
}: {
  historialInicial: VersionAviso[];
  versionVigente: string | null;
  apiUrl: string;
}) {
  const [historial, setHistorial] = useState(historialInicial);
  const [publicada, setPublicada] = useState(versionVigente);
  const [texto, setTexto] = useState(PLANTILLA);
  const [url, setUrl] = useState(historialInicial[0]?.privacyPolicyUrl ?? PRIVACIDAD_SENTRYCORE);
  const [abierto, setAbierto] = useState(false);
  const [guardando, setGuardando] = useState(false);
  const [aviso, setAviso] = useState<Aviso | null>(null);

  async function publicar(estandar = false) {
    if (guardando) return;
    setGuardando(true);
    setAviso(null);
    try {
      const respuesta = await fetch(`${apiUrl}/consent/policies`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          version: `ubicacion-${new Date().toISOString().slice(0,10)}-${crypto.randomUUID().slice(0,8)}`,
          body: estandar ? PLANTILLA : texto,
          privacyPolicyUrl: estandar ? PRIVACIDAD_SENTRYCORE : url.trim(),
          ...(estandar ? { onlyIfMissing: true } : {}),
        }),
      });
      if (!respuesta.ok) {
        setAviso({ tono: 'error', texto: await mensajeDeError(respuesta) });
        if (estandar && respuesta.status === 409) await recargarHistorial();
        return;
      }
      const creada = (await respuesta.json()) as {
        version: string;
        pendingReacceptance: number;
        reacceptanceEnforced: boolean;
      };
      setAviso({ tono: 'ok', texto: resumenDePublicacion(creada) });
      setPublicada(creada.version);
      setAbierto(false);
      await recargarHistorial();
    } catch {
      setAviso({ tono: 'error', texto: 'No pudimos publicar. Revisa la conexión y reintenta.' });
    } finally {
      setGuardando(false);
    }
  }

  async function recargarHistorial() {
    try {
      const respuesta = await fetch(`${apiUrl}/consent/policies`, { credentials: 'include' });
      if (!respuesta.ok) return;
      const versiones = (await respuesta.json()) as VersionAviso[];
      setHistorial(versiones);
      setPublicada(versiones.find(entrada => entrada.isCurrent)?.version ?? null);
    } catch {
      // El aviso ya se publico: no poder refrescar la lista no es un fallo de la
      // operacion, y borrar lo que se ve seria peor que dejarlo desactualizado.
    }
  }

  const listo = texto.trim().length >= 100 && url.trim().length > 0;

  return (
    <section className="management-card management-wide" id="aviso-geolocalizacion">
      <div className="card-heading">
        <div>
          <h2>Aviso de ubicación para la app</h2>
        </div>
        <button
          type="button"
          className="secondary-button"
          disabled={guardando}
          onClick={() => setAbierto((previo) => !previo)}
        >
          {abierto ? 'Cerrar edición' : 'Personalizar aviso'}
        </button>
      </div>

      {!publicada ? (
        <div className="management-form">
          <p>Publica el texto predefinido que verán los guardias antes de compartir su recorrido.</p>
          <details>
            <summary>Ver texto y política de privacidad</summary>
            <p style={{ whiteSpace:'pre-wrap' }}>{PLANTILLA}</p>
            <a href={PRIVACIDAD_SENTRYCORE} target="_blank" rel="noreferrer noopener">Política de privacidad de SentryCore</a>
          </details>
          <button type="button" className="primary-button" disabled={guardando} onClick={() => void publicar(true)}>
            {guardando ? 'Publicando…' : 'Publicar aviso predefinido'}
          </button>
        </div>
      ) : <p className="form-note">Aviso vigente · versión {publicada}</p>}

      {aviso ? (
        <p className="management-message" role="status">
          {aviso.texto}
        </p>
      ) : null}

      {abierto ? (
        <div className="management-form">
          <label>
            <span>Política de privacidad (dirección pública https)</span>
            <input
              value={url}
              disabled={guardando}
              placeholder="https://tuempresa.cl/privacidad"
              onChange={(evento) => setUrl(evento.target.value)}
            />
          </label>
          <label className="management-wide">
            <span>Texto del aviso</span>
            <textarea
              value={texto}
              rows={12}
              disabled={guardando}
              onChange={(evento) => setTexto(evento.target.value)}
            />
          </label>
          <p className="form-note">
            Tiene que decir qué se registra, cuándo, para qué y por cuánto tiempo se conserva. Una
            vez publicado no se edita: si hay que corregirlo, se publica otra versión y esta queda en
            el historial.
          </p>
          {publicada && <p className="form-note">Si la empresa exige aceptar los cambios, publicar otra versión solicitará una nueva aceptación en Android.</p>}
          <button
            type="button"
            className="primary-button"
            disabled={!listo || guardando}
            onClick={() => void publicar()}
          >
            {guardando ? 'Publicando…' : 'Publicar aviso'}
          </button>
        </div>
      ) : null}

      {!!historial.length && <details>
        <summary>Historial de avisos publicados</summary>
        <div className="management-list">
        {historial.map((entrada) => (
          <article className="management-row" key={entrada.id}>
            <div>
              <strong>Versión {entrada.version}</strong>
              <small>
                Publicada el {formatearFecha(entrada.publishedAt)}
                {entrada.publishedBy ? ` por ${entrada.publishedBy}` : ''}
              </small>
              <small>
                {entrada.activeAcceptances} de {entrada.acceptances} aceptaciones siguen vigentes
              </small>
            </div>
            <span className={`state-chip ${entrada.isCurrent ? 'active' : ''}`}>
              {entrada.isCurrent
                ? 'Vigente'
                : `Retirada${entrada.retiredAt ? ` el ${formatearFecha(entrada.retiredAt)}` : ''}`}
            </span>
            <a
              className="secondary-button"
              href={entrada.privacyPolicyUrl}
              target="_blank"
              rel="noreferrer noopener"
            >
              Política de privacidad
            </a>
          </article>
        ))}
        </div>
      </details>}
    </section>
  );
}

function resumenDePublicacion(creada: {
  version: string;
  pendingReacceptance: number;
  reacceptanceEnforced: boolean;
}) {
  if (!creada.reacceptanceEnforced) {
    return `Aviso ${creada.version} publicado. Las aceptaciones anteriores siguen vigentes porque la re-aceptación está desactivada en la configuración de reglas.`;
  }
  if (creada.pendingReacceptance === 0) {
    return `Aviso ${creada.version} publicado. No había aceptaciones anteriores que cerrar.`;
  }
  const gente =
    creada.pendingReacceptance === 1
      ? '1 persona queda pendiente'
      : `${creada.pendingReacceptance} personas quedan pendientes`;
  return `Aviso ${creada.version} publicado. ${gente} de aceptar el texto nuevo; hasta que lo hagan no se registra su recorrido.`;
}

function formatearFecha(valor: string) {
  return new Intl.DateTimeFormat('es-CL', { dateStyle: 'medium' }).format(new Date(valor));
}

const PRIVACIDAD_SENTRYCORE = 'https://sentry.voxtilabs.cl/privacidad/';
const PLANTILLA = `Cuando tu empresa tiene habilitado el registro de ubicación y das tu autorización, SentryCore guarda posiciones durante tu ronda para verificar el recorrido y apoyar la respuesta ante una emergencia. La frecuencia de registro y el plazo de conservación se indican en esta pantalla.

El personal autorizado de la empresa responsable puede consultar el recorrido para esos fines. Puedes retirar tu autorización en la aplicación. Las posiciones registradas anteriormente se conservan hasta el vencimiento del plazo aplicable.

Para consultar tus datos o solicitar una corrección o eliminación, contacta a tu empleador. También puedes escribir a services@voxtilabs.cl para que SentryCore canalice tu solicitud con la empresa responsable.`;
