// El worker tiene el primer turno para abrir la pantalla del guardia, incluso
// sin señal. La carátula nativa solo interviene si no se entregó un documento.
const ESPERA_INICIAL_MS = 8_000;
const LIMITE_COMPROBACION_MS = 4_000;
const MAX_ESPERA_MS = 30_000;
const PAUSA_MOTOR_MS = 60_000;
export const RESPALDO = '/ronda-sin-conexion?reanudar=1';

export interface VistaInicio {
  generacion: number;
  respaldo: boolean;
  estado: 'abriendo' | 'esperando' | 'reintentando' | 'lista' | 'detenida';
}

export const INICIO: VistaInicio = { generacion: 0, respaldo: false, estado: 'abriendo' };

// Al actualizar Android se conserva el documento del worker anterior. Sus dos
// versiones del aviso vacío podían esperar para siempre el evento «online».
// El botón del propio documento conoce el flujo de sesión que le corresponde.
export function guionRespaldoAnterior(origen: string): string {
  return `
  (function () {
    const pagina = ${JSON.stringify(origen + RESPALDO)};
    if (window.top !== window || location.href !== pagina || window.__sentryRespaldoAnterior ||
        document.querySelector('main[data-guard-offline]')) return;
    window.__sentryRespaldoAnterior = true;
    const archivo = ${JSON.stringify(origen + '/sw-tiles.js')};
    const clave = 'sentrycore.offline.legacy-retry';
    let timer, solicitud, demora = 1500, esperas = 0;
    function aviso() {
      if (location.href !== pagina || document.querySelector('main[data-guard-offline]') ||
          document.querySelector('form, input, textarea, select, video, dialog, [role="dialog"], [contenteditable]')) return;
      return document.querySelector(
        'main.dashboard-content > section.management-card[role="status"]:only-child,' +
        'main.dashboard-shell[data-role="GUARDIA"] > section.dashboard-content:only-child > section.management-card[role="status"]:only-child'
      );
    }
    function boton() {
      const tarjeta = aviso();
      if (tarjeta?.querySelector('h2')?.textContent.trim() !== 'Sin conexión') return;
      const accion = tarjeta.querySelector('button.primary-button:only-of-type');
      if (accion && !accion.disabled && accion.textContent.trim() === 'Volver a conectar') return accion;
    }
    function programar(ms) {
      clearTimeout(timer);
      if (!document.hidden) timer = setTimeout(comprobar, ms);
    }
    function detener() {
      clearTimeout(timer);
      solicitud?.abort();
      solicitud = undefined;
      document.removeEventListener('visibilitychange', visibilidad);
      window.removeEventListener('online', comprobar);
      window.removeEventListener('pagehide', detener);
    }
    function visibilidad() {
      if (!document.hidden) { comprobar(); return; }
      clearTimeout(timer);
      solicitud?.abort();
      solicitud = undefined;
    }
    async function comprobar() {
      if (document.hidden || solicitud) return;
      clearTimeout(timer);
      const accion = boton();
      if (!accion) {
        if (esperas++ < 20 && aviso()?.querySelector('h2')?.textContent.trim() === 'Abriendo ronda…') {
          programar(500);
        } else detener();
        return;
      }
      try {
        const ultima = sessionStorage.getItem(clave);
        const espera = Date.now() - Number(ultima);
        if (ultima !== null && espera >= 0 && espera < 30000) { programar(30000 - espera); return; }
      } catch { detener(); return; }
      const actual = new AbortController();
      solicitud = actual;
      const limite = setTimeout(() => actual.abort(), 4000);
      try {
        const r = await fetch(archivo, {
          method: 'HEAD', credentials: 'omit', cache: 'no-store', redirect: 'error',
          referrerPolicy: 'no-referrer', signal: actual.signal
        });
        const tipo = r.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
        if (solicitud !== actual || actual.signal.aborted || document.hidden || accion !== boton() ||
            r.status !== 200 || r.redirected || r.url !== archivo ||
            !['application/javascript', 'text/javascript', 'application/x-javascript'].includes(tipo)) return;
        sessionStorage.setItem(clave, String(Date.now()));
        accion.click();
        demora = 30000;
      } catch { /* El reintento manual del portal permanece disponible. */ }
      finally {
        clearTimeout(limite);
        if (solicitud === actual) {
          solicitud = undefined;
          programar(demora);
          demora = Math.min(30000, demora * 2);
        }
      }
    }
    document.addEventListener('visibilitychange', visibilidad);
    window.addEventListener('online', comprobar);
    window.addEventListener('pagehide', detener);
    programar(1000);
  })();
  true;
  `;
}

export async function comprobarPortal(origen: string, signal: AbortSignal): Promise<boolean> {
  // fetch nativo usa OkHttp, fuera del service worker. credentials: omit
  // desactiva también el frasco de cookies compartido con el WebView.
  const destino = new URL('/sw-tiles.js', origen);
  const opciones = {
    method: 'HEAD', credentials: 'omit', cache: 'no-store', redirect: 'error',
    headers: { 'Cache-Control': 'no-cache, no-store' }, signal,
  } as const;
  try {
    const respuesta = await fetch(destino.href, opciones);
    // Algunos Android siguen redirecciones aunque se pida lo contrario.
    // Un portal cautivo con HTML y estado 200 tampoco confirma conectividad.
    const final = new URL(respuesta.url);
    const tipo = respuesta.headers.get('content-type')?.split(';')[0]?.trim() ?? '';
    return !signal.aborted && respuesta.status === 200 && !respuesta.redirected &&
      final.origin === destino.origin && final.pathname === destino.pathname &&
      /^(text|application)\/(x-)?javascript$/i.test(tipo);
  } catch {
    return false;
  }
}

export function crearRecuperacionWebView(origen: string, publicar: (vista: VistaInicio) => void) {
  let vista = INICIO;
  let activa = false;
  let intento = 0;
  let intentoRespaldo = false;
  let respaldoAlVolver = false;
  let documentoFallido = false;
  let motorPerdido = false;
  let proximoReinicioMotor = 0;
  let reloj: ReturnType<typeof setTimeout> | undefined;
  let confirmar: ReturnType<typeof setTimeout> | undefined;
  let enCurso: AbortController | undefined;

  function mostrar(estado: VistaInicio['estado']) {
    vista = { ...vista, estado };
    publicar(vista);
  }

  function cancelarEspera() {
    clearTimeout(reloj);
    enCurso?.abort();
    enCurso = undefined;
  }

  function cancelarConfirmacion() {
    clearTimeout(confirmar);
    confirmar = undefined;
  }

  function vigilarCarga() {
    // Ningún temporizador queda armado después de entregar el documento.
    if (!activa || confirmar !== undefined || !['abriendo', 'reintentando'].includes(vista.estado)) return;
    clearTimeout(reloj);
    reloj = setTimeout(() => {
      mostrar('esperando');
      verificar();
    }, Math.min(MAX_ESPERA_MS, ESPERA_INICIAL_MS + 4_000 * intento));
  }

  function abrir(respaldo = false) {
    cancelarEspera();
    cancelarConfirmacion();
    documentoFallido = false;
    respaldoAlVolver = false;
    if (respaldo) intentoRespaldo = true;
    motorPerdido = false;
    vista = { ...vista, respaldo, generacion: vista.generacion + 1 };
    mostrar(vista.estado === 'abriendo' || vista.estado === 'lista' ? 'abriendo' : 'reintentando');
    vigilarCarga();
  }

  function programar() {
    if (!activa || vista.estado !== 'esperando' || enCurso) return;
    clearTimeout(reloj);
    reloj = setTimeout(verificar, Math.min(MAX_ESPERA_MS, 1_500 * 2 ** intento));
  }

  function portalInaccesible() {
    // Si Chromium no entregó ni un documento ni un error, hay que probar
    // también la portada que el worker dejó preparada para este equipo.
    if (!documentoFallido && !intentoRespaldo) abrir(true);
    else programar();
  }

  function verificar() {
    if (!activa || vista.estado !== 'esperando' || enCurso || confirmar !== undefined) return;
    clearTimeout(reloj);
    const solicitud = new AbortController();
    enCurso = solicitud;
    intento = Math.min(intento + 1, 5);
    reloj = setTimeout(() => {
      cancelarEspera();
      portalInaccesible();
    }, LIMITE_COMPROBACION_MS);
    void comprobarPortal(origen, solicitud.signal).then(disponible => {
      if (enCurso !== solicitud) return;
      clearTimeout(reloj);
      enCurso = undefined;
      if (disponible) abrir();
      else portalInaccesible();
    });
  }

  function reanudar() {
    if (!activa) return;
    if (motorPerdido) {
      const espera = proximoReinicioMotor - Date.now();
      if (espera > 0) {
        clearTimeout(reloj);
        reloj = setTimeout(reanudar, Math.min(espera, PAUSA_MOTOR_MS));
        return;
      }
      proximoReinicioMotor = Date.now() + PAUSA_MOTOR_MS;
      intentoRespaldo = false;
      abrir();
    }
    else if (respaldoAlVolver) abrir(true);
    else if (vista.estado === 'esperando') verificar();
    else vigilarCarga();
  }

  return {
    actual: (generacion: number) => generacion === vista.generacion,
    primerPlano(enPrimerPlano: boolean) {
      activa = enPrimerPlano;
      if (activa) reanudar();
      else cancelarEspera();
    },
    // Una señal positiva adelanta la comprobación, nunca abre el WebView por sí sola.
    cambioRed: verificar,
    reintentar() {
      if (!activa || confirmar !== undefined) return;
      proximoReinicioMotor = 0;
      intento = 0;
      intentoRespaldo = false;
      abrir();
    },
    documentoCancelado(generacion: number) {
      if (generacion !== vista.generacion || documentoFallido || vista.estado === 'lista') return;
      cancelarConfirmacion();
      if (vista.estado === 'esperando') programar();
      else vigilarCarga();
    },
    documentoFallido(generacion: number, probarRespaldo: boolean) {
      if (generacion !== vista.generacion || documentoFallido) return;
      documentoFallido = true;
      cancelarConfirmacion();
      cancelarEspera();
      // Un solo acceso directo al documento público. La ruta SQLCipher antigua
      // no identifica al operador. El portal es quien valida el turno guardado.
      if (probarRespaldo && !intentoRespaldo) {
        if (activa) abrir(true);
        else {
          respaldoAlVolver = true;
          mostrar('esperando');
        }
        return;
      }
      mostrar('esperando');
      programar();
    },
    documentoCargado(generacion: number) {
      if (generacion !== vista.generacion || documentoFallido || vista.estado === 'lista') return;
      cancelarEspera();
      cancelarConfirmacion();
      // RNCWebViewClient simula onLoad justo antes de notificar un error DNS.
      // No destapar la pantalla ni reiniciar el backoff entre ambos callbacks.
      confirmar = setTimeout(() => {
        confirmar = undefined;
        intento = 0;
        intentoRespaldo = vista.respaldo;
        mostrar('lista');
      }, 60);
    },
    motorCerrado(generacion: number) {
      if (generacion !== vista.generacion || motorPerdido) return;
      cancelarEspera();
      cancelarConfirmacion();
      documentoFallido = true;
      motorPerdido = true;
      // No recrear motores en bucle al quedarse Android sin memoria.
      // Mientras se enfría, el reintento manual sigue disponible.
      mostrar(Date.now() < proximoReinicioMotor ? 'detenida' : 'abriendo');
      // Un motor muerto no responde a reload(). El nuevo puede abrir la
      // copia preparada aunque no haya red, incluso al volver del bloqueo.
      reanudar();
    },
    detener() {
      activa = false;
      cancelarEspera();
      cancelarConfirmacion();
    },
  };
}
