'use client';

import { useEffect, useRef } from 'react';

import { acumular, colaVacia, loteParaEnviar, trasEnviar, type ColaDeTraza } from './guard-traza';
import type { PuenteGuardia } from './use-guard-bridge';

/**
 * El emisor de la traza en vivo (#280): enciende el muestreo del shell mientras
 * la ronda esta en curso y sube cada posicion con la sesion del guardia.
 *
 * Vive en un hook aparte —no dentro de use-guard-bridge— porque el puente no
 * sabe de rondas: encender y apagar el grifo es una decision de la PANTALLA de
 * la ronda, y "no se rastrea fuera del turno" exige que el apagado acompañe al
 * componente. El desmontaje (cierre de ronda, navegacion, logout) manda
 * `track.stop` pase lo que pase; el shell ademas corta solo si el WebView se
 * recarga, y el servidor rechaza lo que llegue fuera de la ventana. Tres
 * capas para la misma promesa legal.
 */
export function useTrazaEnVivo({
  puente,
  apiUrl,
  patrolId,
  activa,
}: {
  puente: PuenteGuardia;
  apiUrl: string;
  patrolId: string;
  /** La ronda sigue abierta. Con el cierre puesto, el grifo se corta. */
  activa: boolean;
}) {
  // La cola vive en un ref: cada punto nuevo no tiene por que re-renderizar la
  // pantalla del guardia, que bastante hace dibujando la ronda.
  const cola = useRef<ColaDeTraza>(colaVacia());
  const rondaDeCola = useRef(patrolId);

  /*
   * El puente entra por ref y el efecto depende de PRIMITIVAS. `useGuardBridge`
   * devuelve un objeto nuevo en cada render: con `puente` en las dependencias,
   * el efecto se reiniciaba en cada render — track.stop + track.start en
   * rafaga— y el muestreador moria antes de su primer tick. Se vio en el
   * telefono real: politica perfecta, cero puntos.
   */
  const puenteRef = useRef(puente);
  puenteRef.current = puente;
  const soportaTraza = puente.soportaTraza;

  useEffect(() => {
    if (!activa || !soportaTraza) return undefined;
    const puenteEstable = puenteRef.current;

    if (rondaDeCola.current !== patrolId) {
      cola.current = colaVacia();
      rondaDeCola.current = patrolId;
    }
    // Un envío aún en tránsito al cambiar de ronda pertenece al efecto antiguo.
    let enviando = false;
    let cancelado = false;
    let intervalo: number | undefined;
    let consultando = false;
    let reintento: ReturnType<typeof setTimeout> | undefined;
    let espera = 2_000;

    const transitorio = (status: number) =>
      status === 401 || status === 408 || status === 429 || status >= 500;

    function programarConsulta() {
      if (cancelado || reintento !== undefined) return;
      reintento = setTimeout(() => void startIfAllowed(), espera);
      espera = Math.min(espera * 2, 30_000);
    }

    function detenerPorPolitica() {
      cola.current = colaVacia();
      desconectar();
      puenteEstable.detenerTraza();
    }

    async function subir() {
      if (enviando || cancelado || intervalo === undefined) return;
      const lote = loteParaEnviar(cola.current);
      if (lote.length === 0) return;
      enviando = true;
      try {
        const respuesta = await fetch(`${apiUrl}/geo/patrols/${patrolId}/track`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ points: lote }),
          signal: AbortSignal.timeout(12_000),
        });
        if (cancelado) return;
        if ([403, 404, 409, 410].includes(respuesta.status)) {
          detenerPorPolitica();
          return;
        }
        if (respuesta.status === 401) {
          // Conservar el lote de esta ronda mientras se recupera la sesión.
          // No seguir midiendo sin una nueva autorización.
          intervalo = undefined;
          puenteEstable.detenerTraza();
          programarConsulta();
          return;
        }
        const resultado = respuesta.ok ? 'enviado'
          : transitorio(respuesta.status) ? 'fallo-red' : 'rechazado';
        cola.current = trasEnviar(cola.current, lote, resultado);
      } catch {
        // La siguiente muestra o la reconexión retoman la cola.
      } finally {
        enviando = false;
      }
    }

    async function startIfAllowed() {
      if (consultando || cancelado) return;
      clearTimeout(reintento);
      reintento = undefined;
      consultando = true;
      try {
        const respuesta = await fetch(`${apiUrl}/geo/policy`, {
          credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(5_000),
        });
        if (cancelado) return;
        if (!respuesta.ok) {
          if (!transitorio(respuesta.status)) return detenerPorPolitica();
          if (respuesta.status === 401 && intervalo !== undefined) {
            intervalo = undefined;
            puenteEstable.detenerTraza();
          }
          return programarConsulta();
        }
        const politica = (await respuesta.json()) as {
          tracksLocation?: boolean;
          sampling?: { intervalSeconds?: number };
        };
        if (cancelado) return;
        if (politica.tracksLocation !== true) return detenerPorPolitica();
        const segundos = politica.sampling?.intervalSeconds ?? 60;
        if (!Number.isFinite(segundos) || segundos <= 0) return detenerPorPolitica();
        // Revalidar al volver la señal sin enfriar el receptor en cada cambio
        // de antena. El permiso y el plan del servidor siguen siendo obligatorios.
        if (intervalo !== segundos) {
          puenteEstable.iniciarTraza(segundos, {
            patrolId,
            apiBaseUrl: new URL(apiUrl, window.location.origin).toString(),
          });
          intervalo = segundos;
        }
        espera = 2_000;
        void subir();
      } catch {
        // Una red con señal también puede perder la primera petición. En
        // ese caso Android nunca emite «online» y hace falta otro intento.
        programarConsulta();
      } finally {
        consultando = false;
      }
    }

    const baja = puenteEstable.alPuntoDeTraza((punto) => {
      if (cancelado || intervalo === undefined) return;
      cola.current = acumular(cola.current, punto);
      void subir();
    });
    window.addEventListener('online', startIfAllowed);
    void startIfAllowed();

    function desconectar() {
      cancelado = true;
      clearTimeout(reintento);
      window.removeEventListener('online', startIfAllowed);
      baja();
    }

    return () => {
      if (cancelado) return;
      desconectar();
      puenteEstable.detenerTraza();
    };
  }, [activa, apiUrl, patrolId, soportaTraza]);
}
