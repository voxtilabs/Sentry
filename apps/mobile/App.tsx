import { stopReference } from './src/geo/reference-native';
import { crearConsultaPublica, VistaConsultaPublica } from './src/visits/public-vehicle';
import { crearCamaraOcr, VistaCamaraOcr } from './src/visits/ocr-camera';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, SafeAreaView, initialWindowMetrics } from 'react-native-safe-area-context';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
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
import { leerRutaOffline, type RutaOfflineGuardada } from './src/offline/route-store';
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
/**
 * Cuanto se espera antes de recargar sola, y otra vez antes de rendirse.
 * Ocho segundos porque la ronda empieza en la puerta del recinto, donde la
 * señal es mala: menos convierte una red lenta en un falso error, y mas hace
 * que el guardia crea que la app se colgo.
 */
const PACIENCIA_MS = 8_000;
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
  const [generacionWebView, setGeneracionWebView] = useState(0);
  const recuperacionesMotor = useRef(0);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [rutaOffline, setRutaOffline] = useState<RutaOfflineGuardada>();
  /*
   * Que fallo exactamente. Sin esto, cualquier problema del WebView se ve
   * igual —una pantalla que no avanza— y lo unico que la persona puede
   * reportar es "no abre". Con el motivo a la vista, un guardia en terreno
   * puede leerlo por radio y soporte sabe si es la red, el portal o el
   * componente del sistema.
   */
  const [motivoFallo, setMotivoFallo] = useState<string>();
  /** Solo se recarga sola UNA vez: en bucle taparia un fallo de verdad. */
  const reintentado = useRef(false);
  const cargadoInicialmente = useRef(false);
  const falloDeCarga = useRef(false);
  const falloHttpDocumento = useRef(false);
  const falloTransitorio = useRef(false);
  const [intentoInicial, setIntentoInicial] = useState(0);
  const [urlActual, setUrlActual] = useState(portal.href);
  const [bloqueo, setBloqueo] = useState<{
    motivo: MotivoIncompatible | 'portal-sin-puente'; mensaje: string;
  } | null>(null);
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
  const referenceAllowed=useRef(false);
  referenceAllowed.current=new URL(urlActual).pathname.startsWith('/app/supervisor');
  const puente = useMemo(() => crearPuenteNativo({
    puedeCapturarReferencia: () => referenceAllowed.current,
    portalOrigen: portal.origin,
    appVersion: mobilePackage.version,
    inyectar: (javaScript) => webView.current?.injectJavaScript(javaScript),
    manejadores,
    alIncompatible: (motivo, mensaje) => setBloqueo({ motivo, mensaje }),
  }), [manejadores, portal.origin]);

  useEffect(() => puente.detener, [puente]);

  /*
   * Si la carga no termina, se avisa. Antes la pantalla giraba para siempre.
   *
   * No es hipotetico: en un Android 9 con Chrome 124 de proveedor de WebView, el
   * componente **no llega a inicializarse** —`NoClassDefFoundError:
   * android/webkit/PacProcessor`, una clase que existe desde Android 10— asi que
   * `onLoadEnd` no dispara nunca y la app se queda en "Abriendo SentryCore..."
   * sin un solo mensaje. A un guardia con un telefono viejo le pasa lo mismo, y
   * lo unico que puede reportar es "no abre".
   *
   * 20 segundos: una ronda empieza en la puerta del recinto, donde la señal
   * suele ser mala. Menos que eso convierte una red lenta en un falso error.
   */
  useEffect(() => {
    if (!loading || failed || cargadoInicialmente.current) return undefined;
    const aviso = setTimeout(() => {
      // Primero se reintenta SOLO. Comprobado en varios telefonos: la primera
      // carga se queda colgada y la recarga entra sin problema — o sea que es
      // una carrera del arranque, no la red ni el portal.
      //
      // Pedirle al guardia que toque "Reintentar" para empezar su turno no es
      // una solucion: lo hace todos los dias, y el dia que no funcione a la
      // primera va a pensar que la app esta rota. Que lo haga la app.
      if (!reintentado.current) {
        reintentado.current = true;
        webView.current?.reload();
        setIntentoInicial(i => i + 1);
        return;
      }
      falloDeCarga.current = true;
      setMotivoFallo('La pagina no termino de cargar, ni siquiera al reintentar.');
      setLoading(false);
      setFailed(true);
    }, PACIENCIA_MS);
    return () => clearTimeout(aviso);
  }, [loading, failed, intentoInicial]);
  useEffect(() => {
    void registrarSincronizacionBackground().catch(() => undefined);
  }, []);

  const reabrir = useCallback((automatico: boolean) => {
    falloDeCarga.current = false;
    falloTransitorio.current = false;
    falloHttpDocumento.current = false;
    reintentado.current = automatico;
    setMotivoFallo(undefined);
    setFailed(false);
    setRutaOffline(undefined);
    cargadoInicialmente.current = false;
    setLoading(true);
    // Un renderizador muerto no responde a reload().
    setGeneracionWebView(actual => actual + 1);
  }, []);

  // La señal puede haber vuelto antes de que Android notifique el fallo DNS.
  // Una sola oportunidad adicional aunque ya no llegue ningún evento de red.
  useEffect(() => {
    if (!failed || !falloTransitorio.current || reintentado.current) return undefined;
    let vigente = true;
    const timer = setTimeout(() => {
      if (AppState.currentState !== 'active') return;
      void Network.getNetworkStateAsync().then(estado => {
        if (vigente && falloDeCarga.current && falloTransitorio.current && !reintentado.current &&
            AppState.currentState === 'active' && estado.isConnected && estado.isInternetReachable !== false) {
          reabrir(true);
        }
      }).catch(() => undefined);
    }, 2500);
    return () => { vigente = false; clearTimeout(timer); };
  }, [failed, reabrir]);

  useEffect(() => {
    const avisar = (estado: Network.NetworkState) => {
      puente.notificarConexion(normalizarConexion(estado));
      if (estado.isConnected === true && estado.isInternetReachable !== false) {
        if (falloDeCarga.current && AppState.currentState === 'active') {
          reabrir(false);
        }
        void sincronizarCola().catch(() => undefined);
      }
    };

    const subscription = Network.addNetworkStateListener(avisar);

    /*
     * Reportado en terreno: la app se queda en "sin señal" con el telefono
     * teniendo señal y no se recupera hasta cerrarla.
     *
     * El aviso del sistema es un EVENTO, no un estado que se pueda volver a
     * mirar: si el que decia que la red volvio no llega —Android coalesce los
     * callbacks con la pantalla apagada y no siempre reemite cuando la red se
     * vuelve a validar— la pantalla se queda con el ultimo que si llego. Y
     * cerrar la app "lo arreglaba" justo porque al arrancar se pregunta el
     * estado de cero.
     *
     * Volver a primer plano es el momento barato de preguntar: es lo que hace
     * el guardia cuando sospecha que algo anda mal, y es una consulta al
     * sistema, sin red.
     */
    const preguntarDeNuevo = () => {
      void Network.getNetworkStateAsync().then(avisar).catch(() => undefined);
    };

    preguntarDeNuevo();
    const alCambiarDeEstado = AppState.addEventListener('change', (estadoApp) => {
      if (estadoApp === 'active') preguntarDeNuevo();
      if (estadoApp === 'background') manejadores.cancelarEscaneo('background');
    });

    return () => {
      subscription.remove();
      alCambiarDeEstado.remove();
    };
  }, [puente, manejadores, reabrir]);

  // Escaneo continuo NFC en la pantalla de Login
  useEffect(() => {
    const enPantallaLogin = urlActual === portal.href || urlActual.startsWith(portal.href + '?');
    if (enPantallaLogin && !failed && !bloqueo) {
      void iniciarEscuchaNfcLogin((uid) => {
        const script = `
          if (window.__sentrycoreNfcLogin) {
            window.__sentrycoreNfcLogin(${JSON.stringify(uid)});
          }
          window.dispatchEvent(new CustomEvent('sentrycore:nfc:login', { detail: { uid: ${JSON.stringify(uid)} } }));
          true;
        `;
        webView.current?.injectJavaScript(script);
      });
    } else {
      detenerEscuchaNfcLogin();
    }
    return () => {
      detenerEscuchaNfcLogin();
    };
  }, [urlActual, failed, bloqueo, portal.href]);

  const allowNavigation = (navigation: WebViewNavigation) => {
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
    reabrir(false);
  };

  const mostrarFallo = (transitorio = false) => {
    falloTransitorio.current = transitorio;
    falloDeCarga.current = true;
    setLoading(false);
    setFailed(true);
    void leerRutaOffline().then(setRutaOffline).catch(() => undefined);
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      {/* Keep absolute camera overlays inside the usable window as well. */}
      <View style={styles.content}>
      <StatusBar style="dark" />
      <WebView
        key={generacionWebView}
        ref={webView}
        source={{ uri: portal.href }}
        applicationNameForUserAgent={`SentryCoreAndroid/${mobilePackage.version}`}
        injectedJavaScriptBeforeContentLoaded={APP_LIKE_DOCUMENT + puente.guionPrevio}
        injectedJavaScript={puente.guionPrevio}
        onMessage={puente.alRecibirMensaje}
        onRenderProcessGone={({ nativeEvent }) => {
          puente.cerrarLecturaDocumento();
          void reportarCaida(new Error(nativeEvent.didCrash
            ? 'WebViewRendererCrash' : 'WebViewRendererKilled'),
          { fatal: false, apiUrl: portal.origin }).catch(() => undefined);
          // Recrear conserva cookies e IndexedDB; no se borra la evidencia local.
          // Un segundo fallo necesita reintento explícito para evitar un bucle.
          if (recuperacionesMotor.current++ === 0) {
            cargadoInicialmente.current = false;
            setFailed(false);
            setLoading(true);
            setGeneracionWebView((actual) => actual + 1);
          } else {
            setMotivoFallo('Android cerró la pantalla de la app. Pulsa Reintentar para recuperarla.');
            mostrarFallo();
          }
        }}
        originWhitelist={[`${portal.protocol}//${portal.host}`]}
        onShouldStartLoadWithRequest={allowNavigation}
        onNavigationStateChange={(navState) => {
          setUrlActual(navState.url);
          try { if (!new URL(navState.url).pathname.startsWith('/app/supervisor')) stopReference(); } catch { stopReference(); }
        }}
        onLoadStart={() => {
          falloHttpDocumento.current = false;
          puente.cerrarLecturaDocumento();
          if (!cargadoInicialmente.current) {
            setLoading(true);
            setFailed(false);
          }
        }}
        onLoad={() => {
          // Android también emite onPageFinished al terminar de pintar el 5xx.
          if (falloHttpDocumento.current) return;
          falloDeCarga.current = false;
          setFailed(false);
          cargadoInicialmente.current = true;
          setLoading(false);
        }}
        renderError={() => <View />}
        onError={(event) => {
          event.preventDefault();
          const { nativeEvent } = event;
          const desc = (nativeEvent.description ?? '').toLowerCase();
          if (
            nativeEvent.code === -3 ||
            nativeEvent.code === -999 ||
            desc.includes('err_aborted') ||
            desc.includes('net::err_aborted') ||
            desc.includes('cancel') ||
            desc.includes('abort')
          ) {
            return;
          }
          setMotivoFallo(`${nativeEvent.description ?? 'error del WebView'} (codigo ${nativeEvent.code})`);
          // Android WebViewClient: DNS, conexión, E/S o tiempo agotado.
          mostrarFallo([-2, -6, -7, -8].includes(nativeEvent.code));
        }}
        onHttpError={({ nativeEvent }) => {
          if (esErrorHttpFatalPortal(nativeEvent.url, nativeEvent.statusCode, portal.origin)) {
            if (!cargadoInicialmente.current) {
              falloHttpDocumento.current = true;
              setMotivoFallo(`El portal respondio HTTP ${nativeEvent.statusCode}`);
              mostrarFallo(true);
            }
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

      {loading && !failed ? (
        <View accessibilityRole="progressbar" style={styles.overlay}>
          <ActivityIndicator color="#2563eb" size="large" />
          <Text style={styles.loadingText}>Abriendo SentryCore…</Text>
        </View>
      ) : null}

      {failed && rutaOffline ? (
        <ScrollView accessibilityRole="summary" contentContainerStyle={styles.offlineRoute}>
          <Text style={styles.offlineBadge}>Modo sin conexión</Text>
          <Text style={styles.title}>{rutaOffline.routeName}</Text>
          <Text style={styles.description}>{rutaOffline.siteName}</Text>
          <Text style={styles.offlineHint}>
            Ruta guardada en este teléfono. Puedes consultar todos los puntos aunque no haya señal.
          </Text>
          {rutaOffline.checkpoints
            .slice()
            .sort((a, b) => a.position - b.position)
            .map((punto) => (
              <View key={punto.id} style={styles.offlineCheckpoint}>
                <Text style={styles.offlinePosition}>{punto.position}</Text>
                <Text style={styles.offlineName}>{punto.name}</Text>
              </View>
            ))}
          <Pressable accessibilityRole="button" onPress={retry} style={styles.button}>
            <Text style={styles.buttonText}>Intentar conectar</Text>
          </Pressable>
        </ScrollView>
      ) : failed ? (
        <View accessibilityRole="alert" style={styles.overlay}>
          <Text style={styles.title}>No pudimos abrir el portal</Text>
          {/*
            Se nombran las DOS causas porque desde adentro no se distinguen, y
            decir solo "revisa tu conexión" manda a la persona a mirar donde no
            es. El componente WebView del sistema puede estar desactualizado o
            ser incompatible con la version de Android — ahi la señal esta
            perfecta y no hay nada que revisar en la red.
          */}
          <Text style={styles.description}>
            Cuando vuelva la conexión se abrirá automáticamente. También puedes reintentar ahora.
          </Text>
          {/*
            El motivo tecnico, a la vista. Un guardia no lo va a entender, pero
            lo puede leer por radio o mandar en una foto — y eso convierte un
            "no abre" en algo que soporte puede resolver sin tener el telefono
            en la mano. Sin esto, cualquier fallo del WebView se ve igual.
          */}
          {motivoFallo ? <Text style={styles.motivo}>{motivoFallo}</Text> : null}
          <Pressable
            accessibilityRole="button"
            onPress={retry}
            style={({ pressed }) => [styles.button, pressed && styles.buttonPressed]}
          >
            <Text style={styles.buttonText}>Reintentar</Text>
          </Pressable>
        </View>
      ) : null}

      {/* Va sobre el WebView: mientras se lee el QR, la vista previa tapa la
          pantalla del guardia y se cierra sola al terminar o al cancelar. */}
      <VistaCamaraQr camara={camaraQr} />
      <VistaCamaraOcr camera={camaraOcr} />
      <VistaConsultaPublica consulta={consultaPublica} />

      {bloqueo ? (
        <View accessibilityRole="alert" style={styles.overlay}>
          <Text style={styles.title}>
            {bloqueo.motivo === 'app-antigua' ? 'Actualización necesaria' : 'Portal incompatible'}
          </Text>
          <Text style={styles.description}>{bloqueo.mensaje}</Text>
          {bloqueo.motivo !== 'app-antigua' ? (
            <Pressable accessibilityRole="button" onPress={retry} style={styles.button}>
              <Text style={styles.buttonText}>Reintentar</Text>
            </Pressable>
          ) : null}
        </View>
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
  overlay: {
    position: 'absolute',
    inset: 0,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 16,
    padding: 28,
    backgroundColor: '#f8fafc',
  },
  motivo: {
    fontSize: 12,
    color: '#64748b',
    textAlign: 'center',
    fontFamily: 'monospace',
    marginTop: 4,
  },
  loadingText: {
    color: '#475569',
    fontSize: 16,
  },
  title: {
    color: '#0f172a',
    fontSize: 24,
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
    minWidth: 160,
    minHeight: 48,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 12,
    backgroundColor: '#2563eb',
  },
  buttonPressed: {
    backgroundColor: '#1d4ed8',
  },
  buttonText: {
    color: '#ffffff',
    fontSize: 16,
    fontWeight: '700',
  },
  offlineRoute: {
    minHeight: '100%',
    gap: 14,
    padding: 28,
    paddingTop: 56,
    backgroundColor: '#f8fafc',
  },
  offlineBadge: {
    alignSelf: 'center',
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
    color: '#713f12',
    backgroundColor: '#fef3c7',
    fontWeight: '700',
  },
  offlineHint: {
    marginBottom: 4,
    color: '#475569',
    fontSize: 15,
    lineHeight: 22,
    textAlign: 'center',
  },
  offlineCheckpoint: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    borderRadius: 12,
    padding: 12,
    backgroundColor: '#ffffff',
  },
  offlinePosition: {
    width: 32,
    color: '#ffffff',
    borderRadius: 16,
    paddingVertical: 6,
    backgroundColor: '#1f3b73',
    fontWeight: '800',
    textAlign: 'center',
  },
  offlineName: {
    flex: 1,
    color: '#0f172a',
    fontSize: 17,
    fontWeight: '700',
  },
});
