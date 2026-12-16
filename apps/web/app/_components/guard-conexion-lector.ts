import type { ClientePuente } from '../_lib/bridge/web-client';

/**
 * Android también devuelve tieneNfc=false si agota el plazo de inicialización.
 * Repetimos únicamente el saludo antes de habilitar los controles. No se
 * inicia una lectura ni se interrumpe un escaneo o una cámara ya abiertos.
 */
export async function conectarLector(conectar: ClientePuente['conectar'], vigente: () => boolean) {
  const inicial = await conectar().catch(() => undefined);
  if (!vigente() || (inicial && (inicial.clase !== 'listo' || inicial.info.dispositivo.tieneNfc))) {
    return inicial;
  }
  const segundo = await conectar().catch(() => undefined);
  return segundo ?? inicial;
}
