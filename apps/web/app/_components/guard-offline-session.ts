import type { GuardShiftData } from './guard-shift';
import type { VisitsContext } from './visits';
import { borrarClave, escribirJson, leerJson } from './guard-storage';

export const RONDA_CERRADA_CONFIRMADA = 'sentrycore:guard:server-confirmed-round-close';

const KEY = 'sentrycore.guard.active-round.v1';
const ENTRANCE = 'sentrycore.guard.entrance.v1';
const CLOSED = 'sentrycore.guard.closed-rounds.v1';
const TWELVE_HOURS = 12 * 60 * 60_000;

export interface OfflineEntrance {
  savedAt: number;
  recoveryScope: string;
  siteId: string;
  context: VisitsContext;
}

function recentClosures() {
  const ids = leerJson<unknown>(CLOSED, []);
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
}

/** Solo un acuse de cierre confirmado lleva id. Puede llegar tras iniciar otra ronda. */
export function forgetOfflineRound(patrolId?: string) {
  if (patrolId) {
    const active = leerJson<GuardShiftData | null>(KEY, null)?.patrol?.id;
    if (active === patrolId) borrarClave(KEY);
    // Un refresh en vuelo aún podría recibir una copia anterior al cierre.
    const ids = recentClosures().filter(id => id !== patrolId);
    escribirJson(CLOSED, [patrolId, ...ids].slice(0, 24));
    return !active || active === patrolId;
  }
  borrarClave(KEY);
  return true;
}
export function forgetOfflineSession() {
  forgetOfflineRound();
  borrarClave(ENTRANCE);
}

/** Una concesión de portería debe proceder de dos lecturas autenticadas del mismo usuario. */
function entranceFor(context: VisitsContext | null, recoveryScope?: string, siteId?: string) {
  if (!context?.tenantId || !context.actorId || !siteId ||
      recoveryScope !== context.tenantId + ':' + context.actorId ||
      !Array.isArray(context.sites) || typeof context.notice !== 'string' || !context.notice.trim() ||
      !Number.isFinite(context.retentionDays) || context.retentionDays <= 0) return null;
  const site = context.sites.find(item => item?.id === siteId);
  if (!site || typeof site.name !== 'string' || !site.name.trim()) return null;
  const {tenantId, actorId, notice, retentionDays} = context;
  return {
    recoveryScope, siteId,
    context: {tenantId, actorId, notice, retentionDays,
      sites: [{id:site.id, name:site.name, branchName:site.branchName}]},
  };
}

// Recordar solo el recinto ya asignado. No persistir personas, credenciales ni consultas.
export function rememberEntrance(context: VisitsContext | null, recoveryScope?: string, siteId?: string) {
  const next = entranceFor(context, recoveryScope, siteId);
  if (!next || !escribirJson(ENTRANCE, {...next, savedAt: Date.now()})) borrarClave(ENTRANCE);
}

export function readEntrance(): OfflineEntrance | null {
  const saved = leerJson<OfflineEntrance | null>(ENTRANCE, null);
  if (!saved) return null;
  const age = Date.now() - saved.savedAt;
  const valid = entranceFor(saved.context, saved.recoveryScope, saved.siteId);
  if (!valid || !Number.isFinite(saved.savedAt) || age < 0 || age >= TWELVE_HOURS) {
    borrarClave(ENTRANCE);
    return null;
  }
  return {...valid, savedAt:saved.savedAt};
}

export function entranceExpiresAt(grant: OfflineEntrance) { return grant.savedAt + TWELVE_HOURS; }

export function rememberOfflineRound(data: GuardShiftData) {
  if (data.patrol?.id && recentClosures().includes(data.patrol.id)) return;
  if (!data.shift || !data.patrol || !['en_curso','pausada'].includes(data.patrol.status)) {
    forgetOfflineRound();
    return;
  }
  const entrance = readEntrance();
  if (entrance && entrance.recoveryScope !== data.recoveryScope) borrarClave(ENTRANCE);
  const {id,status,siteName,timezone,routeName,isFreeRoam,estimatedDurationMin,completedCheckpointCount,checkpoints} = data.patrol;
  const {scheduledStartAt,scheduledEndAt} = data.shift;
  const saved = escribirJson(KEY, {
    recoveryScope: data.recoveryScope,
    hasAssignment:true, shift:{scheduledStartAt,scheduledEndAt}, photoBudget:data.photoBudget,
    qrFallbackEnabled:data.qrFallbackEnabled, photoPolicy:data.photoPolicy, synchronization:{pendingItems:0},
    patrol:{id,status,siteName,timezone,routeName,isFreeRoam,estimatedDurationMin,completedCheckpointCount,
      checkpoints:checkpoints.map(({id,name,position,isClosingPoint,kind,requiresPhoto,latitude,longitude,scannedAt,scanAnomalies,gpsScanId,tagHashes}) =>
        ({id,name,position,isClosingPoint,kind,requiresPhoto,latitude,longitude,scannedAt,scanAnomalies,gpsScanId,tagHashes}))},
  });
  if (!saved && leerJson<GuardShiftData|null>(KEY,null)?.patrol?.id !== id) forgetOfflineRound();
}

export function readOfflineRound(): GuardShiftData | null {
  const data = leerJson<GuardShiftData | null>(KEY, null);
  const end = Date.parse(data?.shift?.scheduledEndAt ?? '');
  const entrance = readEntrance();
  if (!data?.patrol?.id || !['en_curso','pausada'].includes(data.patrol.status) ||
      !Array.isArray(data.patrol.checkpoints) || !Number.isFinite(end) ||
      recentClosures().includes(data.patrol.id) ||
      (entrance && entrance.recoveryScope !== data.recoveryScope) || Date.now() > end + TWELVE_HOURS) {
    forgetOfflineRound();
    return null;
  }
  return data;
}

let preparing: Promise<void> | undefined;
let delay = 3000;
let retry: ReturnType<typeof setTimeout> | undefined;

// También se intenta si Android conserva onLine=false tras el desbloqueo.
export function prepareOfflineScreen() {
  if (!('serviceWorker' in navigator) || preparing) return;
  clearTimeout(retry);
  window.removeEventListener('online', prepareOfflineScreen);
  document.removeEventListener('visibilitychange', prepareOfflineScreen);
  if (document.hidden) {
    document.addEventListener('visibilitychange', prepareOfflineScreen, { once:true });
    return;
  }
  preparing = (async () => {
    await navigator.serviceWorker.register('/sw-tiles.js', { updateViaCache:'none' });
    const worker = (await navigator.serviceWorker.ready).active;
    if (!worker) throw Error();
    await new Promise<void>((resolve,reject) => {
      const channel = new MessageChannel();
      const timer = setTimeout(() => {channel.port1.close();reject(Error());}, 30_000);
      channel.port1.onmessage = ({data}) => {
        clearTimeout(timer); channel.port1.close();
        if (data === true) resolve(); else reject(Error());
      };
      worker.postMessage({type:'prepare-round-screen'},[channel.port2]);
    });
  })().catch(() => {
    preparing = undefined;
    retry = setTimeout(prepareOfflineScreen, delay);
    delay = Math.min(120_000, delay * 2);
    window.addEventListener('online',prepareOfflineScreen,{once:true});
    document.addEventListener('visibilitychange',prepareOfflineScreen,{once:true});
  });
}
