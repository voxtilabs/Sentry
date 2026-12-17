import * as Location from 'expo-location';
import type { PosicionEscaneo } from '../nfc/nfc-reader';

// Ventanas técnicas de la lectura. La validación del radio corresponde al servidor.
const ANTIGUEDAD_MS = 5_000;
const ESPERA_MS = 3_000;
const PRECISION_PREFERIDA_M = 15;

type Muestra = Location.LocationObject;
type Oyente = (muestra: Muestra | null) => void;
let turno: { ultima?: Muestra; oyentes: Set<Oyente> } | undefined;

export function posicionValida(muestra: Muestra, antiguedadMs: number, ahora = Date.now()): boolean {
  const { latitude, longitude, accuracy } = muestra.coords;
  const edad = ahora - muestra.timestamp;
  return edad >= 0 && edad <= antiguedadMs &&
    Number.isFinite(latitude) && Math.abs(latitude) <= 90 &&
    Number.isFinite(longitude) && Math.abs(longitude) <= 180 &&
    (accuracy == null || (Number.isFinite(accuracy) && accuracy >= 0 && accuracy <= 99_999.99));
}

/** Una sola posición efímera del receptor ya autorizado. No genera tráfico ni persiste en disco. */
export function abrirPosicionDeRonda() {
  borrarPosicionDeRonda();
  const actual: NonNullable<typeof turno> = { oyentes: new Set() };
  turno = actual;
  return (muestra: Muestra) => {
    if (turno !== actual || !posicionValida(muestra, ANTIGUEDAD_MS)) return;
    if (!actual.ultima || muestra.timestamp >= actual.ultima.timestamp) actual.ultima = muestra;
    for (const recibir of actual.oyentes) recibir(muestra);
  };
}

export function borrarPosicionDeRonda() {
  const anterior = turno;
  turno = undefined;
  anterior?.oyentes.forEach(recibir => recibir(null));
  anterior?.oyentes.clear();
}

/** El lector puede recibir un UID antes del primer tick. La caché de Android
 * y el receptor compiten dentro del MISMO plazo, nunca uno tras el otro. */
export function posicionDelEscaneo(): Promise<PosicionEscaneo | undefined> {
  const sesion = turno;
  const lectura = Date.now();
  return new Promise(resolve => {
    let listo = false;
    let receptor: Location.LocationSubscription | undefined;
    let mejor: Muestra | undefined;
    const quitar = (suscripcion?: Location.LocationSubscription) => {
      try { suscripcion?.remove(); } catch { /* Android ya retiró el receptor. */ }
    };
    const terminar = (fix?: Muestra) => {
      if (listo) return;
      listo = true;
      clearTimeout(limite);
      sesion?.oyentes.delete(recibir);
      quitar(receptor);
      if (!fix || (sesion && sesion !== turno) || !posicionValida(fix, ANTIGUEDAD_MS)) {
        resolve(undefined);
        return;
      }
      const { latitude, longitude, accuracy } = fix.coords;
      resolve({ latitude, longitude, ...(accuracy == null ? {} : { accuracyM: accuracy }) });
    };
    const recibir: Oyente = fix => {
      if (listo) return;
      if (!fix) return terminar();
      if (!posicionValida(fix, ANTIGUEDAD_MS) || fix.timestamp > lectura + ESPERA_MS) return;
      const precision = fix.coords.accuracy ?? Infinity;
      if (precision <= PRECISION_PREFERIDA_M) return terminar(fix);
      if (!mejor || !posicionValida(mejor, ANTIGUEDAD_MS) || precision <= (mejor.coords.accuracy ?? Infinity)) mejor = fix;
    };
    const limite = setTimeout(() => terminar(mejor), ESPERA_MS);
    const iniciar = async () => {
      const permiso = await Location.getForegroundPermissionsAsync();
      if (listo || permiso.status !== 'granted' || (sesion && sesion !== turno)) return terminar();
      if (sesion?.ultima) recibir(sesion.ultima);
      if (listo) return;
      sesion?.oyentes.add(recibir);
      void Location.getLastKnownPositionAsync({ maxAge: ANTIGUEDAD_MS, requiredAccuracy: PRECISION_PREFERIDA_M })
        .then(fix => { if (fix) recibir(fix); }).catch(() => undefined);
      // No bloquear la lectura por un fallo de caché ni por una suscripción
      // de traza que aún está arrancando. El plazo retira también altas tardías.
      try {
        const nuevo = await Location.watchPositionAsync({
          accuracy: Location.Accuracy.BestForNavigation, timeInterval: 500,
          distanceInterval: 0, mayShowUserSettingsDialog: false,
        }, recibir);
        if (listo) quitar(nuevo);
        else receptor = nuevo;
      } catch { /* La caché o el receptor de la ronda aún pueden responder. */ }
    };
    void iniciar().catch(() => terminar());
  });
}
