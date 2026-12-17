import { hayConexion } from './guard-connectivity';

// Reproducción de estados, sin DOM, etiquetas, capturas, texto de la pantalla ni identificadores.
type Paso = 'lector' | 'leido' | 'lector_error' | 'en_cola' | 'envio' | 'confirmado'
  | 'rechazo' | 'acuses' | 'sin_acuse' | 'sin_red' | 'oculta' | 'visible' | 'memoria';
const pasos: string[] = [];
let equipo: { appVersion: string; androidVersion: string } | undefined;
let anterior = 0;
let proximoEnvio = 0;

export function equipoDeRonda(version: string, apiAndroid: number) {
  if (/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version) && Number.isInteger(apiAndroid)) {
    equipo = { appVersion: version, androidVersion: 'API ' + apiAndroid };
  }
}

export function pasoRonda(paso: Paso, http?: number) {
  if (!equipo) return;
  const ahora = Date.now();
  const delta = anterior ? Math.min(600, Math.max(0, Math.round((ahora - anterior) / 100))) : 0;
  anterior = ahora;
  const codigo = http && Number.isInteger(http) && http >= 100 && http <= 599 ? '-' + http : '';
  pasos.push(delta + '/' + paso + codigo);
  if (pasos.length > 20) pasos.shift();
}

export function incidenciaRonda(apiUrl: string, paso: 'lector_error' | 'rechazo' | 'sin_acuse' | 'memoria', http?: number) {
  pasoRonda(paso, http);
  if (!equipo || Date.now() < proximoEnvio || !hayConexion()) return;
  proximoEnvio = Date.now() + 120_000;
  const body = JSON.stringify({
    ...equipo, errorName: 'GuardScan.' + paso, errorMessage: 'décimas/estado ' + pasos.join(' '),
    deviceModel: 'WebView', fatal: false, occurredAt: new Date().toISOString(),
  });
  // Nunca renovar sesión, persistir ni esperar diagnósticos en la ruta del escaneo.
  void Promise.resolve().then(() => fetch(apiUrl + '/observability/crash-reports', {
    method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(4_000), body,
  })).catch(() => undefined);
}
