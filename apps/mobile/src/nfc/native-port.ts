import { detenerEscuchaNfcLogin } from './login-nfc-listener';
import { reservarLector } from './reserva-lector';
import { AppState, NativeModules, Vibration } from 'react-native';
import NfcManager, { NfcAdapter, NfcError, NfcTech } from 'react-native-nfc-manager';

import type { FalloNfcNativo, PuertoNfc } from './nfc-reader';
import { posicionDelEscaneo } from '../geo/posicion';
import { reportarCaida } from '../observability/crash-reporter';
import { firmarEscaneo } from '../security/device-signature';

function clasificarError(causa: unknown): FalloNfcNativo {
  const message = causa instanceof Error ? causa.message : typeof causa === 'string' ? causa : '';
  const recovered = /^nfc-reader-recovered:([A-Za-z0-9_]{1,64})$/.exec(message);
  if (recovered) {
    // Technical class only, no tag UID/content. Reporting cannot interrupt scanning.
    void reportarCaida(new Error(`NfcReaderRecovered:${recovered[1]}`), { fatal: false }).catch(() => undefined);
    return 'conexion-perdida';
  }
  if (causa instanceof NfcError.RadioDisabled) return 'radio-apagada';
  if (causa instanceof NfcError.UserCancel) return 'cancelado';
  if (causa instanceof NfcError.Timeout) return 'timeout';
  if (causa instanceof NfcError.TagConnectionLost || causa instanceof NfcError.TagNotConnected) {
    return 'conexion-perdida';
  }
  if (causa instanceof NfcError.SystemBusy) return 'ocupado';
  return 'desconocido';
}

/**
 * Que familias de etiquetas escucha el modo lector de Android.
 *
 * **Sin esto el escaneo NO funciona, y falla del peor modo posible: en
 * silencio.** `requestTechnology(..., { isReaderModeEnabled: true })` deja
 * `readerModeFlags` en su valor por defecto, que es `0` (react-native-nfc-manager
 * 3.17.2, src/NfcManager.js:44). Con cero banderas el modo lector se enciende
 * sin escuchar NINGUNA familia: la etiqueta nunca llega a la app, y como el
 * modo lector tampoco bloquea el despacho del sistema, Android abre su propio
 * visor de etiquetas encima de la ronda. Medido en un moto g35:
 *
 *     enableReaderMode, flags: 0
 *     Input focus -> com.google.android.tag/TagViewer
 *
 * Se piden las cuatro familias, no solo NfcA. Las etiquetas de un recinto las
 * compra el cliente, no nosotros: si aparece un lote ISO 15693 (NfcV), que es
 * comun en control de accesos, con solo NfcA el guardia no podria marcar y
 * nadie sabria por que.
 */
const FAMILIAS_QUE_ESCUCHA =
  NfcAdapter.FLAG_READER_NFC_A |
  NfcAdapter.FLAG_READER_NFC_B |
  NfcAdapter.FLAG_READER_NFC_F |
  NfcAdapter.FLAG_READER_NFC_V |
  // SentryCore uses the UID, never records that could launch another app.
  NfcAdapter.FLAG_READER_SKIP_NDEF_CHECK;

let generacionLectura = 0;
const ultimoDiagnostico = new Map<string, number>();

function diagnostico(codigo: string) {
  const ahora = Date.now();
  if (ahora - (ultimoDiagnostico.get(codigo) ?? 0) < 300_000) return;
  ultimoDiagnostico.set(codigo, ahora);
  const error = new Error(`Lectura de punto: ${codigo}`);
  error.name = 'NfcBridgeError';
  void reportarCaida(error, { fatal: false }).catch(() => undefined);
}

export const puertoNfcAndroid: PuertoNfc = {
  iniciar: async () => {
    await NfcManager.start();
    if (await NfcManager.isSupported() && await NfcManager.isEnabled()) {
      await reservarLector(() => NfcManager.registerTagEvent({
        isReaderModeEnabled: true, readerModeFlags: FAMILIAS_QUE_ESCUCHA,
      }));
    }
  },
  soportado: () => NfcManager.isSupported(),
  activado: () => NfcManager.isEnabled(),
  esperarEtiqueta: async () => {
    const generacion = generacionLectura;
    const comprobarVigencia = () => {
      if (generacion !== generacionLectura) throw new NfcError.UserCancel();
    };
    await detenerEscuchaNfcLogin();
    comprobarVigencia();
    // UID only: NDEF parsing is disabled in Android's reader flags. The
    // physical tag technologies work for formatted and blank tags alike.
    await reservarLector(() => NfcManager.registerTagEvent({
      isReaderModeEnabled: true, readerModeFlags: FAMILIAS_QUE_ESCUCHA,
    }));
    comprobarVigencia();
    // Un postMessage puede llegar después de que AppState ya notificó la
    // pausa. No dejes una solicitud a la espera de un desbloqueo futuro.
    if (AppState.currentState !== 'active') {
      diagnostico('solicitud-en-pausa');
      throw new NfcError.UserCancel();
    }
    // Algunos controladores quedan en silencio tras desbloquear. Recuperar
    // solo el sondeo de la solicitud en curso, sin alargar su plazo ni
    // activar el lector en la cámara, en el login o en segundo plano.
    const recuperar = () => {
      if (generacion !== generacionLectura || AppState.currentState !== 'active') return;
      try {
        NativeModules.NfcManager?.sentryRefreshPendingReader?.();
      } catch { diagnostico('reinicio-lector-fallido'); }
    };
    const reintentos = [8_000, 25_000].map(ms => setTimeout(recuperar, ms));
    try {
      await NfcManager.requestTechnology(
        [NfcTech.NfcA, NfcTech.NfcB, NfcTech.NfcF, NfcTech.NfcV, NfcTech.MifareUltralight],
        { isReaderModeEnabled: true, readerModeFlags: FAMILIAS_QUE_ESCUCHA },
      );
      comprobarVigencia();
      return NfcManager.getTag();
    } finally {
      reintentos.forEach(clearTimeout);
    }
  },
  cancelar: () => {
    generacionLectura++;
    return NfcManager.cancelTechnologyRequest({ throwOnError: false });
  },
  diagnostico,
  // Misma lectura de GPS que el respaldo por QR: las anomalias que calcula el
  // servidor tienen que salir del mismo dato, no de dos copias que se separen.
  posicion: posicionDelEscaneo,
  confirmar: () => Vibration.vibrate(80),
  firmar: firmarEscaneo,
  clasificarError,
};
