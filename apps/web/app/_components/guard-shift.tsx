'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';

import { DivulgacionUbicacion } from './divulgacion-ubicacion';
import { hayConexion } from './guard-connectivity';
import { puntoDeEtiqueta } from './guard-etiquetas';
import { GuardCheckpointList, type FaseEscaneo } from './guard-checkpoint-list';
import {
  motivoQrInvalido,
  opcionesDeEscaneo,
  type MetodoEscaneo,
} from './guard-escaneo-modelo';
import { PanicoPanel } from './panico-panel';
import { prepareOfflineScreen, rememberOfflineRound } from './guard-offline-session';
import { SyncEstado } from './sync-estado';
import { GuardBookHistory } from './guard-book';
import { GuardBottomNav, volverAlInicio } from './guard-bottom-nav';
import { GuardEventForm } from './guard-event-form';
import {
  enviarEscaneo,
  enviarNovedad,
  iniciarAutoSync,
  pedirApi,
  suscribirVeredictos,
  type Criticidad,
  type PayloadNovedad,
} from './guard-outbox';
import { incidenciaRonda, pasoRonda } from './guard-scan-trace';
import { GuardTareasPunto } from './guard-tareas-punto';
import { useRecuperarTareasGuardadas } from './guard-tareas-recuperacion';
import { useTrazaEnVivo } from './use-guard-traza';
import { anuncioDeMarca, textoDeAnuncio, useGpsSinAviso, type AnuncioGuardia } from './guard-gps-context';
import { alConfirmarMarcas, anticiparFotosDeTarea, sincronizarTareasGuardadas } from './guard-tareas-flujo';
import {
  cargarEstadoTareas,
  cargarPlantillaTareas,
  estadoTareasInicial,
  guardarPlantillaTareas,
  itemsDeLaPlantilla,
  tareasDelPuntoPorResponder,
  tareaCubreFotoDelPunto,
  puntoConTareasParaRetomar,
  vistaConEvidenciaPendiente,
  type EstadoTareas,
  type ItemTarea,
  type PlantillaTareas,
} from './guard-tareas-modelo';
import {
  aplicarVeredictos,
  cargarEstadoRonda,
  CLAVE_SALTADOS,
  estadoInicial,
  guardarEstadoRonda,
  marcarFotoPuntoSubida,
  marcarFotoSubida,
  puntoExigeFoto,
  puntosFaltantes,
  reconciliarConServidor,
  recuperarEstadoSinConexion,
  restaurarCierreServidor,
  registrarCierre,
  registrarEscaneo,
  registrarNovedad,
  registroRepetido,
  sePuedeSaltar,
  siguientePunto,
  type CierreRonda,
  type EstadoRonda,
  type PoliticaFoto,
  type PuntoRuta,
} from './guard-shift-state';
import { GuardScanPhoto } from './guard-scan-photo';
import {
  efectoDelDesenlace,
  fotosDePuntoAdoptables,
  guardarYSubirFotoDePunto,
  nuevoRegistroIdsDeEscaneo,
  type FotoDePunto,
} from './guard-scan-photo-flow';
import { subirFotoPersistida } from './guard-evidence-upload';
import { GuardShiftSummary } from './guard-shift-summary';
import { cancelarCierreResumen, cerrarRondaManualmente } from './guard-round-finish';
import { contarFotosDeRonda, fotosDeRonda } from './guard-round-photos';
import { procesarFoto } from './guard-photo';
import {
  borrarFoto,
  clasificarPendientes,
  fijarServerId,
  guardarFoto,
  listarPendientes,
  type FotoPendiente,
} from './guard-photo-store';
import { escribirJson, leerJson, nuevoUuid } from './guard-storage';
import {
  ErrorEscaneoPortal,
  useGuardBridge,
  type ResultadoEscaneoPayload,
  type ResultadoEscaneoQrPayload,
} from './use-guard-bridge';

/**
 * La pantalla del guardia dentro del WebView (#91 a #94).
 *
 * Coordina las tres partes —ejecución guiada, novedades y cierre— y sostiene la
 * regla que las cruza: NADA depende de tener señal. Cada acción se manda al
 * servidor si se puede y se encola si no, y la barra de arriba dice siempre en
 * cuál de los dos estados está el trabajo del guardia.
 */

export interface GuardShiftData {
  hasAssignment: boolean;
  recoveryScope?: string;
  message?: string;
  shift?: { scheduledStartAt: string; scheduledEndAt: string };
  /** Presupuesto de la foto, resuelto por la API en la cascada del recinto. */
  photoBudget?: { targetBytes: number; maxBytes: number };
  /** Solo se ofrece QR con autorización explícita del dueño de plataforma. */
  qrFallbackEnabled?: boolean;
  /**
   * Horario hábil del recinto y las reglas de foto, para que la pantalla decida
   * sin señal con `isPhotoRequired()` de `@sentrycore/shared`. Ver guard-shift-state.
   */
  photoPolicy?: PoliticaFoto;
  patrol?: {
    id: string;
    status: string;
    closedAt?: string | null;
    compliancePct?: number | null;
    siteName: string;
    /** Zona horaria del RECINTO, que manda la API. Ver guard-photo.ts. */
    timezone?: string;
    routeName: string;
    /**
     * Recorrido libre (#231): sin puntos, asi que nada lo cierra solo. El
     * guardia lo termina desde esta pantalla, que es la que ve mientras anda.
     */
    isFreeRoam?: boolean;
    estimatedDurationMin: number;
    completedCheckpointCount: number;
    checkpoints: PuntoRuta[];
  };
  synchronization: { pendingItems: number };
}

const hora = new Intl.DateTimeFormat('es-CL', {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZone: 'America/Santiago',
});

/**
 * Sube la foto de una novedad desde el almacén persistente y, si el servidor la
 * recibe, la borra de ahí. Devuelve `undefined` cuando esa novedad no tenía foto.
 *
 * Las fotos ya no viven en memoria sino en IndexedDB (`guard-photo-store`, #70):
 * si el WebView se cierra antes de sincronizar, la foto no se pierde y se sube al
 * reabrir o al recuperar señal.
 */

function nombreDelPunto(nombre: string) {
  return /^punto\b/i.test(nombre.trim()) ? nombre : `Punto ${nombre}`;
}

export function GuardShift({ data, apiUrl, offlineSnapshot=false, initialBook=false }: { data: GuardShiftData; apiUrl: string; offlineSnapshot?:boolean; initialBook?: boolean }) {
  useEffect(() => {
    if (!offlineSnapshot) { rememberOfflineRound(data); prepareOfflineScreen(); }
  }, [data,offlineSnapshot]);
  useRecuperarTareasGuardadas(apiUrl, data.patrol?.id, data.recoveryScope);
  if (!data.hasAssignment || data.patrol === undefined || data.shift === undefined) {
    return <SinAsignacion apiUrl={apiUrl} mensaje={data.message} />;
  }
  return (
    <Ronda
      key={data.patrol.id}
      apiUrl={apiUrl}
      recoveryScope={data.recoveryScope}
      patrol={data.patrol}
      shift={data.shift}
      offlineSnapshot={offlineSnapshot}
      initialBook={initialBook}
      qrPermitido={data.qrFallbackEnabled === true}
      {...(data.photoBudget ? { presupuestoFoto: data.photoBudget } : {})}
      {...(data.photoPolicy ? { politicaFoto: data.photoPolicy } : {})}
    />
  );
}

function SinAsignacion({ apiUrl, mensaje }: { apiUrl: string; mensaje?: string }) {
  const puente = useGuardBridge(apiUrl);
  return (
    <>
      {puente.divulgacionPendiente ? (
        <DivulgacionUbicacion
          onContinuar={puente.continuarTrasDivulgacion}
          onPosponer={puente.posponerDivulgacion}
        />
      ) : null}
      <SyncEstado apiUrl={apiUrl} conexion={puente.conexion} />
      <section className="empty-assignment">
        <span className="empty-icon" aria-hidden="true">
          ✓
        </span>
        <h2>No tienes una ronda asignada</h2>
        <p>{mensaje ?? 'Cuando te asignen una ronda, aparecerá aquí automáticamente.'}</p>
      </section>
    </>
  );
}

type Vista = 'ronda' | 'novedad' | 'resumen';

function Ronda({
  patrol,
  shift,
  apiUrl,
  qrPermitido,
  recoveryScope,
  offlineSnapshot,
  presupuestoFoto,
  politicaFoto,
  initialBook,
}: {
  patrol: NonNullable<GuardShiftData['patrol']>;
  shift: NonNullable<GuardShiftData['shift']>;
  apiUrl: string;
  qrPermitido: boolean;
  recoveryScope?: string;
  offlineSnapshot: boolean;
  initialBook: boolean;
  presupuestoFoto?: GuardShiftData['photoBudget'];
  politicaFoto?: PoliticaFoto;
}) {
  const puente = useGuardBridge(apiUrl);
  const router = useRouter();
  const cierreServidorSolicitado = useRef(false);
  const [estado, setEstado] = useState<EstadoRonda>(() => estadoInicial(patrol.id));
  const rondaActual = useRef<EstadoRonda | null>(null);
  const escaneoEnCurso = useRef(false);
  const anuncioPendiente = useRef<{ clientId: string; texto: string } | null>(null);
  const [vista, setVista] = useState<Vista>(initialBook ? 'novedad' : 'ronda');
  const [bookRevision, setBookRevision] = useState(0);
  const [cerrandoLibre, setCerrandoLibre] = useState(false);
  const [confirmandoCierre, setConfirmandoCierre] = useState(false);
  const [pausando, setPausando] = useState(false);
  const enPausa = patrol.status === 'pausada';

  /**
   * Pausar y reanudar la ronda (#231).
   *
   * La pausa DETIENE el registro de la posicion: el servidor rechaza las
   * posiciones de una ronda que no esta en curso, asi que no depende de que el
   * telefono deje de mandarlas. Y queda constancia: el informe muestra cuanto
   * estuvo detenida y el supervisor la ve pausada en el monitoreo.
   */
  async function cambiarPausa(accion: 'pause' | 'resume') {
    setPausando(true);
    setErrorLibre(undefined);
    try {
      const respuesta = await pedirApi(apiUrl, `/guard/patrols/${patrol.id}/${accion}`, {
        method: 'POST',
        signal: AbortSignal.timeout(15_000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      if (!respuesta.ok) {
        const datos = (await respuesta.json().catch(() => null)) as { message?: string } | null;
        throw new Error(datos?.message ?? 'No pudimos cambiar la ronda');
      }
      window.location.assign('/app/guardia');
    } catch (e) {
      if (e instanceof Error && e.name === 'TimeoutError') {
        router.refresh();
        setErrorLibre('No pudimos confirmar el cambio. Revisa tu conexión.');
      } else {
        setErrorLibre(e instanceof Error ? e.message : 'No pudimos cambiar la ronda');
      }
      setPausando(false);
    }
  }
  const [motivoCierre, setMotivoCierre] = useState('');

  /**
   * Terminar la ronda sin haber marcado todos los puntos (#231).
   *
   * Pide confirmacion porque no se deshace: la ronda queda `incompleta` con el
   * cumplimiento REAL y eso es lo que ve el supervisor en el informe. Es una
   * salida para el guardia al que se le cerro una reja, no un atajo para
   * terminar el turno sin recorrer.
   */
  async function terminarSinCompletar() {
    setCerrandoLibre(true);
    setErrorLibre(undefined);
    try {
      await cerrarRondaManualmente(apiUrl,patrol.id,path=>window.location.replace(path),
        motivoCierre.trim().length>=3?{reason:motivoCierre.trim()}:{});
    } catch (e) {
      setErrorLibre(e instanceof Error ? e.message : 'No pudimos cerrar la ronda');
      setCerrandoLibre(false);
    }
  }
  const [errorLibre, setErrorLibre] = useState<string>();

  /**
   * Terminar el recorrido libre.
   *
   * Una ronda normal se cierra sola al marcar su punto de cierre. Un recorrido
   * libre no tiene puntos: sin esto quedaria abierto hasta vencer a las 12
   * horas, impidiendole al guardia empezar otra ronda y —lo que importa—
   * dejando la traza registrando su posicion despues de que volvio a su puesto.
   */
  async function terminarRecorridoLibre() {
    setCerrandoLibre(true);
    setErrorLibre(undefined);
    try {
      await cerrarRondaManualmente(apiUrl,patrol.id,path=>window.location.replace(path),{freeRoam:!estado.cierre});
    } catch (e) {
      setErrorLibre(e instanceof Error ? e.message : 'No pudimos cerrar el recorrido');
      setCerrandoLibre(false);
    }
  }
  /*
   * La traza en vivo (#280): mientras la ronda este abierta, el shell muestrea
   * y este portal sube las posiciones. `Ronda` solo se monta con la ronda en
   * curso, asi que "activa" es simplemente "sin cierre" — y el cierre, el
   * desmontaje o un shell viejo apagan el grifo sin tocar nada mas.
   */
  useTrazaEnVivo({ puente, apiUrl, patrolId: patrol.id, activa: patrol.status === 'en_curso' && estado.cierre === undefined });
  /*
   * Los puntos que el guardia dejo para despues (reporte de terreno del
   * 21-09-2026). Se guardan aparte del estado de la ronda —no son un hecho de
   * terreno, son una decision de recorrido— y por ronda, porque la de manana
   * empieza de cero. Sobreviven a que el WebView se recargue: si no, el
   * telefono lo mandaria de vuelta al pasillo que acaba de dejar.
   */
  const [saltados, setSaltados] = useState<string[]>(() =>
    leerJson<string[]>(`${CLAVE_SALTADOS}:${patrol.id}`, []),
  );
  const [fase, setFase] = useState<FaseEscaneo>('inactivo');
  const [anuncio, setAnuncio] = useState<AnuncioGuardia>('');
  const gpsSinAviso = useGpsSinAviso(apiUrl, estado);
  const [errorEscaneo, setErrorEscaneo] = useState<string>();
  const [enviandoNovedad, setEnviandoNovedad] = useState(false);
  const [mensajeNovedad, setMensajeNovedad] = useState<string>();
  const [fotosLocales, setFotosLocales] = useState<FotoPendiente[]>([]);
  const [fotoDePunto, setFotoDePunto] = useState<FotoDePunto>();
  const [guardandoFotoPunto, setGuardandoFotoPunto] = useState(false);
  const [avisoFotoPunto, setAvisoFotoPunto] = useState<string>();
  // La foto de este punto ya está a salvo en el teléfono aunque no haya subido.
  // Cambia lo que dicen el botón de postergar y su nota: "sigues sin foto" sería
  // falso, y de esa clase de mentira se trata todo este panel.
  const [fotoPuntoGuardada, setFotoPuntoGuardada] = useState(false);
  // Los ids de escaneo que ya devolvió el servidor, fuera del estado de React y
  // fuera de la vuelta de renderizado: quien los tiene que leer es la subida de
  // la foto, que empezó ANTES de que llegaran y no ve los cambios de estado
  // posteriores. Se crea una sola vez (inicializador perezoso de useState).
  const [idsDeEscaneo] = useState(nuevoRegistroIdsDeEscaneo);
  // Las tareas del turno (#265): la plantilla y lo respondido en esta ronda.
  const [itemsTareas, setItemsTareas] = useState<ItemTarea[]>([]);
  const [plantillaLista, setPlantillaLista] = useState(false);
  const [errorPlantilla, setErrorPlantilla] = useState(false);
  const [reintentoPlantilla, setReintentoPlantilla] = useState(0);
  const [tareas, setTareas] = useState<EstadoTareas>(() => estadoTareasInicial(patrol.id));
  const fotosPorSubir = contarFotosDeRonda(fotosLocales, tareas);
  const [fotosDePuntoLocales, setFotosDePuntoLocales] = useState<string[]>([]);
  const fotosGuardadas = new Set(fotosDePuntoLocales);
  for (const captura of [...tareas.cola, ...Object.values(tareas.borradores ?? {})]) {
    if (captura.clientScanId && captura.fotos?.length) fotosGuardadas.add(captura.clientScanId);
  }
  const [puntoConTareas, setPuntoConTareas] = useState<{
    checkpointId: string;
    nombre: string;
    clientScanId: string;
    scanId?: string;
  }>();

  const refrescarFotosPendientes = useCallback(async () => {
    const pendientes = fotosDeRonda(await listarPendientes(), cargarEstadoRonda(patrol.id));
    setFotosLocales(pendientes);
    setFotosDePuntoLocales(pendientes.filter((f) => f.destino === 'escaneo').map((f) => f.clientEventId));
  }, [patrol.id]);

  const puntos = useMemo(
    () => [...patrol.checkpoints].sort((a, b) => a.position - b.position),
    [patrol.checkpoints],
  );

  const actualizar = useCallback((cambio: (actual: EstadoRonda) => EstadoRonda) => {
    // Un acuse puede llegar mientras el lector sigue abierto y antes del
    // siguiente render. El resultado de la lectura debe ver ese acuse.
    const siguiente = cambio(rondaActual.current ?? cargarEstadoRonda(patrol.id));
    rondaActual.current = siguiente;
    guardarEstadoRonda(siguiente);
    setEstado(siguiente);
  }, [patrol.id]);

  useEffect(() => () => { rondaActual.current = null; }, []);

  // Lo local se CRUZA con el servidor, ya no manda a secas. La regla vieja
  // ("lo que quedó en el teléfono manda") era obligada cuando `guard/home`
  // traía el avance en cero; sus dos consecuencias se vieron en un teléfono
  // real: un avance fantasma que sobrevivía a reinstalar la app, y un escaneo
  // perdido que dejaba el punto como hecho PARA SIEMPRE. Ahora: lo confirmado
  // por el servidor gana; lo pendiente en cola gana el teléfono.
  // Se lee después de montar para no romper la hidratación.
  useEffect(() => {
    const local = rondaActual.current ?? cargarEstadoRonda(patrol.id);
    const reconciliado = offlineSnapshot ? recuperarEstadoSinConexion(local, puntos) : restaurarCierreServidor(
      reconciliarConServidor(local, puntos, politicaFoto, rondaActual.current !== null),
      puntos, { status: patrol.status, closedAt: patrol.closedAt, compliancePct: patrol.compliancePct },
    );
    // Se persiste de inmediato: si el estado viejo tenía un fantasma, dejarlo
    // en el disco es dejarlo listo para reaparecer en la próxima recarga.
    rondaActual.current = reconciliado;
    if (!offlineSnapshot) guardarEstadoRonda(reconciliado);
    setEstado(reconciliado);
    if (reconciliado.cierre) setVista(current => current === 'novedad' ? current : 'resumen');
  }, [patrol.id, patrol.status, patrol.closedAt, patrol.compliancePct, politicaFoto, puntos, offlineSnapshot]);

  useEffect(() => iniciarAutoSync(apiUrl, recoveryScope), [apiUrl, recoveryScope]);

  // Solo el trabajo de red va en segundo plano. Cada captura ya se guardó
  // localmente y ni la cámara ni la siguiente lectura esperan a la subida.
  useEffect(() => {
    if (!fotosPorSubir || tareas.patrolId !== patrol.id || tareas.envioSolicitado !== false) return;
    let vivo = true;
    let ocupado = false;
    const anticipar = async () => {
      if (!vivo || ocupado || !hayConexion()) return;
      ocupado = true;
      try {
        const ronda = cargarEstadoRonda(patrol.id);
        await anticiparFotosDeTarea(apiUrl, patrol.id, ronda.puntos);
        for (const foto of fotosLocales) {
          if (!vivo) return;
          if (foto.destino !== 'escaneo' || foto.patrolId !== patrol.id) continue;
          if (!foto.checkpointId) continue;
          const punto = ronda.puntos[foto.checkpointId];
          if (!punto?.scanId || punto.clientScanId !== foto.clientEventId ||
              (foto.serverId && foto.serverId !== punto.scanId)) continue;
          const ok = await subirFotoPersistida(apiUrl, foto.clientEventId, punto.scanId, {patrolId: patrol.id, checkpointId:foto.checkpointId});
          if (ok && vivo) {
            actualizar(actual => marcarFotoPuntoSubida(actual, foto.clientEventId, true));
            await refrescarFotosPendientes();
          }
        }
      } catch { /* La cola durable conserva el archivo hasta recibir su comprobante. */ }
      finally { ocupado = false; }
    };
    const lanzar = () => { void anticipar(); };
    lanzar();
    const timer = window.setInterval(lanzar, 20_000);
    window.addEventListener('online', lanzar);
    document.addEventListener('visibilitychange', lanzar);
    return () => {
      vivo = false;
      window.clearInterval(timer);
      window.removeEventListener('online', lanzar);
      document.removeEventListener('visibilitychange', lanzar);
    };
  }, [actualizar, apiUrl, fotosLocales, fotosPorSubir, patrol.id, refrescarFotosPendientes, tareas.patrolId, tareas.cola, tareas.envioSolicitado]);

  const actualizarTareas = useCallback((siguiente: EstadoTareas) => {
    setTareas(siguiente);
  }, []);

  useEffect(() => {
    const refrescar = () => setTareas(cargarEstadoTareas(patrol.id));
    const fotoSubida = (evento: Event) => {
      const { clientScanId } = (evento as CustomEvent<{ clientScanId: string }>).detail;
      actualizar((actual) => marcarFotoPuntoSubida(actual, clientScanId, true));
    };
    const sincronizar = () => {
      if (document.visibilityState === 'hidden' || !hayConexion()) return;
      void sincronizarTareasGuardadas(apiUrl, patrol.id,cargarEstadoRonda(patrol.id).puntos).catch(() => undefined);
    };
    window.addEventListener('sentrycore:tareas', refrescar);
    window.addEventListener('sentrycore:foto-tarea-subida', fotoSubida);
    window.addEventListener('online', sincronizar);
    const alVolver = () => { if (document.visibilityState === 'visible') sincronizar(); };
    document.addEventListener('visibilitychange', alVolver);
    const timer = window.setInterval(sincronizar, 10_000);
    return () => {
      window.removeEventListener('sentrycore:tareas', refrescar);
      window.removeEventListener('sentrycore:foto-tarea-subida', fotoSubida);
      window.removeEventListener('online', sincronizar);
      document.removeEventListener('visibilitychange', alVolver);
      window.clearInterval(timer);
    };
  }, [actualizar, apiUrl, patrol.id]);

  /**
   * Las tareas del turno se piden AL ENTRAR a la ronda y se guardan (#265).
   *
   * Antes la plantilla se pedía en el resumen, o sea después del punto de
   * cierre: en un subterráneo eso significa que la tarea del punto 3 no existió
   * nunca. Guardada en el teléfono, la ronda entera se puede hacer sin señal.
   *
   * De paso se repara lo que quedó a medias en la sesión anterior: la foto de
   * una tarea que esperaba el id de su escaneo y las respuestas que nunca
   * llegaron a subir.
   */
  useEffect(() => {
    let vivo = true;
    const guardada = cargarPlantillaTareas(patrol.id);
    if (guardada) { setItemsTareas(itemsDeLaPlantilla(guardada)); setPlantillaLista(true); }
    const local = cargarEstadoTareas(patrol.id);
    setTareas(local);

    void (async () => {
      const registros = cargarEstadoRonda(patrol.id).puntos;
      void sincronizarTareasGuardadas(apiUrl, patrol.id, registros).catch(() => undefined);

      try {
        const respuesta = await pedirApi(apiUrl, `/checklists/patrols/${patrol.id}/template`,{signal:AbortSignal.timeout(8_000)});
        if (!respuesta.ok) throw new Error('No se pudo descargar la plantilla');
        if (!vivo) return;
        const plantilla = (await respuesta.json()) as PlantillaTareas;
        guardarPlantillaTareas(patrol.id, plantilla);
        setItemsTareas(itemsDeLaPlantilla(plantilla));
        setPlantillaLista(true);
        setErrorPlantilla(false);
      } catch {
        if (vivo && !guardada) setErrorPlantilla(true);
      }
    })();

    return () => {
      vivo = false;
    };
  }, [actualizarTareas, apiUrl, patrol.id, reintentoPlantilla]);

  useEffect(() => {
    if (plantillaLista) return;
    const retry = () => setReintentoPlantilla(i => i + 1);
    const visible = () => { if (document.visibilityState === 'visible') retry(); };
    const timer = errorPlantilla ? window.setTimeout(visible, Math.min(60_000, 5000 * 2 ** reintentoPlantilla)) : undefined;
    window.addEventListener('online', retry);
    document.addEventListener('visibilitychange', visible);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('online', retry);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [plantillaLista, errorPlantilla, reintentoPlantilla]);

  // Al montar (o al reabrir tras cerrar el WebView), rehidrata las fotos que
  // quedaron sin subir: las que ya tienen id de servidor se reintentan ahora, y
  // las que aún esperan el id lo reciben por el veredicto de la cola de texto.
  // Ver #70.
  useEffect(() => {
    let vivo = true;
    void (async () => {
      // El almacén se comparte entre sesiones. Las otras rondas se recuperan
      // por separado después de validar su propietario en el servidor.
      const pendientes = fotosDeRonda(await listarPendientes(), cargarEstadoRonda(patrol.id));
      if (!vivo) return;
      setFotosLocales(pendientes);
      for (const foto of clasificarPendientes(pendientes).listas) {
        if (!vivo) return;
        if (!foto.serverId || foto.destino === 'tarea') continue;
        const subida = await subirFotoPersistida(apiUrl, foto.clientEventId, foto.serverId);
        if (subida !== undefined) {
          // Las dos marcas: cada una busca por el id de cliente en su propia
          // lista, así que la que no corresponde deja el estado igual.
          actualizar((actual) =>
            marcarFotoPuntoSubida(
              marcarFotoSubida(actual, foto.clientEventId, subida),
              foto.clientEventId,
              subida,
            ),
          );
        }
      }

      // Reparación en frío de la foto de un punto que quedó sin el id de su
      // escaneo. El veredicto de una operación llega UNA vez y después sale de
      // la cola, así que nadie se lo vuelve a ofrecer; el estado de la ronda, en
      // cambio, sí persiste y `aplicarVeredictos()` le dejó el `scanId`. Se lee
      // del almacenamiento y no del estado de React porque este efecto corre
      // antes de que el otro lo cargue.
      const registros = cargarEstadoRonda(patrol.id).puntos;
      for (const { clientScanId, scanId } of fotosDePuntoAdoptables(pendientes, registros)) {
        if (!vivo) return;
        await fijarServerId(clientScanId, scanId);
        const subida = await subirFotoPersistida(apiUrl, clientScanId, scanId);
        if (subida !== undefined) {
          actualizar((actual) => marcarFotoPuntoSubida(actual, clientScanId, subida));
        }
      }

      if (vivo) await refrescarFotosPendientes();
    })();
    return () => {
      vivo = false;
    };
  }, [apiUrl, actualizar, patrol.id, refrescarFotosPendientes]);

  useEffect(
    () =>
      suscribirVeredictos((resultados) => {
        const veredictos = resultados.filter(v => !v.lectura || v.lectura.patrolId === patrol.id);
        if (!veredictos.length) return;
        const rondaLocal = rondaActual.current ?? cargarEstadoRonda(patrol.id);
        const locales = new Map(Object.entries(rondaLocal.puntos)
          .map(([checkpointId, registro]) => [registro.clientScanId, checkpointId]));
        for (const [id, { checkpointId }] of Object.entries(rondaLocal.puntosDesplazados ?? {})) {
          locales.set(id, checkpointId);
        }
        for (const [id, checkpointId] of Object.entries(rondaLocal.origenesCorregidos ?? {})) {
          locales.set(id, checkpointId);
        }
        const coincideElPunto = (veredicto: typeof veredictos[number]) => {
          const local = locales.get(veredicto.clientId);
          return !local || !veredicto.checkpointId || local === veredicto.checkpointId;
        };
        actualizar((actual) => aplicarVeredictos(actual, veredictos, checkpointId => {
          const punto = puntos.find(candidato => candidato.id === checkpointId);
          return punto && puntoExigeFoto(punto, politicaFoto);
        }));
        // Un rechazo definitivo puede llegar mientras se está mostrando la tarea
        // provisional. No pedir fotos si ese escaneo ya no pertenece al punto.
        // Conservar borradores y no afectar una segunda lectura correcta.
        const vigente = (entrada?: FotoDePunto) =>
          entrada && rondaActual.current?.puntos[entrada.checkpointId]?.clientScanId === entrada.clientScanId
            ? entrada : undefined;
        setPuntoConTareas(vigente);
        setFotoDePunto(vigente);
        const pendiente = anuncioPendiente.current;
        const acuse = veredictos.find(v => v.clientId === pendiente?.clientId);
        if (acuse && pendiente) {
          anuncioPendiente.current = null;
          const punto = puntos.find(p => p.id === (acuse.checkpointId ?? locales.get(acuse.clientId)));
          // Se conserva el aviso de foto o tarea si el guardia ya siguió adelante.
          const marca = punto && rondaActual.current?.puntos[punto.id];
          const confirmado = acuse.status !== 'rechazado' && punto
            ? anuncioDeMarca(`${nombreDelPunto(punto.name)} registrado`, '.', acuse.anomalies ?? [],
              marca?.clientScanId === acuse.clientId ? marca : undefined) : '';
          setAnuncio(actual => actual === pendiente.texto ? confirmado : actual);
        }
        const actualizarDesdeServidor = veredictos.some(v => !v.lectura && v.status !== 'rechazado' && v.checkpointId &&
          !locales.has(v.clientId) && !rondaLocal.puntos[v.checkpointId] && puntos.some(p => p.id === v.checkpointId));
        if (patrol.status === 'en_curso' && !cierreServidorSolicitado.current && veredictos.some(veredicto =>
          veredicto.patrolClosed && veredicto.status !== 'rechazado' && (veredicto.lectura || locales.has(veredicto.clientId)))) {
          cierreServidorSolicitado.current = true;
          if (!offlineSnapshot) router.refresh();
        } else if (actualizarDesdeServidor && !offlineSnapshot) {
          router.refresh();
        }

        // La foto esperaba el id que solo aparece cuando la operación llega al
        // servidor. Este es el momento en que existe: se fija en el almacén
        // (para reintentar aunque la subida falle) y se sube.
        //
        // Vale igual para la novedad y para el punto: el `serverId` del
        // veredicto es el id del evento o el del escaneo según el tipo de la
        // operación, y `subirFotoPersistida` elige el endpoint por el destino
        // que la foto lleva guardado.
        for (const veredicto of veredictos) {
          if (veredicto.status === 'rechazado' || !veredicto.serverId || !coincideElPunto(veredicto)) continue;
          const { clientId, serverId } = veredicto;
          // Lo PRIMERO, y sin pasar por el estado de React: puede haber una foto
          // procesándose en este mismo instante que lo va a releer al terminar.
          // Si el id solo viajara por `setFotoDePunto`, esa foto —que ya capturó
          // su pendiente— se guardaría sin id y se quedaría sin subir para
          // siempre, porque este veredicto no vuelve a pasar.
          idsDeEscaneo.anotar(clientId, serverId);
          // El panel de la foto puede estar abierto esperando justo este id.
          setFotoDePunto((actual) =>
            actual && actual.clientScanId === clientId ? { ...actual, scanId: serverId } : actual,
          );
          void fijarServerId(clientId, serverId)
            .then(() => subirFotoPersistida(apiUrl, clientId, serverId))
            .then((subida) => {
              if (subida === undefined) return;
              // Las dos marcas se aplican siempre: cada una busca por el id de
              // cliente en su propia lista, así que la que no corresponde no
              // encuentra nada y deja el estado igual.
              actualizar((actual) =>
                marcarFotoPuntoSubida(marcarFotoSubida(actual, clientId, subida), clientId, subida),
              );
              if (subida) {
                setFotoDePunto((actual) =>
                  actual?.clientScanId === clientId ? undefined : actual,
                );
              }
              void refrescarFotosPendientes();
            });
        }

        // La foto de una TAREA cuelga del mismo escaneo, así que este también es
        // el instante en que existe su id (#265). Sin esto, una tarea respondida
        // sin señal esperaría a que el guardia reabra la app: su respuesta no
        // puede salir de la cola hasta que la foto esté arriba.
        //
        // Los veredictos incluyen también lecturas desplazadas por otra marca.
        const escaneosConId: Record<string, { clientScanId: string; scanId: string }> = {};
        for (const veredicto of veredictos) {
          if (veredicto.status === 'rechazado' || !veredicto.serverId || !coincideElPunto(veredicto)) continue;
          escaneosConId[veredicto.clientId] = {
            clientScanId: veredicto.clientId,
            scanId: veredicto.serverId,
          };
        }
        if (Object.keys(escaneosConId).length > 0) {
          void alConfirmarMarcas(apiUrl, patrol.id, escaneosConId).catch(() => {
            // Una interrupción conserva las capturas para el siguiente intento.
          });
        }
      }),
    [actualizar, actualizarTareas, apiUrl, idsDeEscaneo, offlineSnapshot, patrol.id, patrol.status, politicaFoto, puntos, refrescarFotosPendientes, router],
  );

  const siguiente = siguientePunto(puntos, estado.puntos, saltados);
  const puedeSaltar = sePuedeSaltar(puntos, estado.puntos, saltados, siguiente);

  /** Deja este punto para el final y manda al guardia al que tiene delante. */
  function dejarParaDespues() {
    if (siguiente === undefined || !puedeSaltar) return;
    const conEste = saltados.includes(siguiente.id) ? saltados : [...saltados, siguiente.id];
    setSaltados(conEste);
    escribirJson(`${CLAVE_SALTADOS}:${patrol.id}`, conEste);
    setErrorEscaneo(undefined);
    setAnuncio(
      `${siguiente.name} queda pendiente para el final.`,
    );
  }
  /*
   * Cuantos le quedan, para decirselo de frente al confirmar el cierre. Se usa
   * `puntosFaltantes`, que ya es de donde sale el resto de la pantalla: con un
   * calculo propio el aviso podria decir un numero y la lista mostrar otro.
   */
  const puntosPendientes = puntosFaltantes(puntos, estado.puntos).length;
  // El panel de tareas se apaga solo cuando ya no queda ninguna por responder,
  // así el guardia no tiene que cerrarlo a mano para seguir.
  const tareasEnPantalla =
    puntoConTareas !== undefined &&
    tareasDelPuntoPorResponder(itemsTareas, tareas, puntoConTareas.checkpointId).length > 0;
  const vistaVisible = vistaConEvidenciaPendiente(vista === 'resumen' && !estado.cierre ? 'ronda' : vista, { plantillaLista,
    fotoPendiente: fotoDePunto !== undefined, tareasPendientes: tareasEnPantalla });

  const tareasRetomadas = useRef(false);
  useEffect(() => {
    if (tareasRetomadas.current || !itemsTareas.length) return;
    tareasRetomadas.current = true;
    const local = cargarEstadoTareas(patrol.id);
    const registros = cargarEstadoRonda(patrol.id).puntos;
    const candidato = puntoConTareasParaRetomar(itemsTareas, local, registros);
    if (!candidato) return;
    const { checkpointId, ...registro } = candidato;
    const punto = puntos.find((p) => p.id === checkpointId);
    if (!punto) return;
    setPuntoConTareas({ checkpointId, nombre: punto.name, clientScanId: registro.clientScanId,
      ...(registro.scanId ? { scanId: registro.scanId } : {}) });
    setVista('ronda');
  }, [itemsTareas, patrol.id, puntos]);

  useEffect(() => {
    if (puntoConTareas && !tareasEnPantalla && !fotoDePunto) {
      setPuntoConTareas(undefined);
      setVista(estado.cierre ? 'resumen' : 'ronda');
      volverAlInicio({ top: 0, behavior: 'smooth' });
    }
  }, [puntoConTareas, tareasEnPantalla, estado.cierre, fotoDePunto]);

  // Qué caminos ofrece la pantalla: lo que puede el TELÉFONO (lo trae el puente)
  // cruzado con lo que permite la EMPRESA (lo trae la API en la cascada del
  // recinto). La decisión vive en `guard-escaneo-modelo` porque es la única
  // parte de esto que se puede probar sin navegador.
  const opcionesEscaneo = opcionesDeEscaneo({
    hayPuente: puente.fase === 'listo',
    tieneNfc: !puente.sinAntenaNfc,
    puedeEscanearQr: puente.puedeEscanearQr,
    qrPermitidoPorReglas: qrPermitido,
  });
  // Lo que diga el puente manda: "no hay app" o "el shell no respondió" explica
  // mejor que cualquier texto sobre métodos de marcado.
  const avisoPantalla = puente.aviso ?? opcionesEscaneo.aviso;

  const cambiarVista = useCallback((siguienteVista: Vista) => {
    if (vistaVisible === 'resumen' && siguienteVista !== 'resumen') cancelarCierreResumen(patrol.id, recoveryScope);
    setVista(siguienteVista);
    volverAlInicio({ top: 0, behavior: 'smooth' });
  }, [vistaVisible, patrol.id, recoveryScope]);

  /**
   * Marca el punto que toca. El MÉTODO no es un detalle de implementación: viaja
   * a la API, queda en la fila del escaneo y sale en el informe. Un punto
   * marcado por QR es evidencia más débil que uno de etiqueta —el QR se
   * fotografía y se reusa— y el supervisor tiene derecho a distinguirlos (#227).
   */
  async function marcarPunto(metodo: MetodoEscaneo) {
    if (escaneoEnCurso.current || !plantillaLista || fase !== 'inactivo' || confirmandoCierre || pausando) return;
    const esperado = siguiente;
    if (esperado === undefined) return;
    // Un segundo toque puede entrar antes de que React deshabilite los botones.
    escaneoEnCurso.current = true;
    anuncioPendiente.current = null;
    try {
      await leerYRegistrar(metodo, esperado);
    } finally {
      escaneoEnCurso.current = false;
      setFase('inactivo');
    }
  }

  async function leerYRegistrar(metodo: MetodoEscaneo, esperado: PuntoRuta) {
    const esQr = metodo === 'qr';

    setErrorEscaneo(undefined);
    pasoRonda('lector');
    setFase(esQr ? 'escaneando-qr' : 'escaneando');
    setAnuncio(
      esQr
        ? 'Apunta la cámara al código QR pegado en el punto.'
        : 'Acerca el teléfono a la etiqueta del punto.',
    );

    let lectura: ResultadoEscaneoPayload | ResultadoEscaneoQrPayload;
    try {
      lectura = esQr
        ? await puente.escanearQr(nombreDelPunto(esperado.name))
        : await puente.escanear(nombreDelPunto(esperado.name));
    } catch (causa) {
      const detalle = describirFalloDeEscaneo(causa);
      setAnuncio(detalle ?? 'Escaneo cancelado.');
      if (detalle !== undefined) {
        incidenciaRonda(apiUrl, 'lector_error');
        setErrorEscaneo(detalle);
      }
      return;
    }

    // Un QR ajeno —un afiche pegado al lado del punto— se descarta acá y no en
    // la API: sin señal el envío se encola y el guardia se iría creyendo que
    // marcó, para descubrir horas después que ese punto quedó pendiente.
    const invalido = esQr ? motivoQrInvalido(lectura.uid) : undefined;
    if (invalido !== undefined) {
      setErrorEscaneo(invalido);
      setAnuncio(invalido);
      return;
    }

    pasoRonda('leido');
    setFase('enviando');
    setAnuncio('Registrando el punto…');

    const clientScanId = lectura.clientScanId ?? nuevoUuid();
    // Resolver antes de encolar evita una carrera si la señal regresa inmediatamente.
    const destino = await puntoDeEtiqueta(patrol.id, puntos, lectura.uid).catch(() => undefined);
    const envio = await enviarEscaneo(apiUrl, patrol.id, {
      uid: lectura.uid,
      method: metodo,
      clientScanId,
      scannedAt: lectura.scannedAt,
      ...(lectura.latitude === undefined ? {} : { latitude: lectura.latitude }),
      ...(lectura.longitude === undefined ? {} : { longitude: lectura.longitude }),
      ...(lectura.accuracyM === undefined ? {} : { accuracyM: lectura.accuracyM }),
      ...(lectura.deviceId === undefined ? {} : { deviceId: lectura.deviceId }),
      ...(lectura.signature === undefined ? {} : { signature: lectura.signature }),
    }, recoveryScope).catch(() => ({
      clase: 'rechazado' as const, mensaje: 'No se pudo guardar la lectura. Vuelve a escanear.',
    }));

    if (envio.clase === 'rechazado') {
      setErrorEscaneo(envio.mensaje);
      setAnuncio(envio.mensaje);
      return;
    }

    const registros = (rondaActual.current ?? estado).puntos;
    if (envio.clase === 'encolado') {
      if (!destino) {
        const texto = envio.sinRespaldo
          ? 'Lectura recibida. Falta verificarla con el servidor.'
          : 'Lectura guardada. Se verificará al recuperar la señal.';
        anuncioPendiente.current = { clientId: clientScanId, texto };
        setAnuncio(texto);
        return;
      }
      if (registros[destino.id]) {
        setAnuncio(`El punto ${destino.name} ya estaba marcado.`);
        return;
      }
      const exigeFoto = puntoExigeFoto(destino, politicaFoto);
      const cierraSinConexion = puntosFaltantes(puntos, registros).every(punto => punto.id === destino.id)
        && puntos.some(punto => punto.isClosingPoint && (punto.id === destino.id || registros[punto.id]));
      actualizar((actual) => {
        const conPunto = registrarEscaneo(actual, {
          checkpointId: destino.id,
          clientScanId,
          anomalias: [],
          confirmado: false,
          scannedAt: lectura.scannedAt,
          metodo,
          fotoRequerida: exigeFoto,
        });
        const tieneCierre = puntos.some(punto => punto.isClosingPoint && conPunto.puntos[punto.id]);
        if (!tieneCierre || puntosFaltantes(puntos, conPunto.puntos).length > 0) return conPunto;
        return registrarCierre(conPunto, cierreProvisional(conPunto, puntos, clientScanId));
      });
      const texto = `${nombreDelPunto(destino.name)} ` +
        `${envio.sinRespaldo ? 'leído' : 'guardado'}${esQr ? ' por QR' : ''}.`;
      anuncioPendiente.current = { clientId: clientScanId, texto };
      setAnuncio(texto);
      // Las tareas de este punto también se ofrecen sin señal: se responden, se
      // guardan y suben solas. Se deja pedido ANTES del early return de la foto,
      // así el panel aparece apenas la foto del acceso se resuelva.
      ofrecerTareasDelPunto({ checkpointId: destino.id, nombre: destino.name, clientScanId });
      // La foto se pide igual estando sin señal: se guarda en el teléfono y sube
      // sola con el id que devuelva la sincronización. Va ANTES del resumen para
      // que el punto de cierre no se salte su evidencia.
      if (exigeFoto && !tareaCubreFotoDelPunto(itemsTareas, destino.id)) {
        pedirFotoDelPunto(
          { checkpointId: destino.id, nombre: destino.name, clientScanId },
          `${texto} Ahora fotografía el acceso.`,
        );
        return;
      }
      if (cierraSinConexion && !tareasDelPuntoPorResponder(itemsTareas, tareas, destino.id).length) setVista('resumen');
      return;
    }

    const respuesta = envio.respuesta;
    // 'completada' O 'incompleta': desde que el cierre dice la verdad (#258, el
    // estado sale de un CASE sobre el porcentaje), un cierre parcial responde
    // 'incompleta' — y sigue siendo un CIERRE. Mirar solo 'completada' dejaba
    // al portal ignorando el cierre justo en las rondas con puntos faltantes.
    const cerrada = ['completada', 'incompleta'].includes(respuesta.patrol.status);
    // Manda el veredicto del servidor, que evaluó el horario del recinto en este
    // instante; si no lo pudo resolver, decide el teléfono con su política. Una
    // ronda de ocho horas cruza el cierre del recinto y la instantánea de
    // `GET /guard/home` queda vieja justo en los puntos del final.
    const puntoEscaneado = puntos.find((punto) => punto.id === respuesta.checkpoint.id) ?? esperado;
    const anterior = registros[respuesta.checkpoint.id];
    const original = registroRepetido(anterior, clientScanId, respuesta.alreadyScanned);
    const evidencia = {
      checkpointId: respuesta.checkpoint.id,
      nombre: respuesta.checkpoint.name,
      clientScanId: original?.clientScanId ?? clientScanId,
      scanId: original?.scanId ?? respuesta.scanId ?? undefined,
    };
    const exigeFoto = original?.fotoRequerida ??
      respuesta.checkpoint.photoRequired ?? puntoExigeFoto(puntoEscaneado, politicaFoto);
    actualizar((actual) => {
      const conPunto = registrarEscaneo(actual, {
        checkpointId: respuesta.checkpoint.id,
        clientScanId,
        yaMarcado: respuesta.alreadyScanned,
        anomalias: respuesta.anomalies,
        confirmado: true,
        scannedAt: lectura.scannedAt,
        metodo,
        fotoRequerida: exigeFoto,
        ...(respuesta.scanId ? { scanId: respuesta.scanId } : {}),
      });
      if (!cerrada) return conPunto;
      return registrarCierre(conPunto, {
        cerradaAt: new Date().toISOString(),
        scanned: respuesta.progress.scanned,
        expected: respuesta.progress.expected,
        faltantes: respuesta.progress.missedCheckpointIds,
        pct: respuesta.progress.pct,
        alertaEnviada: respuesta.alertSent,
        confirmado: true,
        clientScanId,
      });
    });

    ofrecerTareasDelPunto(evidencia);

    const registrarAnuncio = (fin: string) => anuncioDeMarca(
      `${nombreDelPunto(respuesta.checkpoint.name)} registrado${esQr ? ' por QR' : ''}`, fin,
      respuesta.anomalies, rondaActual.current?.puntos[respuesta.checkpoint.id],
    );
    // "por QR" se dice en voz alta: el guardia camina y no mira la pantalla, y
    // esta es la única forma de que se entere de que quedó marcado como respaldo.
    //
    // (B9) Y si el punto YA estaba marcado, se le dice con la hora del primero:
    // antes el guardia repetía el escaneo sin ninguna señal de que el anterior
    // había contado, que es justo la duda que lo hace repetir.
    setAnuncio(
      respuesta.alreadyScanned
        ? `El punto ${respuesta.checkpoint.name} ya estaba marcado` +
          `${respuesta.firstScannedAt && Number.isFinite(Date.parse(respuesta.firstScannedAt))
            ? ` a las ${hora.format(new Date(respuesta.firstScannedAt))}` : ''}. ` +
          'Para el informe vale la primera marca.'
        : registrarAnuncio(`. ${respuesta.progress.scanned} de ${respuesta.progress.expected}.`),
    );
    const tieneFoto = original?.fotoSubida || fotosGuardadas.has(evidencia.clientScanId) ||
      (respuesta.alreadyScanned && anterior && (anterior.fotoSubida || fotosGuardadas.has(anterior.clientScanId)));
    if (exigeFoto && !tieneFoto && !tareaCubreFotoDelPunto(itemsTareas, respuesta.checkpoint.id)) {
      // El anuncio propio repite "por QR" y la observación a propósito: pisa al
      // de arriba —los dos setAnuncio caen en la misma tanda de React— y sin
      // esto el respaldo por QR dejaba de decirse en voz alta justo en los
      // puntos que exigen foto, que son los que más importan.
      pedirFotoDelPunto(
        evidencia,
        registrarAnuncio('. Ahora fotografía el acceso.'),
      );
      return;
    }
    if (cerrada && !tareasDelPuntoPorResponder(itemsTareas, tareas, respuesta.checkpoint.id).length) setVista('resumen');
  }

  /**
   * Deja pedidas las tareas del punto recién marcado (#265).
   *
   * Solo si quedan tareas suyas sin responder: un punto sin tareas no interrumpe
   * la ronda, y uno ya respondido no vuelve a preguntar cuando el guardia lo
   * re-escanea.
   */
  function ofrecerTareasDelPunto(punto: {
    checkpointId: string;
    nombre: string;
    clientScanId: string;
    scanId?: string;
  }) {
    if (!tareasDelPuntoPorResponder(itemsTareas, tareas, punto.checkpointId).length) return;
    setPuntoConTareas(punto);
    setVista('ronda');
    volverAlInicio({ top: 0, behavior: 'smooth' });
  }

  function pedirFotoDelPunto(pendiente: FotoDePunto, anuncioPropio?: AnuncioGuardia) {
    setAvisoFotoPunto(undefined);
    setFotoPuntoGuardada(false);
    setFotoDePunto(pendiente);
    setVista('ronda');
    volverAlInicio({ top: 0, behavior: 'smooth' });
    /*
     * El permiso de camara se pide justo aca, que es cuando el guardia va a
     * fotografiar el acceso y entiende para que se lo piden.
     *
     * Tiene que pedirse ANTES de que aparezca el boton: la foto la toma el
     * portal con `<input type="file" capture>` y en Android eso lo resuelve el
     * WebView abriendo la camara del sistema, un camino que NO pide el permiso
     * por su cuenta. Sin el concedido, el boton "Tomar foto" no hace nada: sin
     * dialogo, sin error, sin nada. Por eso antes se pedia al arrancar la app
     * —donde nadie entiende por que— y por eso no alcanza con pedirlo cuando el
     * guardia ya apreto el boton.
     */
    void puente.pedirPermiso('camara', true).catch(() => undefined);
    setAnuncio(anuncioPropio ?? `${nombreDelPunto(pendiente.nombre)} registrado. Ahora fotografía el acceso.`);
  }

  /**
   * La foto recién tomada del punto: se procesa (marca de agua con fecha y hora
   * del recinto, y compresión al peso que fijó el admin), se guarda en el
   * almacén persistente y recién entonces se intenta subir.
   *
   * Ese orden es el que importa: si la subida falla o no hay señal, la foto ya
   * está a salvo y se manda sola después. Subir primero y guardar después deja
   * al guardia sin evidencia cada vez que se corta la red, que es la condición
   * normal de trabajo, no la excepción.
   *
   * El QUÉ decide dónde cuelga la foto vive en `guard-scan-photo-flow.ts`, con
   * sus pruebas: procesar tarda segundos y el id del escaneo puede llegar en el
   * medio, así que no se puede decidir con lo que se sabía al empezar. Acá queda
   * solo lo que es de la pantalla.
   */
  async function registrarFotoDelPunto(archivo: File) {
    const pendiente = fotoDePunto;
    if (!pendiente) return;

    setGuardandoFotoPunto(true);
    setAvisoFotoPunto(undefined);
    const tomadaAt = new Date().toISOString();
    const desenlace = await guardarYSubirFotoDePunto(pendiente, archivo, tomadaAt, {
      procesar: (entrada) =>
        procesarFoto(entrada, {
          sitio: patrol.siteName,
          ruta: patrol.routeName,
          ...(patrol.timezone ? { zonaHoraria: patrol.timezone } : {}),
          ...(presupuestoFoto ? { objetivoBytes: presupuestoFoto.targetBytes } : {}),
        }),
      guardar: (clientScanId, foto, cuando, scanId) =>
        guardarFoto(clientScanId, foto, cuando, scanId, 'escaneo', patrol.id, { checkpointId: pendiente.checkpointId }),
      diferirHastaCierre: true,
      fijarId: fijarServerId,
      subir: (clientScanId, scanId) => subirFotoPersistida(apiUrl, clientScanId, scanId),
      idDelEscaneo: (clientScanId) => idsDeEscaneo.resolver(clientScanId),
      alGuardar: refrescarFotosPendientes,
    });

    if (desenlace.subida !== undefined) {
      const subida = desenlace.subida;
      actualizar((actual) => marcarFotoPuntoSubida(actual, pendiente.clientScanId, subida));
    }
    await refrescarFotosPendientes();
    setGuardandoFotoPunto(false);

    // QUÉ se le dice al guardia y SI el panel se cierra lo decide el flujo, que
    // sí tiene pruebas. El orden de estas líneas importa y ya se equivocó una
    // vez: el aviso solo se pinta dentro del panel, así que cerrarlo antes de
    // escribirlo es lo mismo que no escribirlo.
    const efecto = efectoDelDesenlace(desenlace, pendiente.nombre);
    setFotoPuntoGuardada(efecto.guardadaSinSubir);
    setAvisoFotoPunto(efecto.aviso);
    setAnuncio(efecto.anuncio);
    if (efecto.mantenerPanel) return;

    setFotoDePunto(undefined);
    cerrarPuntoConFoto(pendiente);
  }

  /** Si el punto fotografiado era el de cierre, ahora sí toca el resumen. */
  function cerrarPuntoConFoto(pendiente: FotoDePunto) {
    const punto = puntos.find((candidato) => candidato.id === pendiente.checkpointId);
    if (estado.cierre && punto && !tareasDelPuntoPorResponder(itemsTareas, tareas, punto.id).length) setVista('resumen');
  }

  async function reportar(entrada: { criticidad: Criticidad; texto?: string; foto?: File }) {
    setEnviandoNovedad(true);
    setMensajeNovedad(undefined);

    const clientEventId = nuevoUuid();
    const reportadaAt = new Date().toISOString();
    const payload: PayloadNovedad = {
      criticality: entrada.criticidad,
      clientEventId,
      patrolId: patrol.id,
      reportedAt: reportadaAt,
      ...(entrada.texto ? { text: entrada.texto } : {}),
    };
    // Antes de encolarla: se reescala, se le quema la marca de agua con fecha y
    // hora y se comprime bajo el objetivo de tamaño (#67). La versión liviana y
    // trazable se guarda en el almacén persistente (#70): sobrevive al cierre del
    // WebView y se sube sola.
    if (entrada.foto) {
      const foto = await procesarFoto(entrada.foto, {
        sitio: patrol.siteName,
        ruta: patrol.routeName,
        // La zona del recinto: la hora se quema en los pixeles y no se corrige
        // despues. Si la API no la manda, cae en la del dispositivo.
        ...(patrol.timezone ? { zonaHoraria: patrol.timezone } : {}),
        // El peso objetivo lo decide el ADMIN por recinto, no este archivo: una
        // bodega con fibra y un perimetro rural no quieren lo mismo.
        ...(presupuestoFoto ? { objetivoBytes: presupuestoFoto.targetBytes } : {}),
      });
      await guardarFoto(clientEventId, foto, reportadaAt, null, 'evento', patrol.id);
      await refrescarFotosPendientes();
    }

    const envio = await enviarNovedad(apiUrl, payload, recoveryScope);
    const esPanico = entrada.criticidad === 'panico';

    if (envio.clase === 'rechazado') {
      if (!envio.conservarEvidencia) await borrarFoto(clientEventId);
      await refrescarFotosPendientes();
      setMensajeNovedad(envio.mensaje);
      setEnviandoNovedad(false);
      return;
    }

    actualizar((actual) =>
      registrarNovedad(actual, {
        clientEventId,
        criticidad: entrada.criticidad,
        ...(entrada.texto ? { texto: entrada.texto } : {}),
        reportadaAt,
        confirmada: envio.clase === 'confirmado',
        notificada: envio.clase === 'confirmado' && envio.respuesta.notified,
        conFoto: entrada.foto !== undefined,
        fotoSubida: false,
      }),
    );

    if (envio.clase === 'encolado') {
      setMensajeNovedad(
        envio.sinRespaldo
          ? `Envío pendiente. Mantén la app abierta.${esPanico ? ' Avisa también por radio.' : ''}`
          : esPanico
          ? 'Sin señal. La alerta quedó guardada y sale sola apenas haya conexión. Avisa también por radio.'
          : 'Sin señal. La novedad quedó guardada y se sube sola.',
      );
      setEnviandoNovedad(false);
      return;
    }

    const idEvento = envio.respuesta.id;
    setBookRevision(value => value + 1);
    setMensajeNovedad(
      envio.respuesta.notified
        ? esPanico
          ? 'Alerta enviada. Ya la recibieron.'
          : 'Novedad registrada y avisada.'
        : 'Quedó registrada, pero no había a quién avisar. Comunícate por radio.',
    );

    if (entrada.foto && idEvento) {
      await fijarServerId(clientEventId, idEvento);
      const subida = await subirFotoPersistida(apiUrl, clientEventId, idEvento);
      if (subida !== undefined) {
        actualizar((actual) => marcarFotoSubida(actual, clientEventId, subida));
        if (!subida) {
          setMensajeNovedad('La novedad quedó registrada, pero la foto no se pudo subir.');
        }
      }
      await refrescarFotosPendientes();
    }
    setEnviandoNovedad(false);
  }

  return (
    <>
      <SyncEstado apiUrl={apiUrl} patrolId={patrol.id} conexion={puente.conexion} fotosGuardadas={fotosPorSubir > 0} />

      {puente.avisoUbicacion ? (
        <p className="guardia-anuncio guardia-anuncio-alerta" role="alert">
          {puente.avisoUbicacion}
        </p>
      ) : null}

      {/*
        * Ronda PAUSADA (#231). El aviso va arriba de todo y es imposible de
        * pasar por alto: mientras esta pausada NO se registra por donde va el
        * guardia, y creerse que si es el error caro.
        */}
      {enPausa ? (
        <section className="ronda-pausada" role="status">
          <h2>Ronda pausada</h2>
          <p>
            No se está registrando por dónde vas. Tu supervisor ve la ronda como pausada.
          </p>
          <button
            className="ronda-pausada-reanudar"
            disabled={pausando}
            onClick={() => void cambiarPausa('resume')}
            type="button"
          >
            {pausando ? 'Reanudando…' : 'Reanudar la ronda'}
          </button>
          {errorLibre ? (
            <p className="guard-action-error" role="alert">
              {errorLibre}
            </p>
          ) : null}
        </section>
      ) : null}

      <section className="guardia-cabecera">
        <h2 className="guardia-titulo">
          {patrol.siteName}
          {!(` ${patrol.siteName.trim()}`).toLocaleLowerCase('es').endsWith(` ${patrol.routeName.trim()}`.toLocaleLowerCase('es'))
            && patrol.routeName.trim() && <> · {patrol.routeName}</>}
        </h2>
        {patrol.isFreeRoam ? (
          <p className="guardia-turno">
            Empezaste a las {hora.format(new Date(shift.scheduledStartAt))}. Se registra por
            dónde vas hasta que lo cierres.
          </p>
        ) : null}
      </section>

      <GuardBottomNav items={[
        { id: 'turno', label: 'Ronda', icon: 'turno', active: vistaVisible === 'ronda',
          onSelect: () => cambiarVista('ronda') },
        { id: 'puntos', label: 'Puntos', icon: 'puntos', active: false, href: '/app/guardia?vista=puntos' },
        { id: 'sesiones', label: 'Sesiones', icon: 'sesiones', active: false, href: '/app/guardia?vista=sesiones' },
        { id: 'novedad', label: 'Novedades', icon: 'novedad', active: vistaVisible === 'novedad',
          onSelect: () => cambiarVista('novedad') },
      ]} />


      {estado.cierre && plantillaLista && !fotoDePunto && !tareasEnPantalla && vistaVisible === 'ronda' && (
        <button type="button" className="guardia-boton-secundario" onClick={() => cambiarVista('resumen')}>Ver resumen</button>
      )}
      {!plantillaLista && vistaVisible === 'ronda' ? <div className="guardia-aviso" role="status">
        <p>{errorPlantilla ? 'Necesitamos conexión para descargar las tareas de esta ronda antes de escanear.' : 'Descargando las tareas de esta ronda…'}</p>
        {errorPlantilla ? <button className="guardia-boton-secundario ancho" type="button"
          onClick={() => { setErrorPlantilla(false); setReintentoPlantilla((n) => n + 1); }}>Reintentar descarga</button> : null}
      </div> : null}

      {vistaVisible === 'ronda' && fotoDePunto ? (
        <GuardScanPhoto
          esperando={guardandoFotoPunto}
          guardadaSinSubir={fotoPuntoGuardada}
          nombrePunto={fotoDePunto.nombre}
          onFoto={(archivo) => void registrarFotoDelPunto(archivo)}
          onPostergar={() => {
            const pendiente = fotoDePunto;
            setFotoDePunto(undefined);
            setAnuncio(
              fotoPuntoGuardada
                ? `La foto de ${pendiente.nombre} está guardada y se envía sola. Puedes seguir.`
                : `El punto ${pendiente.nombre} quedó sin su foto obligatoria.`,
            );
            cerrarPuntoConFoto(pendiente);
          }}
          {...(avisoFotoPunto ? { aviso: avisoFotoPunto } : {})}
        />
      ) : null}

      {/* Las tareas van DESPUÉS de la foto obligatoria del acceso: esa es la
          evidencia que no se puede perder y el panel es uno solo a la vez. */}
      {vistaVisible === 'ronda' && !fotoDePunto && puntoConTareas ? (
        <GuardTareasPunto
          apiUrl={apiUrl}
          {...(puente.fase === 'listo' ? { pedirPermisoCamara: puente.pedirPermiso } : {})}
          checkpointId={puntoConTareas.checkpointId}
          clientScanId={puntoConTareas.clientScanId}
          estado={tareas}
          foto={{
            sitio: patrol.siteName,
            ruta: patrol.routeName,
            ...(patrol.timezone ? { zonaHoraria: patrol.timezone } : {}),
            ...(presupuestoFoto ? { objetivoBytes: presupuestoFoto.targetBytes } : {}),
          }}
          idDelEscaneo={() => idsDeEscaneo.resolver(puntoConTareas.clientScanId)}
          items={itemsTareas}
          nombrePunto={puntoConTareas.nombre}
          onEstado={actualizarTareas}
          {...(puntoConTareas.scanId ? { scanId: puntoConTareas.scanId } : {})}
        />
      ) : null}

      {/*
        El mapa NO va en la pantalla del guardia: es una herramienta de
        SUPERVISION (decisión de producto, 8-ago-2026). El guardia camina
        mirando el punto y la etiqueta, no la pantalla — la misma razón por la
        que el escaneo se confirma con una vibración y los cambios se anuncian
        en voz alta. Un mapa ahí compite por la atención justo cuando hace falta
        en el mundo físico, y además gasta datos de tiles en terreno.

        Quien sí lo necesita ya lo tiene: el supervisor tiene el mapa de
        recintos (`/app/supervisor/mapa`), el de guardias en vivo
        (`live-guard-map`) y el editor de rutas.

        `GuardMapa` y `guard-mapa-modelo` se CONSERVAN, no se borran: el visor
        de ruta con tiles offline es trabajo hecho y probado (#76), y esta es
        una decisión de dónde mostrarlo, no de si sirve.
      */}
      {vistaVisible === 'ronda' ? (
        <>
          <GuardCheckpointList
            anuncio={textoDeAnuncio(anuncio, gpsSinAviso)}
            gpsSinAviso={gpsSinAviso}
            fase={fase}
            onCancelar={fase === 'escaneando-qr' ? puente.cancelarEscaneoQr : puente.cancelarEscaneo}
            onEscanear={() => void marcarPunto('nfc')}
            onEscanearQr={() => void marcarPunto('qr')}
            opciones={opcionesEscaneo}
            // Con una foto obligatoria en pantalla no se marca el punto
            // siguiente: la evidencia del que se acaba de marcar va primero.
            esperandoFoto={fotoDePunto !== undefined}
            // Las fotos y respuestas se completan antes de habilitar el siguiente punto.
            esperandoTareas={!plantillaLista || tareasEnPantalla}
            puntos={puntos}
            registros={estado.puntos}
            fotosGuardadas={fotosGuardadas}
            saltados={saltados}
            siguiente={siguiente}
            {...(puedeSaltar ? { onDejarParaDespues: dejarParaDespues } : {})}
            {...(politicaFoto ? { politicaFoto } : {})}
            {...(avisoPantalla ? { aviso: avisoPantalla } : {})}
            {...(errorEscaneo ? { error: errorEscaneo } : {})}
          />

          {/*
            * Terminar la ronda va AL FINAL y no arriba.
            *
            * Estaba antes del boton de escanear: lo primero que veia el guardia
            * era como salirse, no que hacer. Para alguien poco tecnologico eso
            * es una trampa — la accion de la ronda manda, la salida acompana.
            */}
          {/*
            * Pausar va ANTES de terminar y con mas peso: es reversible y
            * terminar no. Ofrecer primero la salida que se deshace evita que
            * el guardia cierre una ronda que solo queria detener un rato.
            */}
          {!estado.cierre && !enPausa && !confirmandoCierre ? (
            <div className="pausar-ronda">
              <button
                className="pausar-ronda-boton"
                disabled={pausando || fase !== 'inactivo'}
                onClick={() => void cambiarPausa('pause')}
                type="button"
              >
                {pausando ? 'Pausando…' : 'Pausar la ronda'}
              </button>
              <p>Deja de registrarse por dónde vas hasta que la reanudes.</p>
            </div>
          ) : null}

          <div className="terminar-ronda">
            {confirmandoCierre ? (
              <div className="terminar-ronda-alerta" role="alertdialog" aria-labelledby="alerta-fin">
                <h3 id="alerta-fin">¿Terminar la ronda ahora?</h3>
                {patrol.isFreeRoam ? (
                  <p>Se deja de registrar por dónde vas. Esto no se puede deshacer.</p>
                ) : (
                  <p>
                    Te quedan <strong>{puntosPendientes} punto{puntosPendientes === 1 ? '' : 's'} sin marcar</strong>.
                    Las fotos y tareas que falten quedarán indicadas en el informe. Lo que ya capturaste se conserva para sincronizarlo con conexión. Esto no se puede deshacer.
                  </p>
                )}
                {!patrol.isFreeRoam ? (
                  <label>
                    ¿Por qué no pudiste terminarla? <span>Puedes dejarlo en blanco</span>
                    <input
                      maxLength={500}
                      onChange={(e) => setMotivoCierre(e.target.value)}
                      placeholder="La reja estaba cerrada"
                      value={motivoCierre}
                    />
                  </label>
                ) : null}
                <button
                  className="terminar-ronda-seguir"
                  disabled={cerrandoLibre}
                  onClick={() => setConfirmandoCierre(false)}
                  type="button"
                >
                  No, sigo la ronda
                </button>
                <button
                  className="terminar-ronda-confirmar"
                disabled={cerrandoLibre || fase !== 'inactivo' || pausando}
                  onClick={() =>
                    void (patrol.isFreeRoam ? terminarRecorridoLibre() : terminarSinCompletar())
                  }
                  type="button"
                >
                  {cerrandoLibre ? 'Terminando…' : 'Sí, terminar la ronda'}
                </button>
                {errorLibre ? (
                  <p className="guard-action-error" role="alert">
                    {errorLibre}
                  </p>
                ) : null}
              </div>
            ) : (
              <button
                className="terminar-ronda-boton"
                disabled={fase !== 'inactivo' || pausando}
                onClick={() => setConfirmandoCierre(true)}
                type="button"
              >
                {estado.cierre ? 'TÉRMINO DE RONDA' : 'Terminar la ronda'}
              </button>
            )}
          </div>
        </>
      ) : null}

      {vistaVisible === 'novedad' ? (
        <>
          <PanicoPanel
            recoveryScope={recoveryScope}
            apiUrl={apiUrl}
            {...(patrol?.id ? { patrolId: patrol.id } : {})}
          />
          <GuardEventForm
            enviando={enviandoNovedad}
            {...(puente.fase === 'listo' ? { pedirPermisoCamara: puente.pedirPermiso } : {})}
            onReportar={(entrada) => void reportar(entrada)}
            {...(mensajeNovedad ? { mensaje: mensajeNovedad } : {})}
          />
          <GuardBookHistory apiUrl={apiUrl} update={bookRevision} />
        </>
      ) : null}

      {vistaVisible === 'resumen' ? (
        <GuardShiftSummary
          apiUrl={apiUrl}
          recoveryScope={recoveryScope}
          estado={estado}
          onVolver={() => cambiarVista('ronda')}
          puntos={puntos}
        />
      ) : null}

    </>
  );
}

/**
 * Cierre calculado con lo que sabe el teléfono, sin porcentaje: el umbral de
 * cumplimiento es configuración de cada empresa y el cliente no lo conoce.
 */
function cierreProvisional(
  estado: EstadoRonda,
  puntos: readonly PuntoRuta[],
  clientScanId: string,
): CierreRonda {
  const faltantes = puntosFaltantes(puntos, estado.puntos);
  return {
    cerradaAt: new Date().toISOString(),
    scanned: puntos.length - faltantes.length,
    expected: puntos.length,
    faltantes: faltantes.map((punto) => punto.id),
    alertaEnviada: false,
    confirmado: false,
    clientScanId,
  };
}

/**
 * `undefined` significa "no hay nada que mostrar": el guardia canceló. Se
 * ramifica por el código cerrado del contrato y nunca por el texto, que se
 * puede reescribir sin romper nada.
 */
function describirFalloDeEscaneo(causa: unknown): string | undefined {
  if (causa instanceof ErrorEscaneoPortal) {
    if (causa.codigo === 'cancelado') return undefined;
    // El único permiso que se pide para marcar un punto es el de la cámara: NFC
    // no tiene permiso en tiempo de ejecución en Android. Un permiso denegado no
    // es una falla técnica, es algo que el guardia puede arreglar, así que el
    // texto dice DÓNDE se arregla en vez de repetir el código del error.
    if (causa.codigo === 'permiso-denegado') {
      return 'La app no tiene permiso para usar la cámara. Actívalo en los ajustes del ' +
        'teléfono, en Aplicaciones › SentryCore › Permisos, y vuelve a intentarlo.';
    }
    return causa.message;
  }
  if (causa instanceof Error && causa.message === 'sin-puente') {
    return 'Esta pantalla solo escanea desde la app SentryCore del teléfono.';
  }
  if (causa instanceof Error && causa.message === 'puente-incompatible') {
    return 'Tu app quedó desactualizada para este portal. Actualízala desde Google Play.';
  }
  return 'La app del teléfono no respondió al escaneo. Vuelve a intentarlo.';
}
