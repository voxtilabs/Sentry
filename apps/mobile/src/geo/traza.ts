import * as Location from 'expo-location';

import { abrirPosicionDeRonda, borrarPosicionDeRonda, posicionValida } from './posicion';
import type { IniciarTrazaPayload, PuntoDeTrazaPayload } from '../bridge/protocol';
import {
  detenerTrazaEnSegundoPlano,
  iniciarTrazaEnSegundoPlano,
} from './traza-fondo';

/**
 * El muestreador de la traza en vivo (#280) — la mitad NATIVA del emisor que
 * faltaba: todo el rastreo estaba construido (endpoint, tabla, mapa del
 * supervisor, reglas, el aviso legal que promete una posicion por minuto) y
 * nadie enviaba posiciones.
 *
 * POR TIEMPO, no por movimiento — y eso se aprendio con el telefono en la mano:
 * `watchPositionAsync` en Android empuja posiciones cuando el equipo SE MUEVE,
 * asi que un guardia detenido en un acceso (o el telefono de prueba quieto en
 * un escritorio) desaparecia del mapa. El aviso legal promete "una posicion
 * cada N segundos", que es muestreo por reloj: temporizador +
 * `getCurrentPositionAsync`, una posicion por tick, quieto o caminando.
 *
 * Reglas de la casa que este archivo respeta a proposito:
 *
 * - **Solo muestrea mientras el PORTAL lo pide** (`track.start` con la ronda en
 *   curso, `track.stop` al cerrarla). "No se rastrea fuera del turno" es un
 *   compromiso legal demostrable, y la ultima linea de defensa sigue siendo el
 *   servidor, que rechaza posiciones fuera de la ventana.
 * - **No pide permisos.** Si el permiso de ubicacion no esta concedido, no hay
 *   traza y no hay dialogo: el permiso se negocia en su momento, con su aviso
 *   (#275). Pedirlo aqui seria un dialogo del sistema sin divulgacion previa.
 * - En segundo plano se usa el servicio de Android solo con su permiso.
 * - El receptor comparte solo una posición efímera con el lector para esta ronda.
 */

let temporizador: ReturnType<typeof setInterval> | undefined;
let midiendo: number | undefined;
let generacion = 0;
let receptorGps: Location.LocationSubscription | undefined;

/**
 * Cuanto se espera un fix FRESCO antes de conformarse con el ultimo conocido.
 * `getCurrentPositionAsync` puede colgarse INDEFINIDAMENTE esperando un fix
 * que bajo techo no llega — se vio en el telefono real: proveedor fused sano,
 * ultimo fix valido, y el await que nunca volvia (con `midiendo` atascada,
 * cada tick posterior se saltaba y la traza quedaba en cero para siempre).
 */
const MS_ESPERA_FIX = 12_000;

/**
 * Un fix viejo deja de ser verdad: mas alla de esto, mejor un hueco honesto.
 *
 * Eran 10 minutos y era demasiado: caminando, en diez minutos un guardia cruza
 * medio recinto, asi que ese punto viejo dibujaba en el informe un salto que
 * nunca ocurrio. Quince segundos acotan el error a la distancia que se recorre en
 * ese rato, y si no hay nada fresco el hueco se ve y se explica solo.
 */
const MS_MAX_FIX_CONOCIDO = 15_000;

async function medir(emitir: (punto: PuntoDeTrazaPayload) => void): Promise<void> {
  // Un tick que encuentra al anterior todavia midiendo se salta: dos fixes en
  // vuelo no dan mejor traza, solo mas bateria.
  if (midiendo === generacion) return;
  midiendo = generacion;
  const sesion = generacion;
  let limite: ReturnType<typeof setTimeout> | undefined;
  let topeCache: ReturnType<typeof setTimeout> | undefined;
  try {
    // Carrera contra el reloj: el fix fresco es lo ideal, pero un await que no
    // vuelve no es un fix, es un cerrojo. Si pierde, vale el ultimo conocido
    // (con su hora REAL, que es la honestidad del punto), y sin ninguno, el
    // hueco: track-summary lo mide y el proximo tick reintenta.
    const fresco = await Promise.race([
      Location.getCurrentPositionAsync({
        /*
         * High y no Balanced.
         *
         * El razonamiento anterior era que la traza es contexto y la evidencia
         * es el escaneo. Se sostiene en abstracto, pero choca con lo que pasa
         * despues: ese trazo termina impreso en el informe que recibe el
         * cliente, y ahi deja de ser contexto.
         *
         * Medido sobre un recorrido real en Janssen con Balanced: precision
         * mediana de 66 m, picos de 215, y saltos de hasta 131 m entre puntos
         * consecutivos. Balanced resuelve por antenas y wifi, asi que el
         * guardia camina derecho y el informe dibuja un zigzag.
         *
         * High enciende el GPS. Con un fix por minuto el costo en bateria es
         * moderado —se prende un instante y se apaga— y a cambio el recorrido
         * pasa de decenas de metros de error a unos pocos.
         */
        accuracy: Location.Accuracy.BestForNavigation, mayShowUserSettingsDialog: false,
      }).catch(() => null),
      new Promise<null>((resolver) => {
        limite = setTimeout(() => resolver(null), MS_ESPERA_FIX);
      }),
    ]);
    if (sesion !== generacion) return;
    const posicion = fresco ?? await Promise.race([
      Location.getLastKnownPositionAsync({ maxAge: MS_MAX_FIX_CONOCIDO }),
      new Promise<null>(resolve => { topeCache = setTimeout(() => resolve(null), 1_000); }),
    ]);
    if (!posicion || sesion !== generacion || !posicionValida(posicion, MS_MAX_FIX_CONOCIDO)) return;
    emitir({
      recordedAt: new Date(posicion.timestamp).toISOString(),
      latitude: posicion.coords.latitude,
      longitude: posicion.coords.longitude,
      ...(posicion.coords.accuracy === null || posicion.coords.accuracy === undefined
        ? {}
        : { accuracyM: posicion.coords.accuracy }),
    });
  } catch {
    // Sin fix en este tick (subterraneo, GPS frio): el hueco en la traza ES el
    // dato — track-summary lo mide — y el proximo tick lo intenta de nuevo.
  } finally {
    if (limite !== undefined) clearTimeout(limite);
    clearTimeout(topeCache);
    if (midiendo === sesion) midiendo = undefined;
  }
}

export async function iniciarTraza(
  peticion: IniciarTrazaPayload,
  emitir: (punto: PuntoDeTrazaPayload) => void,
): Promise<void> {
  // Idempotente: un start nuevo pisa al anterior en vez de duplicar relojes.
  // El portal re-manda track.start en cada carga de la pantalla de ronda.
  detenerTraza();
  const sesion = generacion;

  const permiso = await Location.getForegroundPermissionsAsync();
  if (permiso.status !== 'granted' || sesion !== generacion) return;

  const recibir = abrirPosicionDeRonda();
  // Arrancar el receptor y la medición por reloj en paralelo. Android puede
  // tardar en devolver el alta del receptor aunque ya tenga posiciones.
  const activar = async () => {
    try {
      const receptor = await Location.watchPositionAsync({
        accuracy: Location.Accuracy.BestForNavigation, mayShowUserSettingsDialog: false,
        timeInterval: 1_000, distanceInterval: 0,
      }, recibir);
      if (sesion !== generacion) { receptor.remove(); return; }
      receptorGps = receptor;
    } catch {
      // Siguen disponibles las lecturas puntuales y las del servicio de fondo.
    }
  };
  void activar();

  const intervaloMs = Math.max(peticion.intervalSeconds, 15) * 1000;
  // La primera posicion sale AHORA, no en un intervalo: el supervisor que abre
  // el mapa cuando la ronda parte no debe esperar un minuto para ver algo.
  void medir(emitir);
  temporizador = setInterval(() => void medir(emitir), intervaloMs);

  /*
   * Y en paralelo, el muestreo del sistema para cuando la pantalla se apague.
   * Los dos a la vez a proposito: el de arriba es el que se sabe que funciona
   * y no se toca, este agrega los tramos que antes se perdian. Si ambos toman
   * una posicion en el mismo instante el servidor deduplica por `recordedAt`,
   * asi que el peor caso son puntos de mas, nunca de menos.
   *
   * Sin permiso de segundo plano —o si el portal no mando destino— esto no
   * hace nada y todo sigue como antes.
   */
  void iniciarTrazaEnSegundoPlano(peticion.intervalSeconds, {
    patrolId: peticion.patrolId,
    apiBaseUrl: peticion.apiBaseUrl,
  });
}

export function detenerTraza(): void {
  generacion += 1;
  borrarPosicionDeRonda();
  try { receptorGps?.remove(); } catch { /* El sistema ya retiró la suscripción. */ }
  receptorGps = undefined;
  if (temporizador !== undefined) {
    clearInterval(temporizador);
    temporizador = undefined;
  }
  // El servicio del sistema tambien: si queda vivo despues de cerrar la ronda,
  // la notificacion sigue puesta y se estaria midiendo fuera del turno — que
  // es justo lo que el aviso legal promete que no pasa.
  void detenerTrazaEnSegundoPlano();
}
