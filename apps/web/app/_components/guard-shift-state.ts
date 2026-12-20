'use client';

import {
  DEFAULT_PATROL_RULES,
  isPhotoRequired,
  type CheckpointKind,
  type PatrolRules,
  type ScanAnomaly,
} from '@sentrycore/shared';

import { borrarClave, escribirJson, leerJson } from './guard-storage';
import type { MetodoEscaneo } from './guard-escaneo-modelo';
import type { Criticidad, VeredictoSync } from './guard-outbox';

/**
 * Estado de la ronda tal como lo ve el teléfono (#91, #93).
 *
 * Son funciones puras más la persistencia local. Existen separadas del
 * componente por dos razones concretas:
 *
 * 1. La ronda ocurre sin señal: si el WebView se cierra a mitad de ronda, esta
 *    es la única memoria HASTA que vuelve la conexión. Al recargar con señal,
 *    `reconciliarConServidor()` cruza esto con lo que el servidor confirma —
 *    ninguna de las dos memorias manda sola.
 * 2. Cada punto tiene DOS estados y hay que distinguirlos: lo que pasó en
 *    terreno (pendiente / escaneado / con anomalía) y si eso ya está en el
 *    servidor (`confirmado`). Mezclarlos es lo que hace que el guardia repita
 *    escaneos o dé por perdido lo que sí se guardó.
 */

const CLAVE_RONDA = 'sentrycore.guard.patrol.v1';
/** Los puntos dejados para el final, por ronda. Decision de recorrido, no hecho de terreno. */
export const CLAVE_SALTADOS = 'sentrycore.guard.saltados.v1';

/** Textos en español de las marcas de `scanAnomalySchema`. El sistema marca, no rechaza. */
const ETIQUETAS_ANOMALIA: Record<ScanAnomaly, string> = {
  fuera_de_radio_gps: 'GPS fuera del radio del punto',
  gps_impreciso: 'Precisión GPS limitada',
  sin_fix_gps: 'GPS sin posición al escanear',
  velocidad_imposible: 'Tiempo imposible entre dos puntos',
  reloj_desfasado: 'Reloj del teléfono desfasado',
  dispositivo_duplicado: 'Otro dispositivo escaneó en tu nombre',
  firma_dispositivo_ausente: 'Escaneo de una versión antigua sin firma del dispositivo',
  fuera_de_turno: 'Escaneado fuera del horario del turno',
};

/** El NFC quedó registrado aunque el teléfono todavía esté localizándose. */
export function soloGpsIncierto(anomalias: readonly string[]): boolean {
  return anomalias.length === 1 &&
    (anomalias[0] === 'sin_fix_gps' || anomalias[0] === 'gps_impreciso');
}

/**
 * Una versión más nueva del servidor puede mandar una marca que este build no
 * conoce; se muestra genérica en vez de desaparecer, porque una anomalía oculta
 * es exactamente la falsa sensación de control que el producto evita.
 */
export function describirAnomalia(codigo: string): string {
  const conocida = (ETIQUETAS_ANOMALIA as Record<string, string | undefined>)[codigo];
  return conocida ?? 'Observación registrada por el servidor';
}

export interface PuntoRuta {
  tagHashes?: readonly string[];
  id: string;
  name: string;
  position: number;
  /** Al escanearlo, el servidor cierra la ronda. Llega en `GET /guard/home`. */
  isClosingPoint?: boolean;
  /**
   * `acceso_critico` = puerta, portería o acceso. Es el punto donde además de
   * marcar hay que fotografiar el estado de la puerta. Llega en `GET /guard/home`.
   */
  kind?: CheckpointKind;
  /** Override tri-estado del punto: `true`/`false` pisan la regla, `null` hereda. */
  requiresPhoto?: boolean | null;
  /** Coordenadas para el visor de ruta (#76). `null`/ausente = punto sin ubicar. */
  latitude?: number | null;
  longitude?: number | null;
  /**
   * Primer escaneo aceptado por el SERVIDOR para este punto en esta ronda;
   * `null`/ausente = el servidor no tiene ninguno. Llega en `GET /guard/home`
   * y es la mitad que le faltaba a la reconciliación: sin ella, el teléfono
   * era la única memoria de la ronda.
   */
  scannedAt?: string | null;
  scanAnomalies?: readonly string[] | null;
  gpsScanId?: string | null;
}

/**
 * Lo que hace falta, además del punto, para saber si toca fotografiar. Llega
 * resuelto por la API en `GET /guard/home` (`photoPolicy`): el horario hábil se
 * calcula en la zona del RECINTO y con sus feriados, cosa que el teléfono no
 * puede hacer solo.
 */
export interface PoliticaFoto {
  withinBusinessHours: boolean;
  /** Instante en que la API evaluó el horario. Una ronda larga lo puede cruzar. */
  evaluatedAt?: string;
  rules: Pick<PatrolRules, 'photoRequiredOutsideHours' | 'photoRequiredOnCritical'>;
}

/**
 * ¿Este punto exige foto? La decisión NO se reimplementa acá: se delega en
 * `isPhotoRequired()` de `@sentrycore/shared`, que es la misma función que corre en
 * el servidor. Esto solo adapta la forma del punto que manda la API.
 *
 * Sin `politica` —API vieja frente a un portal nuevo— se asume horario hábil.
 * Así siguen pidiendo foto los accesos críticos y los puntos con override, que
 * es el mínimo que promete el producto, en vez de pedirla en los 40 puntos de
 * la ronda y hacer que el guardia deje de creerle a la pantalla.
 */
export function puntoExigeFoto(punto: PuntoRuta, politica?: PoliticaFoto): boolean {
  return isPhotoRequired({
    checkpoint: {
      kind: punto.kind ?? 'normal',
      requiresPhoto: punto.requiresPhoto ?? null,
    },
    withinBusinessHours: politica?.withinBusinessHours ?? true,
    rules: politica?.rules ?? DEFAULT_PATROL_RULES,
  });
}

export type EstadoPunto = 'pendiente' | 'escaneado' | 'con_anomalia';

export interface RegistroPunto {
  estado: EstadoPunto;
  /** `false` = el escaneo está en la cola y el servidor todavía no lo vio. */
  confirmado: boolean;
  anomalias: string[];
  scannedAt: string;
  clientScanId: string;
  /**
   * Cómo se marcó el punto (#227). Opcional porque las rondas a medias que ya
   * están guardadas en el teléfono se escribieron sin este campo: ahí queda
   * `undefined` y la pantalla NO inventa un método. Decir "NFC" sin saberlo
   * sería exactamente lo que este campo existe para evitar — que un escaneo por
   * QR, que es evidencia más débil, pase por uno de etiqueta.
   */
  metodo?: MetodoEscaneo;
  /**
   * Si al escanear este punto tocaba fotografiar. Se congela con el registro: la
   * deuda de evidencia es del momento en que el guardia estuvo ahí, y no puede
   * desaparecer sola porque más tarde el recinto abriera.
   */
  fotoRequerida?: boolean;
  /** `true` recién cuando el servidor recibió la foto de ESTE escaneo. */
  fotoSubida?: boolean;
  /** Id del escaneo en el servidor. Sin él la foto no tiene dónde colgarse. */
  scanId?: string;
  /** Identifica la primera lectura del servidor solo para contrastar el GPS tras una recarga. */
  gpsScanId?: string;
}

/**
 * Puntos ya escaneados que debían foto y todavía no la tienen arriba. Es la
 * deuda de evidencia del turno: se muestra en la lista y en el resumen, porque
 * una foto obligatoria que nadie reclama es lo mismo que no exigirla.
 */
export function puntosSinFoto(
  puntos: readonly PuntoRuta[],
  registros: EstadoRonda['puntos'],
): PuntoRuta[] {
  return puntos.filter((punto) => {
    const registro = registros[punto.id];
    return registro !== undefined && registro.fotoRequerida === true && !registro.fotoSubida;
  });
}

export interface NovedadLocal {
  clientEventId: string;
  criticidad: Criticidad;
  texto?: string;
  reportadaAt: string;
  confirmada: boolean;
  /** El servidor dice si había a quién avisar. `false` con criticidad alta importa. */
  notificada: boolean;
  conFoto: boolean;
  fotoSubida: boolean;
}

export interface CierreRonda {
  cerradaAt: string;
  scanned: number;
  expected: number;
  /** Ids de los puntos que quedaron sin escanear. */
  faltantes: string[];
  /** Solo cuando lo calculó el servidor: el porcentaje no se estima en el teléfono. */
  pct?: number;
  alertaEnviada: boolean;
  confirmado: boolean;
  /** Escaneo que cerró la ronda. Es lo que permite confirmar el cierre al sincronizar. */
  clientScanId?: string;
}

export interface EstadoRonda {
  patrolId: string;
  puntos: Record<string, RegistroPunto>;
  /** Marcas offline que esperan su veredicto aunque el servidor ya confirmó ese punto con otra etiqueta. */
  puntosDesplazados?: Record<string, {
    checkpointId: string;
    registro: RegistroPunto;
    /** Otro escaneo directo que la API identificó como repetición de este punto. */
    repetidoPor?: string;
  }>;
  /** Punto que mostraba el teléfono antes de identificar una etiqueta de otro punto. */
  origenesCorregidos?: Record<string, string>;
  novedades: NovedadLocal[];
  cierre?: CierreRonda;
}

export function estadoInicial(patrolId: string): EstadoRonda {
  return { patrolId, puntos: {}, novedades: [] };
}

export function cargarEstadoRonda(patrolId: string): EstadoRonda {
  const guardado = leerJson<EstadoRonda | null>(`${CLAVE_RONDA}:${patrolId}`, null);
  return guardado && guardado.patrolId === patrolId ? guardado : estadoInicial(patrolId);
}

export function guardarEstadoRonda(estado: EstadoRonda): void {
  escribirJson(`${CLAVE_RONDA}:${estado.patrolId}`, estado);
}

/** Una respuesta antigua puede omitir marcas que otro acuse de esa lectura ya confirmó. */
function conAlertas(
  registro: RegistroPunto,
  alertas?: readonly string[] | null,
  scannedAt?: string,
): RegistroPunto {
  if (!alertas?.length) return registro;
  // La API puede devolver otro huso horario. Un segundo escaneo del mismo punto es otra evidencia.
  if (scannedAt !== undefined && Date.parse(scannedAt) !== Date.parse(registro.scannedAt)) return registro;
  return { ...registro, estado: 'con_anomalia', anomalias: [...new Set([...registro.anomalias, ...alertas])] };
}

function lecturaDeInicio(punto: PuntoRuta, scannedAt: string, local?: RegistroPunto): RegistroPunto {
  // El id sintético nunca colisiona con un UUID ni recibe la foto de una marca en cola.
  const registro: RegistroPunto = local ?? {
    estado: 'escaneado', confirmado: true, anomalias: [], scannedAt,
    clientScanId: `desde-servidor:${punto.id}`,
  };
  const revisado = conAlertas(registro, punto.scanAnomalies, scannedAt);
  return punto.gpsScanId && !registro.scanId && Date.parse(registro.scannedAt) === Date.parse(scannedAt)
    ? { ...revisado, gpsScanId: punto.gpsScanId } : revisado;
}

/** La copia puede completar el estado local, pero nunca invalidar trabajo posterior o desplazar la cola. */
export function recuperarEstadoSinConexion(estado: EstadoRonda, copia: readonly PuntoRuta[]): EstadoRonda {
  const puntos = { ...estado.puntos };
  for (const punto of copia) {
    const local = puntos[punto.id];
    if (!punto.scannedAt || (local && !local.confirmado)) continue;
    puntos[punto.id] = lecturaDeInicio(punto, punto.scannedAt, local);
  }
  return { ...estado, puntos };
}

/**
 * Cruza lo que recuerda el TELÉFONO con lo que confirma el SERVIDOR.
 *
 * Antes de esto, "lo que quedó en el teléfono manda" era la regla completa —
 * obligada, porque `GET /guard/home` traía `completedCheckpointCount: 0`
 * escrito a mano y no decía qué puntos estaban escaneados. Las consecuencias se
 * vieron en un teléfono real: un avance fantasma que sobrevivía a reinstalar la
 * app ("PUNTO 2 DE 2" saliendo de un login fresco), y el caso inverso, peor: un
 * escaneo perdido quedaba como hecho PARA SIEMPRE y el guardia no podía volver
 * a marcarlo.
 *
 * La regla ahora, por punto:
 *
 *   servidor lo tiene       →  confirmado. Se conserva el registro local
 *                              si ya fue confirmado. Una marca provisional
 *                              sigue esperando su veredicto por ID de cliente.
 *
 *   teléfono lo reclama     →  se mantiene SOLO si está en cola (confirmado:
 *   y servidor no           →  false): sin señal el teléfono es la única
 *                              memoria, y borrarle la cola es perder la ronda.
 *                              Pero un registro que DICE confirmado y no está
 *                              en el servidor es un fantasma: vuelve a
 *                              pendiente, que es la verdad.
 *
 * El cierre local sigue la misma lógica: si el servidor sirve esta ronda como
 * abierta, un cierre local "confirmado" es de una sesión anterior y se
 * descarta; uno en cola se respeta.
 */
export function reconciliarConServidor(
  estado: EstadoRonda,
  puntosDelServidor: readonly PuntoRuta[],
  politicaFoto?: PoliticaFoto,
  mismaPantalla = false,
): EstadoRonda {
  const puntos: Record<string, RegistroPunto> = {};
  const desplazados = { ...estado.puntosDesplazados };

  for (const punto of puntosDelServidor) {
    const local = estado.puntos[punto.id];
    if (punto.scannedAt) {
      if (local && !local.confirmado) {
        desplazados[local.clientScanId] = { checkpointId: punto.id, registro: local };
      }
      const registro = lecturaDeInicio(punto, punto.scannedAt, local?.confirmado ? local : undefined);
      puntos[punto.id] = registro.scanId && registro.fotoRequerida === undefined
        ? { ...registro, fotoRequerida: puntoExigeFoto(punto, politicaFoto) }
        : registro;
    } else if (local && (!local.confirmado || mismaPantalla)) {
      // La primera carga depuró los fantasmas. Después, una respuesta iniciada
      // antes del POST no puede deshacer lo que ya confirmó la API en esta ronda.
      puntos[punto.id] = local;
    }
    // local?.confirmado sin respaldo del servidor: fantasma. No se copia.
  }

  const resultado: EstadoRonda = {
    ...estado, puntos,
    ...(Object.keys(desplazados).length ? { puntosDesplazados: desplazados } : {}),
  };
  if (resultado.cierre?.confirmado && !mismaPantalla) {
    // El servidor sirve esta ronda como ABIERTA: un cierre local "confirmado"
    // es de una sesión anterior. Uno en cola (confirmado: false) se respeta.
    delete resultado.cierre;
  }
  return resultado;
}

/**
 * Se llama solo cuando la ronda cerró Y todo lo suyo está confirmado en el
 * servidor. Antes de eso, borrar es perder el trabajo del guardia.
 */
export function olvidarEstadoRonda(patrolId: string): void {
  borrarClave(`${CLAVE_RONDA}:${patrolId}`);
}

/** El reenvío del mismo UUID tiene replay=true y alreadyScanned=false. */
export function registroRepetido(
  anterior: RegistroPunto | undefined, clientScanId: string, yaMarcado?: boolean,
): RegistroPunto | undefined {
  return anterior?.confirmado && anterior.scanId && (yaMarcado || anterior.clientScanId === clientScanId)
    ? anterior : undefined;
}

export function registrarEscaneo(
  estado: EstadoRonda,
  entrada: {
    checkpointId: string;
    clientScanId: string;
    anomalias: readonly string[];
    confirmado: boolean;
    scannedAt: string;
    metodo: MetodoEscaneo;
    /** Si este punto exigía foto. Queda escrito con el registro. */
    fotoRequerida?: boolean;
    /** Id del escaneo en el servidor, cuando el escaneo se pudo mandar. */
    scanId?: string;
    yaMarcado?: boolean;
  },
): EstadoRonda {
  const anterior = estado.puntos[entrada.checkpointId];
  if ((!entrada.confirmado && anterior) || registroRepetido(anterior, entrada.clientScanId, entrada.yaMarcado)) {
    return estado;
  }
  return {
    ...estado,
    ...(anterior && !anterior.confirmado && anterior.clientScanId !== entrada.clientScanId ? {
      puntosDesplazados: {
        ...estado.puntosDesplazados,
        [anterior.clientScanId]: {
          checkpointId: entrada.checkpointId, registro: anterior,
          ...(entrada.yaMarcado ? { repetidoPor: entrada.clientScanId } : {}),
        },
      },
    } : {}),
    puntos: {
      ...estado.puntos,
      [entrada.checkpointId]: {
        estado: entrada.anomalias.length ? 'con_anomalia' : 'escaneado',
        confirmado: entrada.confirmado,
        anomalias: [...entrada.anomalias],
        scannedAt: entrada.scannedAt,
        clientScanId: entrada.clientScanId,
        metodo: entrada.metodo,
        ...(entrada.fotoRequerida === undefined ? {} : { fotoRequerida: entrada.fotoRequerida }),
        ...(entrada.scanId ? { scanId: entrada.scanId } : {}),
        fotoSubida: false,
      },
    },
  };
}

/** Cuantos puntos de la ronda se marcaron con el respaldo por QR (#227). */
export function puntosPorQr(estado: EstadoRonda): number {
  return Object.values(estado.puntos).filter((punto) => punto.metodo === 'qr').length;
}

/**
 * La foto del punto llegó al servidor (o no). Se busca por `clientScanId` y no
 * por el punto porque quien avisa es la cola de sincronización, que solo conoce
 * el id de cliente de la operación.
 */
export function marcarFotoPuntoSubida(
  estado: EstadoRonda,
  clientScanId: string,
  subida: boolean,
): EstadoRonda {
  const desplazado = estado.puntosDesplazados?.[clientScanId];
  if (desplazado && subida) {
    return { ...estado, puntosDesplazados: {
      ...estado.puntosDesplazados,
      [clientScanId]: { ...desplazado, registro: { ...desplazado.registro, fotoSubida: true } },
    } };
  }
  const puntos = { ...estado.puntos };
  for (const [checkpointId, registro] of Object.entries(puntos)) {
    if (registro.clientScanId !== clientScanId || registro.fotoSubida) continue;
    puntos[checkpointId] = { ...registro, fotoSubida: subida };
  }
  return { ...estado, puntos };
}

export function registrarCierre(estado: EstadoRonda, cierre: CierreRonda): EstadoRonda {
  return { ...estado, cierre };
}

export function registrarNovedad(estado: EstadoRonda, novedad: NovedadLocal): EstadoRonda {
  return { ...estado, novedades: [novedad, ...estado.novedades] };
}

export function marcarFotoSubida(
  estado: EstadoRonda,
  clientEventId: string,
  subida: boolean,
): EstadoRonda {
  return {
    ...estado,
    novedades: estado.novedades.map((novedad) =>
      novedad.clientEventId === clientEventId ? { ...novedad, fotoSubida: subida } : novedad,
    ),
  };
}

/**
 * Reconcilia lo provisional con lo que dijo el servidor al sincronizar.
 *
 * `aplicado` y `duplicado` confirman igual: el reenvío de la cola es idempotente
 * y "ya estaba" es tan bueno como "recién entró". `rechazado` devuelve el punto
 * a pendiente — el motivo lo muestra la barra de conexión, no se pierde.
 */
export function aplicarVeredictos(
  estado: EstadoRonda,
  veredictos: readonly VeredictoSync[],
  exigeFoto?: (checkpointId: string) => boolean | undefined,
): EstadoRonda {
  const puntos = { ...estado.puntos };
  const desplazados = { ...estado.puntosDesplazados };
  const porCliente = new Map(Object.entries(puntos)
    .map(([checkpointId, registro]) => [registro.clientScanId, { checkpointId, registro }]));
  for (const [id, entrada] of Object.entries(desplazados)) porCliente.set(id, entrada);
  const porVeredicto = new Map(veredictos.map(veredicto => [veredicto.clientId, veredicto]));
  const origenesCorregidos = { ...estado.origenesCorregidos };
  let cierre = estado.cierre;
  let acuseDePunto = false;
  let cierreConfirmado = false;

  for (const veredicto of veredictos) {
    if (veredicto.lectura && veredicto.lectura.patrolId !== estado.patrolId) continue;
    const confirmado = veredicto.status !== 'rechazado';
    let entrada = porCliente.get(veredicto.clientId);
    // Puede faltar la marca provisional si no se pudo identificar la etiqueta
    // sin señal, o si la pantalla se cerró tras guardar la cola. El destino
    // viene del acuse y el método y la hora, de la operación de ESTA ronda.
    if (!entrada && confirmado && veredicto.lectura && veredicto.serverId && veredicto.checkpointId) {
      entrada = {
        checkpointId: veredicto.checkpointId,
        registro: {
          estado: 'escaneado', confirmado: false, anomalias: [],
          clientScanId: veredicto.clientId, metodo: veredicto.lectura.metodo,
          scannedAt: veredicto.lectura.scannedAt, fotoRequerida: exigeFoto?.(veredicto.checkpointId),
        },
      };
    }
    const movido = entrada && veredicto.checkpointId && entrada.checkpointId !== veredicto.checkpointId;
    if (entrada?.registro.confirmado && confirmado && !movido && veredicto.serverId) {
      // Otro acuse de este mismo lote pudo restituir la primera lectura del punto.
      const vigente = puntos[entrada.checkpointId];
      if (vigente?.clientScanId === veredicto.clientId && vigente.scanId === veredicto.serverId) {
        puntos[entrada.checkpointId] = conAlertas(vigente, veredicto.anomalies, veredicto.lectura?.scannedAt);
      }
    }
    if (entrada && !entrada.registro.confirmado) {
      const { checkpointId, registro } = entrada;
      const destino = veredicto.checkpointId ?? checkpointId;
      if (confirmado && movido) origenesCorregidos[veredicto.clientId] = checkpointId;
      if (puntos[checkpointId]?.clientScanId === veredicto.clientId) delete puntos[checkpointId];
      const repetidoPor = desplazados[veredicto.clientId]?.repetidoPor;
      delete desplazados[veredicto.clientId];
      const ocupado = puntos[destino];
      const primeraMarca = !movido && repetidoPor && ocupado?.clientScanId === repetidoPor && !ocupado.fotoSubida;
      const sintetico = ocupado?.clientScanId === `desde-servidor:${destino}`;
      if (confirmado && (!ocupado?.confirmado || sintetico || primeraMarca)) {
        if (ocupado && !ocupado.confirmado) {
          desplazados[ocupado.clientScanId] = { checkpointId: destino, registro: ocupado };
        }
        const conAcuse = conAlertas({
          ...registro,
          confirmado: true,
          ...(veredicto.serverId ? { scanId: veredicto.serverId } : {}),
          ...(movido ? {
            fotoRequerida: exigeFoto?.(destino), fotoSubida: undefined,
          } : {}),
        }, veredicto.anomalies, veredicto.lectura?.scannedAt);
        puntos[destino] = sintetico ? conAlertas(conAcuse, ocupado.anomalias, ocupado.scannedAt) : conAcuse;
      }
    }
    if (entrada || cierre?.clientScanId === veredicto.clientId) {
      acuseDePunto = true;
      // El último punto que llega al servidor puede ser distinto del último
      // punto leído. En versiones sin patrolClosed se conserva el criterio anterior.
      if (confirmado && (veredicto.patrolClosed === true ||
          (veredicto.patrolClosed === undefined && !movido && cierre?.clientScanId === veredicto.clientId))) {
        cierreConfirmado = true;
      }
    }
  }
  if (cierre && !cierre.confirmado && acuseDePunto) {
    const enCola = Object.values(puntos).some(p => !p.confirmado) || Object.keys(desplazados).length > 0;
    if (cierreConfirmado) cierre = { ...cierre, confirmado: true };
    else if (!enCola || Object.keys(puntos).length < cierre.scanned) cierre = undefined;
  }

  const novedades = estado.novedades.map(novedad => {
    const veredicto = porVeredicto.get(novedad.clientEventId);
    return veredicto ? { ...novedad, confirmada: veredicto.status !== 'rechazado' } : novedad;
  });
  return {
    patrolId: estado.patrolId, puntos, novedades,
    ...(Object.keys(desplazados).length ? { puntosDesplazados: desplazados } : {}),
    ...(Object.keys(origenesCorregidos).length ? { origenesCorregidos } : {}),
    ...(cierre ? { cierre } : {}),
  };
}

/**
 * El punto al que el guardia tiene que ir ahora: el primero sin escanear que no
 * haya dejado para después.
 *
 * Reportado en terreno: el punto 6 está al fondo de un pasillo sin salida —se
 * entra derecho y se sale haciendo una U— y si ahí falla el escaneo, la
 * pantalla se queda pidiendo el 6. El guardia ya caminó de vuelta: para
 * obedecerla tiene que rehacer el pasillo entero, y si vuelve a fallar, otra
 * vez.
 *
 * Los saltados NO se pierden: cuando ya no queda ningún otro pendiente, vuelven
 * a salir. Sacarlos de la lista sería peor que el problema que arregla —la
 * ronda terminaría "completa" con un punto que nadie pisó—.
 */
export function siguientePunto(
  puntos: readonly PuntoRuta[],
  registros: EstadoRonda['puntos'],
  saltados: readonly string[] = [],
): PuntoRuta | undefined {
  const pendientes = [...puntos]
    .sort((a, b) => a.position - b.position)
    .filter((punto) => registros[punto.id] === undefined);
  return pendientes.find((punto) => !saltados.includes(punto.id)) ?? pendientes[0];
}

/**
 * Si dejar este punto para después tiene sentido: solo cuando hay OTRO punto
 * pendiente al que ir. Ofrecerlo en el último no ayuda a nadie —no hay a dónde
 * seguir— y dejaría al guardia creyendo que la ronda se puede cerrar sola.
 */
export function sePuedeSaltar(
  puntos: readonly PuntoRuta[],
  registros: EstadoRonda['puntos'],
  saltados: readonly string[],
  punto: PuntoRuta | undefined,
): boolean {
  if (punto === undefined) return false;
  return puntos.some(
    (otro) =>
      otro.id !== punto.id && registros[otro.id] === undefined && !saltados.includes(otro.id),
  );
}

export function puntosFaltantes(
  puntos: readonly PuntoRuta[],
  registros: EstadoRonda['puntos'],
): PuntoRuta[] {
  return puntos.filter((punto) => registros[punto.id] === undefined);
}

/**
 * Trabajo que todavía no llegó al servidor.
 *
 * NO incluye la foto obligatoria que el guardia nunca llegó a tomar: eso es una
 * deuda de evidencia, no algo esperando en la cola, y contarlo acá dejaba el
 * turno sin poder cerrarse nunca. Las fotos tomadas y sin subir sí se cuentan,
 * pero desde el almacén persistente (`contarPendientes`), que es donde están.
 * La deuda se muestra aparte, con `puntosSinFoto()`.
 */
export function hayPendientesDeSubir(estado: EstadoRonda): boolean {
  const puntosPendientes = Object.values(estado.puntos).some((punto) => !punto.confirmado);
  const novedadesPendientes = estado.novedades.some((novedad) => !novedad.confirmada);
  return puntosPendientes || novedadesPendientes || Object.keys(estado.puntosDesplazados ?? {}).length > 0;
}

export const ETIQUETAS_CRITICIDAD: Record<Criticidad, string> = {
  info: 'Informativa',
  baja: 'Baja',
  media: 'Media',
  alta: 'Alta',
  panico: 'PÁNICO',
};

/** A confirmed server close survives an Android/WebView restart until evidence is reviewed. */
export function restaurarCierreServidor(estado: EstadoRonda, puntos: readonly PuntoRuta[],
  cierre: { status: string; closedAt?: string | null; compliancePct?: number | null }): EstadoRonda {
  if (!['completada','incompleta','vencida'].includes(cierre.status)) return estado;
  const faltantes=puntosFaltantes(puntos,estado.puntos);
  return registrarCierre(estado,{cerradaAt:cierre.closedAt??estado.cierre?.cerradaAt??new Date().toISOString(),
    scanned:puntos.length-faltantes.length,expected:puntos.length,faltantes: faltantes.map(p=>p.id),
    ...(cierre.compliancePct==null?{}:{pct:cierre.compliancePct}),alertaEnviada:false,confirmado:true});
}
