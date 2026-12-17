import { hayConexion } from './guard-connectivity';
import { esSesionDeCola, estadoCola, hayEscaneosPendientes, pedirApi, sincronizar, suscribirCola } from './guard-outbox';

export class CierreSinRespuesta extends Error {}
export class CierreRechazado extends Error {}

export interface SolicitudDeCierre {
  apiUrl: string;
  patrolId: string;
  recoveryScope: string;
  signal: AbortSignal;
  marcas: Set<string>;
  alEsperar: () => void;
  comprobarVigencia: () => void;
}

function comprobar(solicitud: SolicitudDeCierre) {
  solicitud.comprobarVigencia();
  if (solicitud.signal.aborted) throw solicitud.signal.reason;
  if (!esSesionDeCola(solicitud.recoveryScope)) throw Error('Cambió la sesión. Vuelve a revisar tu ronda.');
  const rechazo = estadoCola().rechazadas.find(op => op.patrolId === solicitud.patrolId &&
    op.type === 'scan' && solicitud.marcas.has(op.clientId));
  if (rechazo) throw new CierreRechazado(rechazo.motivo || 'Revisa el punto rechazado antes de terminar la ronda.');
}

/** No iniciar otra cola. La que ya envía las marcas avisa cuando recibió la última respuesta. */
async function esperarMarcas(solicitud: SolicitudDeCierre) {
  const { patrolId, apiUrl, signal } = solicitud;
  if (!hayEscaneosPendientes(patrolId)) return;
  solicitud.alEsperar();
  let dejar: (() => void) | undefined;
  let cancelar!: () => void;
  try {
    await new Promise<void>((resolve, reject) => {
      cancelar = () => reject(signal.reason);
      signal.addEventListener('abort', cancelar, { once: true });
      dejar = suscribirCola(estado => {
        try {
          comprobar(solicitud);
          // La primera notificación es síncrona y todavía describe el intento anterior.
          if (dejar && estado.ultimoFallo === 'sync_otra_sesion') throw Error('Cambió la sesión. Vuelve a revisar tu ronda.');
          if (!hayEscaneosPendientes(patrolId)) resolve();
        } catch (error) { reject(error); }
      });
      void sincronizar(apiUrl);
    });
  } finally {
    dejar?.();
    signal.removeEventListener('abort', cancelar);
  }
}

function esperarConexion(signal: AbortSignal, demora?: number) {
  return new Promise<void>(resolve => {
    const listo = () => {
      clearTimeout(timer);
      window.removeEventListener('online', listo);
      signal.removeEventListener('abort', listo);
      resolve();
    };
    const timer = demora === undefined ? undefined : setTimeout(listo, demora);
    signal.addEventListener('abort', listo, { once: true });
    window.addEventListener('online', listo, { once: true });
  });
}

/** El endpoint de cierre anticipado también acepta rondas parciales. Antes de
 * reintentar, verificar que la última marca ya cerró la ronda de este guardia. */
export async function completarResumen(solicitud: SolicitudDeCierre, pedir: typeof pedirApi,
  provisional: boolean, enviar: (peticion: typeof pedirApi) => Promise<void>) {
  const { apiUrl, patrolId, signal } = solicitud;
  const protegido: typeof pedirApi = async (api, ruta, init) => {
    comprobar(solicitud);
    const plazo = init?.signal ?? AbortSignal.timeout(8_000);
    const limite = typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, plazo]) : plazo;
    const respuesta = await pedir(api, ruta, { ...init, signal: limite }).catch(() => {
      throw new CierreSinRespuesta('No pudimos confirmar el cierre. Comprueba tu conexión y vuelve a intentarlo.');
    });
    comprobar(solicitud);
    if ([408, 429].includes(respuesta.status) || respuesta.status >= 500) {
      throw new CierreSinRespuesta('No pudimos confirmar el cierre. Vuelve a intentarlo.');
    }
    return respuesta;
  };

  comprobar(solicitud);
  let verificar = provisional || hayEscaneosPendientes(patrolId);
  await esperarMarcas(solicitud);
  let reintentos = 0;
  while (!signal.aborted) {
    comprobar(solicitud);
    if (!hayConexion()) {
      solicitud.alEsperar();
      verificar = true;
      await esperarConexion(signal);
      continue;
    }
    try {
      if (verificar) {
        const consulta = await protegido(apiUrl, `/checklists/patrols/${encodeURIComponent(patrolId)}/template?includeScanIds=true`);
        const ronda = await consulta.json().catch(() => null) as
          { patrolId?: string; patrolStatus?: string; message?: string } | null;
        if (!consulta.ok) throw new CierreRechazado(ronda?.message || 'No pudimos verificar el cierre de esta ronda.');
        if (!ronda?.patrolId) throw new CierreSinRespuesta('No pudimos confirmar el cierre. Vuelve a intentarlo.');
        if (ronda.patrolId !== patrolId || ronda.patrolStatus !== 'completada') {
          throw new CierreRechazado('Revisa el estado de la ronda antes de terminar.');
        }
      }
      await enviar(protegido);
      return;
    } catch (error) {
      if (signal.aborted) return;
      if (!(error instanceof CierreSinRespuesta) || reintentos === 4) throw error;
      solicitud.alEsperar();
      verificar = true;
      await esperarConexion(signal, 2_000 * 2 ** reintentos++);
    }
  }
}
