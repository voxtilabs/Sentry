'use client';

import { useCallback, useEffect, useState } from 'react';

import { observarConexion } from './guard-connectivity';
import type {
  EstadoConexionPayload,
  PuntoDeTrazaPayload,
  ResultadoEscaneoPayload,
  ResultadoEscaneoQrPayload,
  RutaOfflinePayload,
  Permiso,
  ResultadoPermisoPayload,
} from '../_lib/bridge/protocol';
import { equipoDeRonda } from './guard-scan-trace';
import { conectarLector } from './guard-conexion-lector';
import { crearClientePuente } from '../_lib/bridge/web-client';
import {
  EVENTO_CONSENTIMIENTO_ACEPTADO,
  reportarPermisoUbicacion,
  permisoPermiteUbicacion,
} from './guard-permiso-ubicacion';

export { ErrorEscaneoPortal } from '../_lib/bridge/web-client';
export type {
  ResultadoEscaneoPayload,
  ResultadoEscaneoQrPayload,
} from '../_lib/bridge/protocol';

/**
 * El puente nativo visto desde React (#91, #94).
 *
 * La Web NFC API no está expuesta dentro del WebView: el escaneo lo hace el
 * shell nativo y viaja por `postMessage`. Este hook no inventa mensajes, usa el
 * cliente del contrato (`_lib/bridge/web-client.ts`, copia literal de
 * `apps/mobile/src/bridge/`).
 *
 * Que no haya puente NO es un error: el mismo portal se abre en el navegador de
 * escritorio del supervisor. Ahí simplemente no se puede escanear, y la pantalla
 * lo dice sin pintar una falla.
 */

const SIN_PUENTE =
  'Esta pantalla escanea solo desde la app SentryCore instalada en el teléfono.';
const NFC_APAGADO = 'El NFC está apagado. Actívalo en los ajustes del teléfono para escanear.';
const VERIFICANDO_NFC = 'Estamos verificando el lector NFC del teléfono.';
const SIN_RESPUESTA =
  'El teléfono no respondió. Ve a la pantalla de inicio y vuelve a SentryCore para reintentar.';

// Android acota a tres segundos cada paso del saludo (inicio, soporte y estado).
const PLAZO_SALUDO_MS = 10_000;
const REINTENTOS_SALUDO_MS = [2_000, 8_000];

function puenteInyectado() {
  return (window as Window & { __sentrycorePuente?: { reconsultaNfcSegura?: boolean } }).__sentrycorePuente;
}

/**
 * Solo cuando el permiso quedó negado EN FIRME (el sistema ya no vuelve a
 * preguntar): la única salida es Ajustes. Para el resto de los casos el diálogo
 * del sistema se abre solo en el ingreso y no hace falta decir nada.
 */
const AJUSTES_UBICACION =
  'Tu ubicación está desactivada para esta app. Actívala en los ajustes del teléfono ' +
  '(Aplicaciones → SentryCore → Permisos → Ubicación) para que tu recorrido se registre.';

/**
 * POST /geo/permission con la sesión del guardia (#275). Lanza si no es 2xx
 * para que `reportarPermisoUbicacion` lo cuente como reporte rechazado.
 */
async function reportarPermisoAlServidor(
  apiUrl: string,
  status: 'concedido' | 'solo_primer_plano' | 'denegado' | 'no_disponible',
  deviceInfo: string,
): Promise<void> {
  const respuesta = await fetch(`${apiUrl}/geo/permission`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ status, deviceInfo }),
  });
  if (!respuesta.ok) {
    throw new Error(`HTTP ${respuesta.status}`);
  }
}

/**
 * ¿El guardia ya tiene un consentimiento ACTIVO? Es la divulgación destacada
 * que Google Play exige ANTES de abrir el diálogo del sistema de ubicación.
 * `consent.granted` en `/geo/policy` = hay una fila de consentimiento no
 * revocada (`gps_consents.revoked_at IS NULL`).
 *
 * Falla cerrado: ante cualquier duda devuelve `false` y NO se pide el permiso.
 */
async function consentimientoActivo(apiUrl: string): Promise<boolean> {
  try {
    const respuesta = await fetch(`${apiUrl}/geo/policy`, { credentials: 'include' });
    if (!respuesta.ok) return false;
    const politica = (await respuesta.json()) as { consent?: { granted?: boolean } };
    return politica.consent?.granted === true;
  } catch {
    return false;
  }
}

/**
 * MINOR del protocolo que trajo `qr.scan.start` (#226). Pedirlo a un shell
 * anterior no da error: el shell descarta el mensaje por tipo desconocido y el
 * portal se queda esperando hasta el timeout, con la ronda detenida. Por eso el
 * respaldo por QR solo se ofrece cuando el `ready` anuncia este minor.
 */
const MINOR_CON_QR = 4;

/** MINOR que trajo la familia `track.*` (traza en vivo, #280). */
const MINOR_CON_TRAZA = 5;

export type FasePuente = 'conectando' | 'sin-puente' | 'listo' | 'incompatible';

export interface PuenteGuardia {
  consultarVehiculoPublico: ReturnType<typeof crearClientePuente>['consultarVehiculoPublico'];
  cancelarConsultaPublica: () => void;
  soportaVisitas: boolean;
  escanearOcr: ReturnType<typeof crearClientePuente>['escanearOcr'];
  cancelarOcr: () => void;
  encolarSync: ReturnType<typeof crearClientePuente>['encolarSync'];
  sincronizarCola: ReturnType<typeof crearClientePuente>['sincronizarCola'];
  fase: FasePuente;
  /** `true` solo cuando el shell saludó y el equipo tiene antena. */
  puedeEscanear: boolean;
  /**
   * `true` cuando el shell sabe leer QR y el equipo tiene camara (#227). Es
   * capacidad del TELEFONO: si la empresa permite o no el respaldo lo decide la
   * regla `allowQrFallback`, y eso lo cruza `guard-escaneo-modelo.ts`.
   */
  puedeEscanearQr: boolean;
  /** El equipo no trae antena NFC. Sin QR, este guardia no puede marcar puntos. */
  sinAntenaNfc: boolean;
  /** Texto listo para mostrar. En 'incompatible' lo redacta el shell, no el portal. */
  aviso?: string;
  /**
   * Aviso de UBICACIÓN, solo cuando el permiso quedó negado en firme y hay que
   * ir a Ajustes. Aparte de `aviso` (que es del escaneo NFC) porque son dos
   * problemas distintos y el guardia puede tener los dos a la vez.
   */
  avisoUbicacion?: string;
  /**
   * Hay que mostrar la divulgacion de ubicacion ANTES de que Android pida el
   * permiso. La pantalla que monte el puente tiene que renderizar
   * `DivulgacionUbicacion` cuando esto es `true`: sin eso el permiso no se
   * pide nunca, que es preferible a pedirlo sin aviso previo (Play rechaza la
   * app por eso, no por no pedirlo).
   */
  divulgacionPendiente: boolean;
  /** La persona leyo y continua: abre el dialogo del sistema. */
  continuarTrasDivulgacion: () => Promise<void>;
  /** La persona lo deja para despues. No se vuelve a abrir solo. */
  posponerDivulgacion: () => void;
  /**
   * Pide un permiso del sistema EN CONTEXTO. Cada pantalla pide el suyo en el
   * momento en que la persona entiende para que sirve: Android solo concede
   * dos negativas antes de dejar de mostrar el dialogo para siempre.
   */
  pedirPermiso: (permiso: Permiso, divulgacionMostrada: boolean) => Promise<ResultadoPermisoPayload>;
  conexion: EstadoConexionPayload;
  escanear: (titulo: string) => Promise<ResultadoEscaneoPayload>;
  escanearQr: (titulo: string) => Promise<ResultadoEscaneoQrPayload>;
  cancelarEscaneo: () => void;
  cancelarEscaneoQr: () => void;
  guardarRutaOffline: (ruta: RutaOfflinePayload) => Promise<boolean>;
  /**
   * Traza en vivo (#280). `soportaTraza` es capacidad del SHELL (minor >= 5):
   * con un shell viejo los metodos no hacen nada y no hay error — la traza
   * degrada en silencio, igual que el QR en su dia.
   */
  soportaTraza: boolean;
  iniciarTraza: (
    intervalSeconds: number,
    destino?: { patrolId: string; apiBaseUrl: string },
  ) => void;
  detenerTraza: () => void;
  alPuntoDeTraza: (fn: (punto: PuntoDeTrazaPayload) => void) => () => void;
  infoEquipo?: string;
  refrescarPermisoUbicacion: () => Promise<void>;
}

export function useGuardBridge(apiUrl?: string): PuenteGuardia {
  // `useState` y no `useMemo`: la identidad del cliente tiene que sobrevivir a
  // cualquier re-render, y useMemo no lo garantiza por contrato.
  const [cliente] = useState(crearClientePuente);
  const [fase, setFase] = useState<FasePuente>('conectando');
  const [aviso, setAviso] = useState<string>();
  const [puedeEscanear, setPuedeEscanear] = useState(false);
  const [puedeEscanearQr, setPuedeEscanearQr] = useState(false);
  const [soportaTraza, setSoportaTraza] = useState(false);
  const [soportaVisitas, setSoportaVisitas] = useState(false);
  const [sinAntenaNfc, setSinAntenaNfc] = useState(false);
  const [soportaRutaOffline, setSoportaRutaOffline] = useState(false);
  // Marca del EQUIPO (api de Android + version de la app), sin datos de la
  // persona. Doble uso: viaja como deviceInfo en el reporte del permiso de
  // ubicacion (#275) y su presencia le dice al efecto de abajo que el saludo
  // ya paso.
  const [infoEquipo, setInfoEquipo] = useState<string>();
  const [avisoUbicacion, setAvisoUbicacion] = useState<string>();
  /*
   * Hay que mostrar la divulgacion de ubicacion ANTES de que aparezca el
   * dialogo de Android. Se levanta cuando el permiso del sistema falta y el
   * consentimiento esta vigente; la pantalla la baja al responder.
   */
  const [divulgacionPendiente, setDivulgacionPendiente] = useState(false);
  // Valor fijo en el primer render: leer `navigator` acá rompería la hidratación.
  const [conexion, setConexion] = useState<EstadoConexionPayload>({
    enLinea: true,
    tipo: 'desconocida',
  });

  useEffect(() => {
    let cancelado = false;
    let listo = false;
    let esperandoPuente = false;
    let reintentos = 0;
    let temporizador: ReturnType<typeof setTimeout> | undefined;
    let ultimoReintento = -Infinity;

    // Al volver de Ajustes pueden llegar focus y visibilitychange juntos.
    // Reutilizar el cliente conserva las peticiones y los oyentes de la traza.
    const reconectar = () => {
      if (cancelado || !esperandoPuente || document.hidden || !puenteInyectado()) return;
      const ahora = performance.now();
      if (ahora - ultimoReintento < 1_000) return;
      ultimoReintento = ahora;
      clearTimeout(temporizador);
      void conectar();
    };
    window.addEventListener('sentrycore:puente:listo', reconectar);
    window.addEventListener('focus', reconectar);
    document.addEventListener('visibilitychange', reconectar);
    let registrarAlConectar: (() => void) | undefined;

    const bajaConexion = cliente.alCambiarConexion((estado) => {
      if (!cancelado) setConexion(estado);
    });

    async function conectar() {
      esperandoPuente = false;
      const saludar = () => cliente.conectar({ timeoutMs: PLAZO_SALUDO_MS });
      // Los shells anteriores dejan de atender comandos al recibir otro hello.
      // En ellos ambos intentos deben terminar antes de habilitar el QR.
      const estado = puenteInyectado()?.reconsultaNfcSegura === true
        ? await saludar().catch(() => undefined)
        : await conectarLector(saludar, () => !cancelado);
      if (cancelado) return;

      if (estado?.clase === 'incompatible') {
        setFase('incompatible');
        setAviso(estado.info.mensaje);
        return;
      }

      const seguro = puenteInyectado()?.reconsultaNfcSegura === true;
      esperandoPuente = !estado || estado.clase === 'sin-puente' ||
        (seguro && !estado.info.dispositivo.tieneNfc);
      // Al agotar los dos reintentos solo se consulta al volver a la app.
      const espera = esperandoPuente && seguro && estado?.clase !== 'sin-puente'
        ? REINTENTOS_SALUDO_MS[reintentos] : undefined;
      if (espera !== undefined) {
        reintentos++;
        temporizador = setTimeout(reconectar, espera);
      }
      // Mientras Android comprueba el lector, no afirmar que el equipo carece de antena.
      const verificando = espera === undefined ? undefined : VERIFICANDO_NFC;
      if (!estado || estado.clase === 'sin-puente') {
        if (listo) {
          setAviso(verificando);
        } else {
          setFase('sin-puente');
          setAviso(verificando ?? (estado ? SIN_PUENTE : SIN_RESPUESTA));
        }
        return;
      }

      // Con NFC apagado se deja intentar para que el shell informe cómo activarlo.
      // La reconsulta solo actualiza el lector. La firma y los permisos ya se iniciaron.
      const { dispositivo } = estado.info;
      setSinAntenaNfc(!dispositivo.tieneNfc);
      setPuedeEscanear(dispositivo.tieneNfc);
      setAviso(dispositivo.tieneNfc && !dispositivo.nfcActivado ? NFC_APAGADO : verificando);
      if (listo) return;
      listo = true;
      setFase('listo');
      setSoportaRutaOffline(estado.info.protocolo.minor >= 1);
      setSoportaVisitas(estado.info.protocolo.minor >= 6);
      equipoDeRonda(estado.info.app.version, dispositivo.nivelApiAndroid);

      // El QR, la firma y la traza también funcionan en teléfonos sin antena.
      setPuedeEscanearQr(estado.info.protocolo.minor >= MINOR_CON_QR && dispositivo.tieneCamara);
      setSoportaTraza(estado.info.protocolo.minor >= MINOR_CON_TRAZA);

      if (estado.info.protocolo.minor >= 3 && apiUrl && typeof window !== 'undefined') {
        const registrar = () => cliente.registrarFirma({
            apiUrl: new URL(apiUrl, window.location.origin).href.replace(/\/$/, ''),
            portalOrigin: window.location.origin,
          }).catch(() => undefined);
        // La firma se genera en el teléfono incluso en modo avión.
        if (navigator.onLine) void registrar();
        registrarAlConectar = registrar;
        window.addEventListener('online', registrar);
      }

      /*
       * El cable de #275: el servidor exige saber como quedo el permiso de
       * ubicacion del sistema ANTES de dejar iniciar la ronda, y no tiene forma
       * de averiguarlo solo. Aca solo se CONSULTA (permission.query, sin
       * dialogos) y se reporta lo que haya — concedido, denegado o no
       * disponible, todo es dato. El permission.request, que si puede abrir el
       * dialogo del sistema, vive en el efecto del consentimiento: el dialogo
       * de Android solo puede aparecer despues de la divulgacion destacada.
       *
       * Sin await y con fallo blando: un reporte caido no puede detener la
       * conexion del puente ni la ronda. La proxima carga lo reintenta.
       */
      const marcaEquipo =
        `android api ${dispositivo.nivelApiAndroid} · app ${estado.info.app.version}`;
      setInfoEquipo(marcaEquipo);
      if (apiUrl) {
        void (async () => {
          const reporte = await reportarPermisoUbicacion({
            consultar: (permiso) => cliente.consultarPermiso(permiso),
            consultarSegundoPlano: () => cliente.consultarPermiso('ubicacion-segundo-plano'),
            reportar: (estadoApi, deviceInfo) =>
              reportarPermisoAlServidor(apiUrl, estadoApi, deviceInfo),
            deviceInfo: marcaEquipo,
          });

          /*
           * EL DIALOGO DEL SISTEMA NO SE ABRE SOLO. NUNCA.
           *
           * Aqui habia un `pedirPermiso` directo al ingresar, con este
           * razonamiento: "si el consentimiento esta vigente, la divulgacion
           * destacada que Play exige ya se dio". Google rechazo la app por
           * exactamente eso (Inadequate Prominent Disclosure, 02-10-2026):
           *
           *   "The in-app Prominent Disclosure does not disclose the usage of
           *    accessed or collected Location data."
           *
           * El revisor entro con una cuenta que YA tenia el consentimiento
           * aceptado —la de demostracion que se le entrego— y lo primero que
           * vio al abrir fue el dialogo de Android pidiendo ubicacion, sin
           * ninguna pantalla delante explicando para que. Que el texto se haya
           * aceptado semanas antes, en otro telefono, no cuenta: la divulgacion
           * tiene que estar DELANTE del dialogo, cada vez que el dialogo va a
           * aparecer.
           *
           * Ahora solo se levanta una bandera. La pantalla muestra la
           * divulgacion y, si la persona continua, ESA pantalla pide el
           * permiso. El unico camino al dialogo del sistema pasa por un texto
           * que la persona acaba de leer.
           */
          if (cancelado || !reporte.hecho || permisoPermiteUbicacion(reporte.estado)) return;
          if (reporte.estado === 'no_disponible') return; // el equipo no tiene GPS
          if (!(await consentimientoActivo(apiUrl)) || cancelado) return;
          setDivulgacionPendiente(true);
        })();
      }
      const conectividad = await cliente.estadoConexion().catch(() => undefined);
      if (conectividad && !cancelado) setConexion(conectividad);
    }
    void conectar();

    return () => {
      cancelado = true;
      clearTimeout(temporizador);
      window.removeEventListener('sentrycore:puente:listo', reconectar);
      window.removeEventListener('focus', reconectar);
      document.removeEventListener('visibilitychange', reconectar);
      if (registrarAlConectar) window.removeEventListener('online', registrarAlConectar);
      bajaConexion();
      cliente.desconectar();
    };
  }, [apiUrl, cliente]);

  /*
   * La otra mitad de #275: cuando el guardia ACABA de aceptar el aviso de
   * geolocalización, ese es el único momento en que corresponde el
   * `permission.request` — la divulgación destacada que Google Play exige
   * antes del diálogo del sistema acaba de mostrarse y aceptarse. El flujo de
   * consentimiento lo anuncia con un evento del DOM para no acoplar tres capas
   * de componentes a un asunto de permisos.
   *
   * El resultado se reporta SIEMPRE, también "denegado": que un guardia no
   * comparta ubicación es un dato que el supervisor necesita, no un fallo.
   */
  useEffect(() => {
    if (fase !== 'listo' || !apiUrl || !infoEquipo || typeof window === 'undefined') {
      return undefined;
    }
    const alAceptarElAviso = () => {
      void (async () => {
        try {
          await cliente.pedirPermiso('ubicacion', true);
          await reportarPermisoUbicacion({
            consultar: (permiso) => cliente.consultarPermiso(permiso),
            consultarSegundoPlano: () => cliente.consultarPermiso('ubicacion-segundo-plano'),
            reportar: (estado, deviceInfo) => reportarPermisoAlServidor(apiUrl, estado, deviceInfo),
            deviceInfo: infoEquipo,
          });
        } catch {
          // Sin puente o reporte caído: la próxima carga de la pantalla lo
          // reintenta por la vía de la consulta. No hay nada útil que mostrar
          // encima de la confirmación del consentimiento.
        }
      })();
    };
    window.addEventListener(EVENTO_CONSENTIMIENTO_ACEPTADO, alAceptarElAviso);
    return () => window.removeEventListener(EVENTO_CONSENTIMIENTO_ACEPTADO, alAceptarElAviso);
  }, [fase, apiUrl, infoEquipo, cliente]);

  // Re-consultar permiso cuando el usuario regresa a la app desde Ajustes del sistema
  useEffect(() => {
    if (fase !== 'listo' || !apiUrl || !infoEquipo || typeof window === 'undefined') {
      return undefined;
    }
    const alVolverAlPrimerPlano = () => {
      if (document.visibilityState === 'hidden') return;
      void (async () => {
        const reporte = await reportarPermisoUbicacion({
          consultar: (permiso) => cliente.consultarPermiso(permiso),
          consultarSegundoPlano: () => cliente.consultarPermiso('ubicacion-segundo-plano'),
          reportar: (estadoApi, deviceInfo) =>
            reportarPermisoAlServidor(apiUrl, estadoApi, deviceInfo),
          deviceInfo: infoEquipo,
        });
        if (reporte.hecho && permisoPermiteUbicacion(reporte.estado)) {
          setAvisoUbicacion(undefined);
        }
      })();
    };

    window.addEventListener('visibilitychange', alVolverAlPrimerPlano);
    window.addEventListener('focus', alVolverAlPrimerPlano);
    return () => {
      window.removeEventListener('visibilitychange', alVolverAlPrimerPlano);
      window.removeEventListener('focus', alVolverAlPrimerPlano);
    };
  }, [fase, apiUrl, infoEquipo, cliente]);

  const refrescarPermisoUbicacion = useCallback(async () => {
    if (!apiUrl) return;
    const marca = infoEquipo ?? 'android app';
    if (fase === 'listo') {
      await reportarPermisoUbicacion({
        consultar: (permiso) => cliente.consultarPermiso(permiso),
        consultarSegundoPlano: () => cliente.consultarPermiso('ubicacion-segundo-plano'),
        reportar: (estadoApi, deviceInfo) =>
          reportarPermisoAlServidor(apiUrl, estadoApi, deviceInfo),
        deviceInfo: marca,
      }).catch(() => undefined);
    } else {
      await reportarPermisoAlServidor(apiUrl, 'concedido', 'web').catch(() => undefined);
    }
  }, [apiUrl, infoEquipo, fase, cliente]);

  // Sin shell nativo la conectividad la reporta el navegador. Con shell manda el
  // shell, que además avisa los cambios sin que se los pidan.
  useEffect(() => {
    if (fase === 'listo' || typeof window === 'undefined') return undefined;

    const leer = () => setConexion({ enLinea: navigator.onLine, tipo: 'desconocida' });
    leer();
    window.addEventListener('online', leer);
    window.addEventListener('offline', leer);
    return () => {
      window.removeEventListener('online', leer);
      window.removeEventListener('offline', leer);
    };
  }, [fase]);

  const [respondeApi, setRespondeApi] = useState(false);
  useEffect(() => observarConexion(apiUrl ?? '/api', conexion.enLinea, setRespondeApi), [apiUrl, conexion.enLinea]);

  const escanear = useCallback(
    (titulo: string) => cliente.escanearNfc({ titulo }),
    [cliente],
  );
  const escanearQr = useCallback(
    (titulo: string) => cliente.escanearQr({ titulo }),
    [cliente],
  );
  const cancelarEscaneo = useCallback(() => cliente.cancelarEscaneo(), [cliente]);
  const cancelarEscaneoQr = useCallback(() => cliente.cancelarEscaneoQr(), [cliente]);
  const guardarRutaOffline = useCallback(async (ruta: RutaOfflinePayload) => {
    if (!soportaRutaOffline) return false;
    await cliente.guardarRutaOffline(ruta);
    return true;
  }, [cliente, soportaRutaOffline]);

  /**
   * La persona leyo la divulgacion y continua: AHORA se abre el dialogo del
   * sistema. Es el unico lugar desde el que se pide el permiso de ubicacion al
   * ingresar, y por construccion siempre va precedido del texto.
   */
  const continuarTrasDivulgacion = useCallback(async () => {
    setDivulgacionPendiente(false);
    const pedido = await cliente.pedirPermiso('ubicacion', true).catch(() => undefined);
    if (!pedido) return;
    if (!pedido.puedeVolverAPedir && pedido.estado !== 'concedido') {
      setAvisoUbicacion(AJUSTES_UBICACION);
    }
    if (apiUrl) {
      await reportarPermisoUbicacion({
        consultar: (permiso) => cliente.consultarPermiso(permiso),
        consultarSegundoPlano: () => cliente.consultarPermiso('ubicacion-segundo-plano'),
        reportar: (estado, deviceInfo) => reportarPermisoAlServidor(apiUrl, estado, deviceInfo),
        deviceInfo: infoEquipo ?? 'desconocido',
      }).catch(() => undefined);
    }
  }, [apiUrl, cliente, infoEquipo]);

  /** La persona no quiere ahora. Se respeta y no se vuelve a abrir solo. */
  const posponerDivulgacion = useCallback(() => setDivulgacionPendiente(false), []);

  return {
    consultarVehiculoPublico: cliente.consultarVehiculoPublico,
    cancelarConsultaPublica: cliente.cancelarConsultaPublica,
    soportaVisitas,
    escanearOcr: cliente.escanearOcr,
    cancelarOcr: cliente.cancelarOcr,
    encolarSync: cliente.encolarSync,
    sincronizarCola: cliente.sincronizarCola,
    divulgacionPendiente,
    continuarTrasDivulgacion,
    posponerDivulgacion,
    fase,
    puedeEscanear,
    puedeEscanearQr,
    sinAntenaNfc,
    ...(aviso ? { aviso } : {}),
    ...(avisoUbicacion ? { avisoUbicacion } : {}),
    conexion: respondeApi && !conexion.enLinea ? { ...conexion, enLinea: true } : conexion,
    escanear,
    escanearQr,
    cancelarEscaneo,
    cancelarEscaneoQr,
    guardarRutaOffline,
    soportaTraza,
    infoEquipo,
    refrescarPermisoUbicacion,
    /*
     * Se expone para que cada pantalla pida SU permiso en el momento en que
     * la persona entiende para que sirve. Antes solo se pedia desde aca, lo
     * que empujaba a pedirlo todo al arrancar: la forma mas eficiente de
     * quemar los dos intentos que Android concede.
     */
    pedirPermiso: cliente.pedirPermiso,
    iniciarTraza: cliente.iniciarTraza,
    detenerTraza: cliente.detenerTraza,
    alPuntoDeTraza: cliente.alPuntoDeTraza,
  };
}
