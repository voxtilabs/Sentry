'use client';

import { useEffect, useRef, useState } from 'react';
import { pedirApi } from './guard-outbox';
import { soloGpsIncierto, type EstadoRonda, type RegistroPunto } from './guard-shift-state';

// Una muestra del receptor móvil (15 s) y un margen para que llegue su POST.
// Solo se difiere el aviso, nunca la lectura, las tareas ni el cierre.
const CONTRASTAR_MS = 17_000;
const LIMITE_MS = 3_000;
const REINTENTO_MS = 15_000;

export function idGpsRevisable(marca?: RegistroPunto) {
  if (!marca?.confirmado || marca.metodo === 'qr' || marca.anomalias.length !== 1 ||
      marca.anomalias[0] !== 'fuera_de_radio_gps') return undefined;
  // Al reconstruir desde /guard/home el servidor solo incluye gpsScanId para NFC.
  return marca.metodo === 'nfc' ? marca.scanId ?? marca.gpsScanId : marca.gpsScanId;
}

export type AnuncioGuardia = string | { scanId: string; normal: string; observado: string };

export function anuncioDeMarca(
  base: string, fin: string, alertas: readonly string[], marca?: RegistroPunto,
): AnuncioGuardia {
  const normal = base + fin;
  if (!alertas.length || soloGpsIncierto(alertas)) return normal;
  const observado = base + ' con observación' + fin;
  const scanId = idGpsRevisable(marca);
  return scanId && alertas.length === 1 && alertas[0] === 'fuera_de_radio_gps'
    ? { scanId, normal, observado } : observado;
}

export function textoDeAnuncio(anuncio: AnuncioGuardia, sinAviso: ReadonlySet<string>): string {
  if (typeof anuncio === 'string') return anuncio;
  return sinAviso.has(anuncio.scanId) ? anuncio.normal : anuncio.observado;
}

export function revisarGps(
  apiUrl: string, patrolId: string, id: string, hora: number, resolver: (aislado: boolean) => void,
) {
  let cancelado = false;
  let intento: AbortController | undefined;
  let limite: ReturnType<typeof setTimeout> | undefined;
  let reintento: ReturnType<typeof setTimeout> | undefined;
  let reintentado = false;
  const espera = Math.min(CONTRASTAR_MS, Math.max(0, hora + CONTRASTAR_MS - Date.now()));
  const inicio = setTimeout(consultar, espera);
  function sinRespuesta(red = true) {
    resolver(false);
    if (red) window.addEventListener('online', consultar, { once: true });
    // El NFC y la traza tienen colas distintas. Si la traza se retrasó, dar
    // una sola oportunidad más sin esconder el aviso ni sondear rondas viejas.
    if (!reintentado && Date.now() - hora < 60_000) {
      reintentado = true;
      reintento = setTimeout(consultar, REINTENTO_MS);
    }
  }
  async function consultar() {
    if (cancelado) return;
    clearTimeout(reintento);
    window.removeEventListener('online', consultar);
    const actual = new AbortController();
    intento = actual;
    // También vence si el WebView deja una promesa sin resolver al perder red.
    limite = setTimeout(() => {
      actual.abort();
      sinRespuesta();
    }, LIMITE_MS);
    try {
      const respuesta = await pedirApi(apiUrl,
        `/guard/patrols/${encodeURIComponent(patrolId)}/scans/${encodeURIComponent(id)}/gps-context`,
        { signal: actual.signal });
      const datos = respuesta.ok ? await respuesta.json() : null;
      if (actual.signal.aborted) return;
      if (respuesta.status >= 500) sinRespuesta();
      else if (datos?.scanId === id && datos?.waitingForTrack === true) sinRespuesta(false);
      else resolver(datos?.scanId === id && datos?.isolatedJump === true);
    } catch {
      if (!actual.signal.aborted) sinRespuesta();
    } finally {
      if (intento === actual) clearTimeout(limite);
    }
  }
  return () => {
    cancelado = true;
    clearTimeout(inicio);
    clearTimeout(limite);
    clearTimeout(reintento);
    intento?.abort();
    window.removeEventListener('online', consultar);
  };
}

/** Estado exclusivamente visual, sin alterar las anomalías ni la cola de evidencia. */
export function useGpsSinAviso(apiUrl: string, ronda: EstadoRonda): ReadonlySet<string> {
  const [resultados, guardar] = useState<Record<string, boolean>>({});
  const revisiones = useRef(new Map<string, () => void>());
  const { patrolId, puntos } = ronda;
  useEffect(() => {
    const activas = revisiones.current;
    return () => {
      activas.forEach(cancelar => cancelar());
      activas.clear();
    };
  }, [apiUrl, patrolId]);
  // Ronda se monta con key=patrolId. Ni una foto ni otro escaneo vuelven
  // a consultar una marca ya evaluada, y un cambio de marca cancela la vieja.
  useEffect(() => {
    const vigentes = new Set<string>();
    for (const marca of Object.values(puntos)) {
      const id = idGpsRevisable(marca);
      if (!id || !Number.isFinite(Date.parse(marca.scannedAt))) continue;
      vigentes.add(id);
      if (!revisiones.current.has(id)) {
        revisiones.current.set(id, revisarGps(apiUrl, patrolId, id, Date.parse(marca.scannedAt),
          aislado => guardar(actual => ({ ...actual, [id]: aislado }))));
      }
    }
    for (const [id, cancelar] of revisiones.current) {
      if (vigentes.has(id)) continue;
      cancelar();
      revisiones.current.delete(id);
    }
  }, [apiUrl, patrolId, puntos]);
  const sinAviso = new Set<string>();
  for (const marca of Object.values(puntos)) {
    const id = idGpsRevisable(marca);
    if (id && Number.isFinite(Date.parse(marca.scannedAt)) && resultados[id] !== false) sinAviso.add(id);
  }
  return sinAviso;
}
