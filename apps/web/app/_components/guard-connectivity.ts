/**
 * Android puede conservar la bandera «sin red» tras desbloquear el equipo.
 * Solo una respuesta de nuestra API puede desmentirla y por tiempo acotado.
 * Esa respuesta jamás autoriza por sí misma una operación.
 */
const VIGENCIA_MS = 45_000;
let ultimoContacto: number | undefined;

export function contactoReciente() {
  const edad = ultimoContacto === undefined ? Infinity : Date.now() - ultimoContacto;
  return edad >= 0 && edad < VIGENCIA_MS;
}

export function hayConexion() {
  return typeof navigator === 'undefined' || navigator.onLine !== false || contactoReciente();
}

export function olvidarContacto() {
  ultimoContacto = undefined;
}

export function confirmarContacto() {
  const recuperar = !contactoReciente() && typeof navigator !== 'undefined' && navigator.onLine === false;
  ultimoContacto = Date.now();
  if (recuperar && typeof window !== 'undefined') window.dispatchEvent(new Event('online'));
}

/** El WebView a veces tampoco entrega el evento online. Solo sondear ante dudas. */
export function observarConexion(apiUrl: string, estadoNativo: boolean, actualizar: (responde: boolean) => void) {
  let cerrado = false;
  let temporizador: ReturnType<typeof setTimeout> | undefined;
  let pendiente: AbortController | undefined;
  let demora = 2000;
  function desconectar() {
    clearTimeout(temporizador);
    pendiente?.abort();
    pendiente = undefined;
    olvidarContacto();
    actualizar(false);
    demora = 2000;
    temporizador = setTimeout(comprobar, demora);
  }
  async function comprobar() {
    if (cerrado || pendiente || document.hidden) return;
    clearTimeout(temporizador);
    if (estadoNativo && navigator.onLine !== false) {
      actualizar(false);
      return;
    }
    const solicitud = new AbortController();
    pendiente = solicitud;
    const limite = setTimeout(() => solicitud.abort(), 5_000);
    let responde = false;
    try {
      const respuesta = await fetch(apiUrl + '/auth/session', {
        signal: solicitud.signal, credentials: 'include', cache: 'no-store', redirect: 'error',
      });
      // Un portal cautivo también puede contestar 200, pero devuelve HTML.
      if (respuesta.ok || respuesta.status === 401 || respuesta.status === 403) {
        const json = await respuesta.json();
        responde = respuesta.ok ? typeof json?.user?.role === 'string'
          : Boolean(json?.message || json?.statusCode === respuesta.status);
      }
    } catch { /* Reintento incluso si no se notifica un cambio de red. */ }
    finally {
      clearTimeout(limite);
      if (!cerrado && pendiente === solicitud) {
        if (responde) confirmarContacto();
        else olvidarContacto();
        pendiente = undefined;
        actualizar(responde);
        demora = responde ? 20_000 : Math.min(30_000, demora * 2);
        temporizador = setTimeout(comprobar, demora);
      }
    }
  }
  window.addEventListener('offline', desconectar);
  window.addEventListener('online', comprobar);
  document.addEventListener('visibilitychange', comprobar);
  void comprobar();
  return () => {
    cerrado = true;
    pendiente?.abort();
    clearTimeout(temporizador);
    window.removeEventListener('offline', desconectar);
    window.removeEventListener('online', comprobar);
    document.removeEventListener('visibilitychange', comprobar);
  };
}
