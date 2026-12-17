import { stopReference } from './src/geo/reference-native';
import { crearConsultaPublica, VistaConsultaPublica } from './src/visits/public-vehicle';
import { crearCamaraOcr, VistaCamaraOcr } from './src/visits/ocr-camera';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, SafeAreaView, initialWindowMetrics } from 'react-native-safe-area-context';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  AppState,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  Text,
  View,
} from 'react-native';
import { WebView, type WebViewNavigation } from 'react-native-webview';
import * as Network from 'expo-network';
import { requireOptionalNativeModule } from 'expo-modules-core';

import { normalizarConexion } from './src/bridge/default-handlers';
import { crearPuenteNativo, type MotivoIncompatible } from './src/bridge';
import { crearManejadoresNfc } from './src/nfc/handlers';
import { puertoNfcAndroid } from './src/nfc/native-port';
import { crearCamaraQr, VistaCamaraQr } from './src/qr/camara';
import { detenerTrazaEnSegundoPlano } from './src/geo/traza-fondo';
import { crearRecuperacionWebView, guionRespaldoAnterior, INICIO, RESPALDO } from './src/observability/webview-recovery';
import { sincronizarCola } from './src/offline/sync-queue';
import { registrarSincronizacionBackground } from './src/offline/sync-task';
import { ErrorBoundary } from './src/observability/ErrorBoundary';
import type { AndroidExit } from './src/observability/android-exit';
import {
  configurarApiUrl,
  instalarReportadorGlobal,
  registrarArranqueYVerificarCierre,
  reportarCaida,
} from './src/observability/crash-reporter';
import { iniciarEscuchaNfcLogin, detenerEscuchaNfcLogin } from './src/nfc/login-nfc-listener';
import mobilePackage from './package.json';

const DEVELOPMENT_URL = 'http://10.0.2.2:13000';
const INTERVALO_COLA_MS = 20_000;
/*
 * Deja inspeccionar el portal desde `chrome://inspect` de un PC, con DevTools
 * completas: consola, red, elementos.
 *
 * Solo en los perfiles que NO son de tienda (`eas.json` lo pone en `preview` y
 * no en `production`), y no es un detalle de comodidad: con la depuracion
 * abierta, cualquiera con el telefono y un cable ve la sesion, las cookies y
 * los datos del recinto. En un producto que vende trazabilidad de trabajadores
 * eso es exactamente lo que no puede pasar.
 */
const DEPURABLE = process.env.EXPO_PUBLIC_DEPURABLE === '1';
const APP_LIKE_DOCUMENT = `
  (function () {
    // Esto corre en document-start: \`document.head\` puede ser null todavia, y
    // como este guion va CONCATENADO con el del puente, una excepcion aca
    // abortaba los dos y el portal se quedaba sin puente sin saber por que.
    // El viewport tiene que estar ANTES de que la pagina se maquete, o el
    // navegador la dibuja a escala de escritorio y despues salta. Esperar a
    // DOMContentLoaded rompia el layout de forma visible.
    //
    // Si todavia no hay <head>, se crea: es valido y es lo que hace el propio
    // parser un instante despues. Lo que NO se puede es esperar.
    function cabeza() {
      if (!document.head) {
        var creada = document.createElement('head');
        document.documentElement.insertBefore(creada, document.documentElement.firstChild);
      }
      return document.head;
    }
    (function () {
      try {
        var viewport = document.querySelector('meta[name="viewport"]');
        if (!viewport) {
          viewport = document.createElement('meta');
          viewport.name = 'viewport';
          cabeza().appendChild(viewport);
        }
        viewport.content = 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no';
        var style = document.createElement('style');
        style.textContent = 'body, button, a, label { -webkit-user-select: none; user-select: none; } input, textarea { -webkit-user-select: text; user-select: text; }';
        cabeza().appendChild(style);
      } catch (e) { /* cosmetico: nunca debe tumbar el puente */ }
    })();
    true;
  })();
`;

function configuredPortal(): URL {
  const raw = process.env.EXPO_PUBLIC_WEB_URL ?? DEVELOPMENT_URL;
  const parsed = new URL(raw);
  const localDevelopment =
    __DEV__ && ['localhost', '127.0.0.1', '10.0.2.2'].includes(parsed.hostname);

  if (parsed.protocol !== 'https:' && !localDevelopment) {
    throw new Error('EXPO_PUBLIC_WEB_URL debe usar HTTPS fuera del desarrollo local');
  }
  return parsed;
}

/**
 * Determina si un error HTTP es un fallo fatal de carga del portal o un evento
 * normal de subrecursos / autenticacion que debe manejar el JavaScript web.
 */
function esErrorHttpFatalPortal(
  url: string | undefined,
  statusCode: number,
  portalOrigin: string,
): boolean {
  // Codigos 4xx son controlados por la app web (401 en auth/logout, 403, 404 en assets, 429, etc.)
  if (statusCode < 500) {
    return false;
  }

  if (!url) {
    return false;
  }

  try {
    const urlObj = new URL(url);
    if (urlObj.origin !== portalOrigin) return false;
    const path = urlObj.pathname;
    const search = urlObj.search;
    if (
      path.startsWith('/api/') ||
      path.startsWith('/auth/') ||
      path.startsWith('/_next/') ||
      path.includes('favicon') ||
      search.includes('_rsc=') ||
      /\.(svg|png|jpg|jpeg|gif|webp|ico|css|js|map|json)$/i.test(path)
    ) {
      return false;
    }
  } catch {
    return false;
  }

  // Fallos 5xx en el documento HTML raiz
  return true;
}

export default function App() {
  const portal = useMemo(configuredPortal, []);

  useEffect(() => {
    /*
     * Envuelto a proposito. Esto es lo PRIMERO que corre y esta FUERA del
     * ErrorBoundary de abajo: un boundary atrapa lo que falla al renderizar
     * sus hijos, no lo que tira un efecto del componente que lo monta. Una
     * excepcion aca —almacenamiento sin permiso, un modulo nativo que no
     * cargo— tumba la app entera en el arranque, sin pantalla y sin mensaje.
     *
     * Ya nos paso dos veces que un dato accesorio derribara el producto en el
     * arranque (la camara que no existe en Android, el saludo que nadie
     * contestaba). El reportador de caidas no puede ser el motivo de una.
     */
    try {
      configurarApiUrl(portal.origin);
      instalarReportadorGlobal(() => portal.origin);
      void registrarArranqueYVerificarCierre(portal.origin, async () => (
        await requireOptionalNativeModule<{ previousExit(): Promise<AndroidExit | null> }>('SentryExitInfo')?.previousExit()
      ) ?? null).catch(() => undefined);
      /*
       * Corta una traza huerfana (#231).
       *
       * El muestreo de fondo lo registra ANDROID, no el proceso: sobrevive a
       * que la app muera. Si el telefono se queda sin bateria a mitad de ronda,
       * o Android mata el proceso, las actualizaciones de ubicacion siguen
       * corriendo indefinidamente y el servicio en primer plano sigue diciendo
       * "Ronda en curso" cuando no hay ninguna. Visto en el telefono de prueba:
       * la tarea despertaba sola cada pocos segundos sin ronda activa.
       *
       * `destino` vive en memoria del proceso, asi que en un arranque limpio
       * siempre es null y la tarea no sube nada — pero sigue encendiendo el GPS
       * y gastando bateria, y le muestra al guardia un aviso que miente.
       *
       * Aca el arranque es el unico momento en que se sabe con certeza que NO
       * hay ronda en curso todavia: la que haya la reactiva el portal con su
       * `track.start`. Se rastrea solo durante la ronda, y esto lo hace cierto
       * tambien despues de una caida.
       */
      void detenerTrazaEnSegundoPlano().catch(() => undefined);
    } catch {
      // Se pierde el reporte de caidas, no la app.
    }
  }, [portal.origin]);

  return (
    <SafeAreaProvider initialMetrics={initialWindowMetrics}>
      <ErrorBoundary apiUrl={portal.origin}>
        <AppShell portal={portal} />
      </ErrorBoundary>
    </SafeAreaProvider>
  );
}

function AppShell({ portal }: { portal: URL }) {
  const { fontScale } = useWindowDimensions();
  const webView = useRef<WebView>(null);
  const [inicio, setInicio] = useState(INICIO);
  const recuperacion = useMemo(
    () => crearRecuperacionWebView(portal.origin, setInicio),
    [portal.origin],
  );
  const respaldoAnterior = useMemo(() => guionRespaldoAnterior(portal.origin), [portal.origin]);
  const { generacion, estado } = inicio;
  const destino = useMemo(() => ({
    uri: inicio.respaldo ? new URL(RESPALDO, portal.origin).href : portal.href,
  }), [inicio.respaldo, portal]);
  const [urlActual, setUrlActual] = useState(portal.href);
  const [bloqueo, setBloqueo] = useState<{
    motivo: MotivoIncompatible | 'portal-sin-puente'; mensaje: string;
  } | null>(null);
  const visible = estado === 'lista' && !bloqueo;
  // La cámara del respaldo por QR (#226) vive fuera del árbol de React: el
  // puente resuelve el escaneo con una promesa y un componente que se desmonta
  // no puede resolverla. `VistaCamaraQr` solo la mira.
  const camaraQr = useMemo(crearCamaraQr, []);
  const camaraOcr = useMemo(crearCamaraOcr, []);
  const consultaPublica = useMemo(crearConsultaPublica, []);
  const manejadores = useMemo(
    () => ({ ...crearManejadoresNfc(puertoNfcAndroid, camaraQr.lector), escanearOcr: camaraOcr.scan, cancelarOcr: camaraOcr.cancel, consultarVehiculoPublico: consultaPublica.start, cancelarConsultaPublica: consultaPublica.cancel }),
    [camaraQr, camaraOcr, consultaPublica],
  );
  const referenceAllowed = useRef(false);
  referenceAllowed.current = visible && urlActual.startsWith(portal.origin + '/app/supervisor');
  const puente = useMemo(() => crearPuenteNativo({
    puedeCapturarReferencia: () => referenceAllowed.current,
    portalOrigen: portal.origin,
    appVersion: mobilePackage.version,
    inyectar: (javaScript) => webView.current?.injectJavaScript(javaScript),
    manejadores,
    alIncompatible: (motivo, mensaje) => setBloqueo({ motivo, mensaje }),
  }), [manejadores, portal.origin]);

  useEffect(() => puente.detener, [puente]);

  useEffect(() => {
    void registrarSincronizacionBackground().catch(() => undefined);
  }, []);

  useEffect(() => {
    let vigente = true;
    let activa = AppState.currentState === 'active';
    let anterior: boolean | undefined;
    let intervalo: ReturnType<typeof setInterval> | undefined;

    function revisarCola() {
      // SQLCipher decide si hay trabajo vencido. Una cola vacía no hace HTTP.
      if (activa) void sincronizarCola().catch(() => undefined);
    }

    function avisar(estadoRed: Network.NetworkState) {
      if (!vigente) return;
      const conexion = normalizarConexion(estadoRed);
      puente.notificarConexion(conexion);
      if (conexion.enLinea && anterior !== true) {
        if (activa && anterior === false) recuperacion.cambioRed();
        // Al volver la señal, también en segundo plano, dar una oportunidad a la
        // cola cifrada sin recargar la vista, activar el lector ni iniciar un sondeo.
        void sincronizarCola('reconexion').catch(() => undefined);
      }
      anterior = conexion.enLinea;
    }

    function primerPlano(enPrimerPlano: boolean) {
      activa = enPrimerPlano;
      recuperacion.primerPlano(activa);
      clearInterval(intervalo);
      if (!activa) return;
      // Android puede omitir el aviso al salir de la cámara o conservar
      // isInternetReachable=false después de que la API vuelva a responder.
      revisarCola();
      intervalo = setInterval(revisarCola, INTERVALO_COLA_MS);
      void Network.getNetworkStateAsync().then(avisar).catch(() => undefined);
    }

    const subscription = Network.addNetworkStateListener(avisar);
    primerPlano(activa);
    const alCambiarDeEstado = AppState.addEventListener('change', (estadoApp) => {
      primerPlano(estadoApp === 'active');
      if (estadoApp === 'background') manejadores.cancelarEscaneo('background');
    });

    return () => {
      vigente = false;
      clearInterval(intervalo);
      recuperacion.detener();
      subscription.remove();
      alCambiarDeEstado.remove();
    };
  }, [puente, manejadores, recuperacion]);

  // Escaneo continuo NFC en la pantalla de Login
  useEffect(() => {
    const enPantallaLogin = urlActual === portal.href || urlActual.startsWith(portal.href + '?');
    if (!enPantallaLogin || !visible) return;

    // El panel rápido de Android puede cambiar el estado de la radio sin
    // enviar la app al fondo. El login escucha al volver de ambos caminos.
    const detener = () => { void detenerEscuchaNfcLogin(); };
    const actualizar = () => {
      if (AppState.currentState !== 'active') return detener();
      void iniciarEscuchaNfcLogin((uid) => {
        if (AppState.currentState !== 'active') return;
        const script = `
          if (window.__sentrycoreNfcLogin) {
            window.__sentrycoreNfcLogin(${JSON.stringify(uid)});
          }
          window.dispatchEvent(new CustomEvent('sentrycore:nfc:login', { detail: { uid: ${JSON.stringify(uid)} } }));
          true;
        `;
        webView.current?.injectJavaScript(script);
      });
    };
    const estadoApp = AppState.addEventListener('change', actualizar);
    const alSalir = AppState.addEventListener('blur', detener);
    const alVolver = AppState.addEventListener('focus', actualizar);
    actualizar();
    return () => {
      estadoApp.remove();
      alSalir.remove();
      alVolver.remove();
      detener();
    };
  }, [urlActual, visible, portal.href]);

  const allowNavigation = (navigation: WebViewNavigation) => {
    if (!recuperacion.actual(generacion)) return false;
    try {
      const target = new URL(navigation.url);
      if (target.origin === portal.origin) {
        setUrlActual(navigation.url);
        return true;
      }
      if (target.protocol === 'https:' && ['www.autoseguro.gob.cl','www.prt.cl','www.chileatiende.gob.cl'].includes(target.hostname)) {
        void Linking.openURL(target.href).catch(()=>undefined);
      }
      return false;
    } catch {
      return false;
    }
  };

  const retry = () => {
    setBloqueo(null);
    recuperacion.reintentar();
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      {/* Keep absolute camera overlays inside the usable window as well. */}
      <View style={styles.content}>
      <StatusBar style="dark" />
      <WebView
        key={generacion}
        importantForAccessibility={visible ? 'auto' : 'no-hide-descendants'}
        ref={webView}
        source={destino}
        applicationNameForUserAgent={`SentryCoreAndroid/${mobilePackage.version}`}
        injectedJavaScriptBeforeContentLoaded={APP_LIKE_DOCUMENT + puente.guionPrevio}
        injectedJavaScript={puente.guionPrevio + respaldoAnterior}
        onMessage={(evento) => {
          if (recuperacion.actual(generacion)) puente.alRecibirMensaje(evento);
        }}
        onRenderProcessGone={({ nativeEvent }) => {
          if (!recuperacion.actual(generacion)) return;
          puente.cerrarLecturaDocumento();
          void reportarCaida(new Error(nativeEvent.didCrash
            ? 'WebViewRendererCrash' : 'WebViewRendererKilled'),
          { fatal: false, apiUrl: portal.origin }).catch(() => undefined);
          recuperacion.motorCerrado(generacion);
        }}
        originWhitelist={[`${portal.protocol}//${portal.host}`]}
        onShouldStartLoadWithRequest={allowNavigation}
        onNavigationStateChange={(navState) => {
          if (!recuperacion.actual(generacion)) return;
          const url = navState.url ?? '';
          setUrlActual(url);
          if (!url.startsWith(portal.origin + '/app/supervisor')) stopReference();
        }}
        onLoadStart={() => {
          if (recuperacion.actual(generacion)) puente.cerrarLecturaDocumento();
        }}
        onLoad={() => recuperacion.documentoCargado(generacion)}
        renderError={() => <View />}
        onError={(event) => {
          event.preventDefault();
          const { code, description } = event.nativeEvent;
          if (code === -3 || code === -999 || /abort|cancel/i.test(description ?? '')) {
            recuperacion.documentoCancelado(generacion);
            return;
          }
          // En modo avión Chromium puede devolver ERROR_UNKNOWN (-1).
          recuperacion.documentoFallido(generacion, [-1, -2, -6, -7, -8].includes(code));
        }}
        onHttpError={({ nativeEvent }) => {
          if (esErrorHttpFatalPortal(nativeEvent.url, nativeEvent.statusCode, portal.origin)) {
            recuperacion.documentoFallido(generacion, true);
          }
        }}
        webviewDebuggingEnabled={DEPURABLE}
        javaScriptEnabled
        domStorageEnabled
        // Sin esto el selector de archivos del WebView no entrega la foto.
        allowFileAccess
        allowFileAccessFromFileURLs
        // La camara se abre sin que el usuario toque otra vez: el guardia ya
        // apreto "Tomar foto", pedirle un gesto mas es una foto menos.
        mediaPlaybackRequiresUserAction={false}
        sharedCookiesEnabled
        thirdPartyCookiesEnabled={false}
        setSupportMultipleWindows={false}
        allowsBackForwardNavigationGestures={false}
        pullToRefreshEnabled={false}
        overScrollMode="never"
        textZoom={Math.round(fontScale * 100)}
        style={styles.webView}
      />

      {estado !== 'lista' && !bloqueo ? (
        <ScrollView style={styles.cover} contentContainerStyle={styles.welcome}>
          <Image source={require('./assets/icon.png')} style={styles.logo} accessible={false} />
          <Text style={styles.title} accessibilityRole="header">SentryCore</Text>
          {estado === 'abriendo' ? (
            <ActivityIndicator accessibilityLabel="Abriendo" color="#087451" size="large" />
          ) : (
            <>
              <Text style={styles.description} accessibilityLiveRegion="polite">
                {estado === 'detenida' ? 'No pudimos abrir la app.' : 'Intentando conectar…'}
              </Text>
              <Pressable
                accessibilityRole="button"
                onPress={retry}
                disabled={estado === 'reintentando'}
                style={({ pressed }) => [styles.button, pressed && styles.buttonPressed]}
              >
                <Text style={styles.buttonText}>Reintentar</Text>
              </Pressable>
            </>
          )}
        </ScrollView>
      ) : null}

      {/* Va sobre el WebView: mientras se lee el QR, la vista previa tapa la
          pantalla del guardia y se cierra sola al terminar o al cancelar. */}
      <VistaCamaraQr camara={camaraQr} />
      <VistaCamaraOcr camera={camaraOcr} />
      <VistaConsultaPublica consulta={consultaPublica} />

      {bloqueo ? (
        <ScrollView accessibilityRole="alert" style={styles.cover} contentContainerStyle={styles.welcome}>
          <Text style={styles.title}>
            {bloqueo.motivo === 'app-antigua' ? 'Actualización necesaria' : 'Portal incompatible'}
          </Text>
          <Text style={styles.description}>{bloqueo.mensaje}</Text>
          {bloqueo.motivo !== 'app-antigua' ? (
            <Pressable accessibilityRole="button" onPress={retry} style={styles.button}>
              <Text style={styles.buttonText}>Reintentar</Text>
            </Pressable>
          ) : null}
        </ScrollView>
      ) : null}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  content: {
    flex: 1,
  },
  safeArea: {
    flex: 1,
    backgroundColor: '#f8fafc',
  },
  webView: {
    flex: 1,
    backgroundColor: '#f8fafc',
  },
  cover: {
    position: 'absolute',
    inset: 0,
    backgroundColor: '#f8fafc',
  },
  welcome: {
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 16,
    paddingVertical: 24,
    paddingHorizontal: 20,
  },
  logo: {
    width: 64,
    height: 64,
    borderRadius: 15,
  },
  title: {
    color: '#0f172a',
    fontSize: 22,
    fontWeight: '700',
    textAlign: 'center',
  },
  description: {
    maxWidth: 320,
    color: '#475569',
    fontSize: 16,
    lineHeight: 24,
    textAlign: 'center',
  },
  button: {
    maxWidth: 320,
    width: '100%',
    padding: 14,
    minHeight: 48,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 12,
    backgroundColor: '#087451',
  },
  buttonPressed: {
    backgroundColor: '#05563d',
  },
  buttonText: {
    textAlign: 'center',
    color: '#ffffff',
    fontSize: 16,
    fontWeight: '700',
  },
});
