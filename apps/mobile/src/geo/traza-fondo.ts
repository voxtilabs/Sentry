/**
 * La traza cuando el telefono esta en el bolsillo.
 *
 * El muestreo normal (`traza.ts`) vive en el WebView: con la pantalla apagada
 * Android lo congela y deja de medir. En terreno eso significa que el guardia
 * camina la ronda entera sin registrar nada y solo aparece una posicion cuando
 * saca el telefono para escanear — que fue exactamente lo que se vio en
 * Janssen: 38 posiciones en dos rondas completas, y la sensacion de que "el
 * GPS solo se usa al escanear".
 *
 * Aca el muestreo lo hace el SISTEMA, no la aplicacion: Android mantiene vivo
 * un servicio en primer plano —con su notificacion permanente, que no se puede
 * ocultar y que ademas le dice al guardia cuando se le esta registrando— y le
 * entrega posiciones a esta tarea aunque el WebView duerma.
 *
 * Las posiciones se suben DIRECTO desde aca, sin pasar por el portal, porque
 * el portal puede no existir en ese momento. La sesion viaja en las cookies,
 * que el WebView y el `fetch` nativo comparten en Android.
 */
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';

import { reportarCaida } from '../observability/crash-reporter';

const TAREA = 'sentrycore-traza-en-segundo-plano';

/**
 * A donde subir. Se guarda en memoria del proceso: si Android mata el proceso
 * tambien detiene el servicio, asi que no hay estado que sobreviva sin destino.
 */
let destino: { patrolId: string; apiBaseUrl: string } | null = null;
let generacion = 0;
let cambios = Promise.resolve();

// Android tiene una única tarea compartida. Una baja en curso debe terminar
// antes del siguiente inicio, incluso si cambia la ronda mientras se espera.
function cambiarServicio(operacion: () => Promise<void>): Promise<void> {
  cambios = cambios.then(operacion).catch(() => {
    console.warn('[traza-fondo] Android no confirmó el cambio de servicio');
  });
  return cambios;
}

async function apagarServicio(): Promise<void> {
  if (await Location.hasStartedLocationUpdatesAsync(TAREA).catch(() => true)) {
    await Location.stopLocationUpdatesAsync(TAREA);
  }
}

/**
 * La tarea puede fallar en cada tick. Se reporta UNA vez por corrida del
 * proceso: el sistema la despierta cada pocos segundos y un fallo persistente
 * —permiso revocado a mitad de ronda, servicio que Android no pudo levantar—
 * llenaria la cola con veinte copias del mismo problema y gastaria la bateria
 * del guardia en contarlo.
 */
let falloYaReportado = false;

if (!TaskManager.isTaskDefined(TAREA)) {
  TaskManager.defineTask(TAREA, async ({ data, error }) => {
    if (error) {
      /*
       * Este es el fallo que NADIE ve (#273): ocurre con el telefono en el
       * bolsillo y la pantalla apagada. Sin reporte, la ronda aparece sin
       * traza y la unica explicacion disponible es "se habra ido la señal",
       * que fue exactamente lo que creimos en Janssen.
       */
      if (!falloYaReportado) {
        falloYaReportado = true;
        try {
          const fallo = new Error(String(error.message ?? error));
          // El nombre es lo que agrupa en el panel: sin el, esto se mezcla con
          // cualquier otro 'Error' y el jefe de operaciones no puede distinguir
          // "la traza de fondo se cayo" de una pantalla rota.
          fallo.name = 'TrazaEnSegundoPlanoError';
          await reportarCaida(fallo, {
            fatal: false,
            apiUrl: destino?.apiBaseUrl,
          });
        } catch {
          // Reportar no puede tumbar la tarea del sistema.
        }
      }
      return;
    }
    const sesion = destino;
    if (!sesion) {
      // Una tarea restaurada tras perder el proceso no tiene ronda autorizada.
      if (generacion === 0) await detenerTrazaEnSegundoPlano();
      return;
    }
    const posiciones = (data as { locations?: Location.LocationObject[] } | null)?.locations ?? [];
    if (posiciones.length === 0) return;

    const points = posiciones.map((posicion) => ({
      recordedAt: new Date(posicion.timestamp).toISOString(),
      latitude: posicion.coords.latitude,
      longitude: posicion.coords.longitude,
      ...(posicion.coords.accuracy === null || posicion.coords.accuracy === undefined
        ? {}
        : { accuracyM: posicion.coords.accuracy }),
    }));

    try {
      const respuesta = await fetch(`${sesion.apiBaseUrl}/geo/patrols/${sesion.patrolId}/track`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          /*
           * El servidor exige probar que la mutacion nacio en nuestra interfaz
           * (`csrf-origin.middleware`). Aca no hay pagina que ponga el Origin
           * sola, y la peticion SI lleva cookies, asi que tampoco entra por la
           * puerta de cliente nativo. Se declara el origen del portal, que es
           * de donde salen estas posiciones.
           */
          Origin: new URL(sesion.apiBaseUrl).origin,
          'X-SentryCore-Request': 'web',
        },
        body: JSON.stringify({ points }),
      });

      // La misma ronda puede pausarse y reanudarse con el mismo id. Solo
      // responde por esta sesión quien conserva el mismo objeto de destino.
      // Un timeout, un límite de peticiones o un 5xx no confirman un cierre.
      if (destino === sesion && [401, 403, 404, 409, 410].includes(respuesta.status)) {
        await detenerTrazaEnSegundoPlano();
      }
    } catch {
      // Una pérdida de señal no detiene el siguiente muestreo.
    }
  });
}

/** Arranca el muestreo del sistema. Sin destino no hace nada: no sabria adonde subir. */
export async function iniciarTrazaEnSegundoPlano(
  intervalSeconds: number,
  aDonde: { patrolId?: string; apiBaseUrl?: string },
): Promise<void> {
  const inicio = ++generacion;
  destino = null;
  await cambiarServicio(apagarServicio);
  if (inicio !== generacion) return;
  if (!aDonde.patrolId || !aDonde.apiBaseUrl) {
    // Diagnostico util en terreno: si la traza de fondo no arranca, esto dice
    // por que sin tener que adivinar entre permiso, destino o servicio.
    console.warn('[traza-fondo] sin destino del portal: no se mide en segundo plano');
    return;
  }

  // El permiso de segundo plano se pide aparte del de primer plano. Si no
  // esta, no se insiste con un dialogo: se sigue con el muestreo de pantalla
  // encendida, que es lo que habia antes de esto.
  const permiso = await Location.getBackgroundPermissionsAsync().catch(() => undefined);
  if (inicio !== generacion || !permiso) return;
  if (permiso.status !== 'granted') {
    console.warn('[traza-fondo] sin permiso de segundo plano:', permiso.status);
    return;
  }

  /*
   * Se acepta una base relativa ("/api") aunque el portal deberia mandarla
   * absoluta: un portal viejo manda lo que tiene, y aca no hay pagina contra
   * la cual resolverla. El origen sale del dominio con el que se compilo el
   * shell, que es el unico portal que este APK sabe abrir.
   */
  const portal = (process.env.EXPO_PUBLIC_WEB_URL ?? '').replace(/\/+$/, '');
  const base = aDonde.apiBaseUrl.startsWith('http')
    ? aDonde.apiBaseUrl
    : `${portal}${aDonde.apiBaseUrl}`;
  if (!base.startsWith('http')) {
    console.warn('[traza-fondo] no se pudo armar una direccion absoluta:', aDonde.apiBaseUrl);
    return;
  }

  const sesion = { patrolId: aDonde.patrolId, apiBaseUrl: base };
  await cambiarServicio(async () => {
    if (inicio !== generacion) return;
    destino = sesion;
    try {
      await Location.startLocationUpdatesAsync(TAREA, {
        accuracy: Location.Accuracy.High,
        timeInterval: Math.max(intervalSeconds, 15) * 1000,
        // Por reloj y no por movimiento: un guardia parado en un acceso tiene que
        // seguir apareciendo en el mapa.
        distanceInterval: 0,
        pausesUpdatesAutomatically: false,
        foregroundService: {
          notificationTitle: 'Ronda en curso',
          notificationBody: 'Se registra tu recorrido mientras dure la ronda.',
          notificationColor: '#2f4bff',
        },
      });
    } catch (error) {
      if (destino === sesion) destino = null;
      throw error;
    }
  });
}

export async function detenerTrazaEnSegundoPlano(): Promise<void> {
  // Invalidar también las consultas de permiso y los callbacks en tránsito.
  generacion++;
  destino = null;
  await cambiarServicio(apagarServicio);
}
